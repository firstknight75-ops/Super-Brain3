import {randomUUID} from "node:crypto";
import {insert, many, one, update, tx} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, number, auditReason, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {getBatch, writeCost} from "./execution.mjs";

const EPSILON = 0.01;
const round = (value, digits = 3) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

function batchForOperation(db, id, user) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site FROM batches b
    JOIN lines l ON l.id=b.line_id WHERE b.id=?`, id);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  return batch;
}

function assertUntouched(db, batch, action) {
  if (batch.status !== "prepared") {
    throw conflict(`لا يمكن ${action} دفعة في حالة ${batch.status}؛ التقسيم والدمج قبل بدء التشغيل فقط.`);
  }
  if (batch.started_at) throw conflict("لا يمكن تعديل دفعة بدأ تشغيلها.");
  const used = one(db, `SELECT
      (SELECT COUNT(*) FROM batch_materials WHERE batch_id=?) AS materials,
      (SELECT COUNT(*) FROM batch_outputs WHERE batch_id=?) AS outputs,
      (SELECT COUNT(*) FROM batch_downtime WHERE batch_id=?) AS downtime,
      (SELECT COUNT(*) FROM quality_checks WHERE batch_id=?) AS checks,
      (SELECT COUNT(*) FROM ccp_checks WHERE batch_id=?) AS ccp`, batch.id, batch.id, batch.id, batch.id, batch.id);
  if (Object.values(used).some(value => Number(value) > 0)) {
    throw conflict("توجد حركات مسجلة على الدفعة؛ لا يمكن تقسيمها أو دمجها بعد بدء التسجيل.");
  }
}

function childCode(db, parent, index) {
  let suffix = index;
  while (true) {
    const code = `${parent.code}-S${suffix}`;
    if (!one(db, "SELECT id FROM batches WHERE code=?", code)) return code;
    suffix += 1;
  }
}

/**
 * Split a prepared batch into quantities. The original batch keeps the first
 * quantity and one child batch is created for each remaining quantity.
 * Quantities must add up exactly to the original planned quantity.
 */
export function splitBatch(db, {batchId, quantities, reason, user, requestId}) {
  const parent = batchForOperation(db, batchId, user);
  assertUntouched(db, parent, "تقسيم");
  if (!Array.isArray(quantities) || quantities.length < 2) throw bad("حدّد كميتين على الأقل للتقسيم.");
  if (quantities.length > 20) throw bad("الحد الأقصى 20 جزءًا للدفعة.");
  const parts = quantities.map(value => number(value, "كمية الجزء", {min: 0.001, max: 1e9}));
  const original = Number(parent.planned_qty);
  const total = parts.reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - original) > EPSILON) {
    throw new HttpError(409, "SPLIT_TOTAL_MISMATCH", `مجموع الأجزاء ${round(total)} لا يساوي الكمية المخططة ${round(original)}.`, {
      original: round(original), requested: round(total), difference: round(total - original),
    });
  }

  const created = [];
  tx(db, () => {
    update(db, "batches", parent.id, {planned_qty: parts[0], version: Number(parent.version) + 1});
    for (let index = 1; index < parts.length; index++) {
      const child = {
        id: randomUUID(), code: childCode(db, parent, index), site_id: parent.site_id,
        line_id: parent.line_id, shift_id: parent.shift_id, work_order_id: parent.work_order_id,
        recipe_version_id: parent.recipe_version_id, status: "prepared", planned_qty: parts[index],
        units_per_carton: parent.units_per_carton, version: 1,
        note: `${reason ?? "تقسيم دفعة"} — من ${parent.code}`, created_at: nowIso(), created_by: user.id,
      };
      insert(db, "batches", child);
      insert(db, "batch_links", {
        id: randomUUID(), parent_id: parent.id, child_id: child.id, kind: "split",
        qty: parts[index], original_qty: original, reason: reason ? text(reason, "سبب التقسيم", {max: 250}) : null,
        created_at: nowIso(), created_by: user.id,
      });
      writeCost(db, child.id, user, {reason: "تقسيم دفعة"});
      created.push(child);
    }
    writeCost(db, parent.id, user, {reason: "تقسيم دفعة"});
  });
  audit(db, {user, action: "batch.split", entity: "batch", entityId: parent.id,
    detail: {code: parent.code, original, kept: parts[0], children: created.map(row => ({code: row.code, qty: row.planned_qty})),
      reason: reason ?? null}, requestId});
  return {parent: getBatch(db, parent.id, user), children: created.map(row => getBatch(db, row.id, user)),
    original, total: round(total)};
}

/**
 * Merge prepared sibling batches with no recorded activity into one target.
 * Sources are retained for traceability with status "merged".
 */
export function mergeBatches(db, {batchIds, targetId, reason, user, requestId}) {
  if (!Array.isArray(batchIds) || batchIds.length < 2) throw bad("حدّد دفعتين على الأقل للدمج.");
  if (batchIds.length > 20) throw bad("الحد الأقصى 20 دفعة في الدمج.");
  const ids = [...new Set(batchIds.map(id => String(id)))];
  if (ids.length < 2) throw bad("حدّد دفعتين مختلفتين على الأقل.");
  const batches = ids.map(id => batchForOperation(db, id, user));
  const target = batches.find(row => row.id === (targetId ?? ids[0]));
  if (!target) throw bad("الدفعة الهدف يجب أن تكون ضمن الدفعات المحددة.");
  const sources = batches.filter(row => row.id !== target.id);
  for (const batch of batches) assertUntouched(db, batch, "دمج");
  for (const batch of sources) {
    if (batch.work_order_id !== target.work_order_id) throw conflict("لا يمكن دمج دفعات من أوامر تصنيع مختلفة.");
    if (batch.line_id !== target.line_id) throw conflict("لا يمكن دمج دفعات من خطوط مختلفة.");
    if (batch.shift_id !== target.shift_id) throw conflict("لا يمكن دمج دفعات من ورديات مختلفة.");
    if (batch.recipe_version_id !== target.recipe_version_id) throw conflict("لا يمكن دمج دفعات بنسخ وصفة مختلفة.");
  }
  if (!reason || String(reason).trim().length < 2) auditReason(reason, "سبب الدمج");
  const before = Number(target.planned_qty);
  const mergedQty = sources.reduce((sum, row) => sum + Number(row.planned_qty), 0);

  tx(db, () => {
    for (const source of sources) {
      update(db, "batches", source.id, {
        status: "merged", version: Number(source.version) + 1,
        note: `${reason ?? "دمج دفعات"} — دُمجت في ${target.code}`,
      });
      insert(db, "batch_links", {
        id: randomUUID(), parent_id: source.id, child_id: target.id, kind: "merge",
        qty: source.planned_qty, original_qty: before,
        reason: text(reason, "سبب الدمج", {max: 250}), created_at: nowIso(), created_by: user.id,
      });
      audit(db, {user, action: "batch.merge.source", entity: "batch", entityId: source.id,
        detail: {code: source.code, target: target.code, qty: source.planned_qty}, requestId});
    }
    update(db, "batches", target.id, {
      planned_qty: round(before + mergedQty), version: Number(target.version) + 1,
      note: `${reason ?? "دمج دفعات"} — دُمجت ${sources.map(row => row.code).join("، ")}`,
    });
    writeCost(db, target.id, user, {reason: "دمج دفعات"});
  });
  audit(db, {user, action: "batch.merge", entity: "batch", entityId: target.id,
    detail: {target: target.code, before, added: round(mergedQty), after: round(before + mergedQty),
      sources: sources.map(row => row.code), reason: reason ?? null}, requestId});
  return {target: getBatch(db, target.id, user), merged: sources.map(row => getBatch(db, row.id, user)),
    before: round(before), added: round(mergedQty), total: round(before + mergedQty)};
}

/** Full split/merge lineage for a batch, including quantity conservation. */
export function batchLineage(db, batchId, user) {
  const batch = batchForOperation(db, batchId, user);
  const links = many(db, "SELECT * FROM batch_links");
  const byId = new Map();
  for (const link of links) {
    if (!byId.has(link.parent_id)) byId.set(link.parent_id, []);
    if (!byId.has(link.child_id)) byId.set(link.child_id, []);
    byId.get(link.parent_id).push(link);
    byId.get(link.child_id).push(link);
  }
  const seen = new Set([batchId]);
  const queue = [batchId];
  while (queue.length) {
    const current = queue.shift();
    for (const link of byId.get(current) ?? []) {
      for (const next of [link.parent_id, link.child_id]) {
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
  }
  const nodes = many(db, `SELECT b.id, b.code, b.status, b.planned_qty, b.created_at, i.name AS item_name
    FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    WHERE b.id IN (${[...seen].map(() => "?").join(",")})`, ...seen);
  const related = links.filter(link => seen.has(link.parent_id) && seen.has(link.child_id));
  const splitGroups = [];
  for (const parentId of new Set(related.filter(link => link.kind === "split").map(link => link.parent_id))) {
    const edges = related.filter(link => link.kind === "split" && link.parent_id === parentId);
    const parent = nodes.find(node => node.id === parentId);
    const childQty = edges.reduce((sum, edge) => sum + Number(edge.qty), 0);
    const retained = Number(parent?.planned_qty ?? 0);
    const original = Number(edges[0].original_qty);
    splitGroups.push({parentId, parentCode: parent?.code, original: round(original), retained: round(retained),
      children: edges.map(edge => ({id: edge.child_id, qty: round(edge.qty)})),
      balanced: Math.abs(retained + childQty - original) <= EPSILON});
  }
  const mergeGroups = [];
  for (const targetId of new Set(related.filter(link => link.kind === "merge").map(link => link.child_id))) {
    const edges = related.filter(link => link.kind === "merge" && link.child_id === targetId);
    mergeGroups.push({targetId, targetCode: nodes.find(node => node.id === targetId)?.code,
      before: round(edges[0].original_qty),
      sources: edges.map(edge => ({id: edge.parent_id, qty: round(edge.qty)})),
      total: round(Number(edges[0].original_qty) + edges.reduce((sum, edge) => sum + Number(edge.qty), 0))});
  }
  return {
    batch: {id: batch.id, code: batch.code, status: batch.status, plannedQty: Number(batch.planned_qty)},
    nodes: nodes.map(node => ({...node, plannedQty: Number(node.planned_qty),
      effectiveQty: node.status === "merged" ? 0 : Number(node.planned_qty)})),
    links: related.map(link => ({kind: link.kind, parentId: link.parent_id, childId: link.child_id,
      qty: Number(link.qty), originalQty: Number(link.original_qty), reason: link.reason, at: link.created_at})),
    splitGroups, mergeGroups,
    balanced: splitGroups.every(group => group.balanced),
    totalEffectiveQty: round(nodes.filter(node => node.status !== "merged")
      .reduce((sum, node) => sum + Number(node.planned_qty), 0)),
  };
}
