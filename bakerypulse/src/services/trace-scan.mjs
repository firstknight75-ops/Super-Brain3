import {randomUUID} from "node:crypto";
import {insert, many, one} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {bad, conflict, notFound, number, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {outputTotals} from "./execution.mjs";

function scopedBatch(db, batchId, user) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, i.uom AS item_uom
    FROM batches b JOIN lines l ON l.id=b.line_id
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  return batch;
}

/** Resolve a scanned batch, carton, lot or work-order code within the user's line scope. */
export function resolveScan(db, {code, user}) {
  const scanned = text(code, "رمز المسح", {max: 150});
  const batch = one(db, "SELECT * FROM batches WHERE code=?", scanned);
  if (batch) {
    scopedBatch(db, batch.id, user);
    return {type:"batch", code:batch.code, batch:{id:batch.id, code:batch.code, status:batch.status,
      line_id:batch.line_id, work_order_id:batch.work_order_id}};
  }
  const carton = one(db, "SELECT * FROM cartons WHERE code=?", scanned);
  if (carton) {
    const owner = scopedBatch(db, carton.batch_id, user);
    return {type:"carton", code:carton.code, carton, batch:{id:owner.id, code:owner.code, status:owner.status}};
  }
  const lot = one(db, "SELECT * FROM lots WHERE lot_code=?", scanned);
  if (lot) {
    const usedBy = many(db, `SELECT DISTINCT b.id, b.code, b.line_id, b.site_id FROM batch_materials m
      JOIN batches b ON b.id=m.batch_id WHERE m.lot_id=?`, lot.id);
    // A lot is visible only if at least one consuming batch, or none yet, is in scope.
    let visible = [];
    if (usedBy.length) {
      visible = usedBy.filter(row => {
        try { assertLineScope(db, user, row.line_id, {siteId: row.site_id}); return true; }
        catch (error) { if (error.status === 403) return false; throw error; }
      });
      if (!visible.length) throw Object.assign(new Error("الرمز خارج نطاق خطوطك."), {status:403, code:"FORBIDDEN"});
    } else if (!["executive", "admin", "warehouse"].includes(user.role)) {
      // Unconsumed stock has no line; only warehouse/management may resolve it.
      throw Object.assign(new Error("الرمز خارج نطاق خطوطك."), {status:403, code:"FORBIDDEN"});
    }
    return {type:"lot", code:lot.lot_code, lot, batches:visible.map(row => ({id:row.id, code:row.code}))};
  }
  const order = one(db, "SELECT * FROM work_orders WHERE code=?", scanned);
  if (order) {
    assertLineScope(db, user, order.line_id, {siteId: order.site_id});
    return {type:"work_order", code:order.code, workOrder:{id:order.id, code:order.code, status:order.status,
      line_id:order.line_id, qty_planned:order.qty_planned}};
  }
  throw notFound("لا يوجد سجل مطابق لرمز المسح.");
}

export function createCarton(db, {batchId, qty, clientEventId, user, requestId}) {
  const batch = scopedBatch(db, batchId, user);
  if (batch.status === "prepared") throw conflict("لا تُعبأ كرتونة قبل بدء الدفعة.");
  if (clientEventId) {
    const replay = one(db, "SELECT * FROM cartons WHERE client_event_id=?", clientEventId);
    if (replay) {
      if (replay.batch_id !== batchId) throw conflict("معرّف الحدث مستخدم لكرتونة في دفعة أخرى.");
      return {carton: replay, duplicate: true};
    }
  }
  const amount = number(qty, "كمية الكرتونة", {min: 0.0001});
  // Cartons can only cover matched good output, never reserved, waste or rework.
  const good = Number(outputTotals(db, batchId).good ?? 0);
  const packed = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM cartons WHERE batch_id=?", batchId)?.qty ?? 0);
  if (packed + amount > good + 0.0001)
    throw conflict(`مجموع الكرتونات (${packed + amount}) يتجاوز الإنتاج المطابق المتاح (${good}).`);
  const sequence = Number(one(db, "SELECT COUNT(*) AS n FROM cartons WHERE batch_id=?", batchId)?.n ?? 0) + 1;
  const code = `CTN-${batch.code}-${String(sequence).padStart(4, "0")}`;
  const id = randomUUID();
  insert(db, "cartons", {
    id, code, batch_id: batchId, qty: amount, uom: batch.item_uom,
    packed_at: nowIso(), packed_by: user.id, client_event_id: clientEventId ?? null,
  });
  audit(db, {user, action: "carton.pack", entity: "batch", entityId: batchId,
    detail: {cartonId: id, code, qty: amount, uom: batch.item_uom}, requestId});
  return {carton: one(db, "SELECT * FROM cartons WHERE id=?", id), duplicate: false};
}

export function linkCartonShipment(db, {code, document, user, requestId}) {
  const carton = one(db, "SELECT * FROM cartons WHERE code=?", text(code, "رمز الكرتونة", {max: 150}));
  if (!carton) throw notFound("الكرتونة غير موجودة.");
  const batch = scopedBatch(db, carton.batch_id, user);
  const reference = text(document, "مستند الشحنة", {max: 120});
  if (carton.shipment_document) {
    if (carton.shipment_document === reference) return carton;
    throw conflict("الكرتونة مرتبطة بمستند شحنة آخر.");
  }
  db.prepare("UPDATE cartons SET shipment_document=?, linked_at=? WHERE id=?")
    .run(reference, nowIso(), carton.id);
  audit(db, {user, action: "carton.shipment", entity: "batch", entityId: batch.id,
    detail: {cartonId: carton.id, code: carton.code, document: reference}, requestId});
  return one(db, "SELECT * FROM cartons WHERE id=?", carton.id);
}

export function cartonTrace(db, code, user) {
  const carton = one(db, "SELECT * FROM cartons WHERE code=?", text(code, "رمز الكرتونة", {max: 150}));
  if (!carton) throw notFound("الكرتونة غير موجودة.");
  const batch = scopedBatch(db, carton.batch_id, user);
  const materials = many(db, `SELECT m.kind, m.qty, m.uom, m.scanned_code, l.lot_code, i.code AS item_code, i.name AS item_name
    FROM batch_materials m LEFT JOIN lots l ON l.id=m.lot_id LEFT JOIN items i ON i.id=m.item_id
    WHERE m.batch_id=? ORDER BY m.occurred_at`, batch.id);
  const checks = many(db, "SELECT parameter, value, unit, result, checked_at, evidence_ref FROM quality_checks WHERE batch_id=? ORDER BY checked_at", batch.id);
  const ccp = many(db, `SELECT p.code, p.parameter, c.value, c.verdict, c.measured_at
    FROM ccp_checks c JOIN ccp_plans p ON p.id=c.plan_id WHERE c.batch_id=? ORDER BY c.measured_at`, batch.id);
  return {type:"carton", carton, batch:{id:batch.id, code:batch.code, status:batch.status},
    materials, checks, ccp, shipped:Boolean(carton.shipment_document)};
}
