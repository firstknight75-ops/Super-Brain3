import {randomUUID} from "node:crypto";
import {insert, many, one, count} from "../db.mjs";
import {nowIso, today} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, forbidden, auditReason, number, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {ccpGate, queueCcp} from "./ccp.mjs";
import {outputTotals} from "./execution.mjs";

export function specsFor(db, {itemId, stageId}) {
  return many(db, `SELECT q.*, s.name AS stage_name FROM quality_specs q LEFT JOIN stages s ON s.id=q.stage_id
    WHERE q.item_id=? AND (q.stage_id IS NULL OR q.stage_id=?) ORDER BY q.parameter`, itemId, stageId ?? "");
}

function batchFor(db, batchId, user) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, i.name AS item_name, i.code AS item_code
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  return batch;
}

export function recordCheck(db, {batchId, stageId, specId, parameter, value, unit, result, evidenceRef, note, user, requestId, checkedAt, clientEventId}) {
  const batch = batchFor(db, batchId, user);
  if (["prepared"].includes(batch.status)) throw bad("لا يمكن فحص دفعة لم تبدأ.");
  let spec = null;
  if (specId) {
    spec = one(db, "SELECT * FROM quality_specs WHERE id=?", specId);
    if (!spec) throw bad("المواصفة غير موجودة.");
    const itemId = one(db, "SELECT item_id FROM work_orders WHERE id=?", batch.work_order_id)?.item_id;
    if (spec.item_id !== itemId) throw bad("المواصفة لا تنتمي لصنف الدفعة.");
  }
  const measured = number(value, "قيمة الفحص", {min: -1e9, max: 1e9});
  let verdict = result;
  if (!verdict) {
    if (!spec) throw bad("حدد المواصفة أو نتيجة الفحص صريحة.");
    const below = spec.min_value !== null && measured < Number(spec.min_value);
    const above = spec.max_value !== null && measured > Number(spec.max_value);
    verdict = below || above ? "fail" : "pass";
  }
  if (!["pass", "fail"].includes(verdict)) throw bad("نتيجة الفحص يجب أن تكون pass أو fail.");
  const checked = checkedAt ? new Date(checkedAt).toISOString() : nowIso();
  const id = randomUUID();
  db.exec("SAVEPOINT quality_check");
  try {
    insert(db, "quality_checks", {
      id, batch_id: batchId, stage_id: stageId ?? spec?.stage_id ?? null, spec_id: specId ?? null,
      parameter: spec?.parameter ?? text(parameter, "اسم الفحص", {max: 120}),
      value: measured, unit: spec?.unit ?? text(unit ?? "", "وحدة الفحص", {max: 20}),
      result: verdict, checked_at: checked, checked_by: user.id, evidence_ref: evidenceRef ?? null,
      note: note ?? null, client_event_id: clientEventId ?? null,
    });
    queueCcp(db, batchId, id, specId, checked);
    audit(db, {user, action: "quality.check", entity: "batch", entityId: batchId,
      detail: {parameter: spec?.parameter ?? parameter, value: measured, unit: spec?.unit ?? unit,
        result: verdict, evidence: evidenceRef ?? null, specId: specId ?? null}, requestId});
    db.exec("RELEASE quality_check");
  } catch (error) {
    db.exec("ROLLBACK TO quality_check; RELEASE quality_check");
    throw error;
  }
  return one(db, "SELECT * FROM quality_checks WHERE id=?", id);
}

export function placeHold(db, {batchId, qty, reasonCode, note, user, requestId}) {
  const batch = batchFor(db, batchId, user);
  if (batch.status === "closed") throw conflict("الدفعة مقفلة؛ لا يمكن حجزها دون إعادة فتح موثقة.");
  const totals = outputTotals(db, batchId);
  const already = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", batchId)?.qty ?? 0);
  const available = Math.max(0, totals.good - already);
  const amount = qty === undefined || qty === null || qty === "" ? available : number(qty, "الكمية المحجوزة", {min: 0.0001});
  if (amount > available + 0.0001) throw conflict(`الكمية المحجوزة تتجاوز الإنتاج المطابق المتاح (${available}).`);
  const why = text(reasonCode, "سبب الحجز", {max: 120});
  if (!note || note.trim().length < 8) throw bad("وثّق سبب الحجز وملاحظة الجودة (8 محارف على الأقل).");
  const id = randomUUID();
  insert(db, "batch_holds", {
    id, batch_id: batchId, qty: amount, reason_code: why, note: note.trim(), status: "held",
    held_at: nowIso(), held_by: user.id, erp_sync_state: "pending",
  });
  audit(db, {user, action: "quality.hold", entity: "batch", entityId: batchId,
    detail: {holdId: id, qty: amount, reason: why, note}, requestId});
  return {id, batchId, qty: amount, status: "held"};
}

export function releaseHold(db, {holdId, note, evidence, user, requestId, approveConflict}) {
  const hold = one(db, `SELECT h.*, b.line_id, b.code AS batch_code, l.site_id AS line_site
    FROM batch_holds h JOIN batches b ON b.id=h.batch_id JOIN lines l ON l.id=b.line_id WHERE h.id=?`, holdId);
  if (!hold) throw notFound("الحجز غير موجود.");
  assertLineScope(db, user, hold.line_id, {siteId: hold.line_site});
  if (hold.status !== "held") throw conflict("الحجز مُفرج عنه مسبقًا.");
  const why = auditReason(note, "سبب الإفراج");
  if (!evidence || String(evidence).trim().length < 3) throw bad("مرجع الدليل مطلوب للإفراج.");
  db.prepare(`UPDATE batch_holds SET status='released', released_at=?, released_by=?, release_note=?,
    erp_sync_state='pending' WHERE id=?`).run(nowIso(), user.id, why, holdId);
  audit(db, {user, action: "quality.release", entity: "batch", entityId: hold.batch_id,
    detail: {holdId, qty: hold.qty, reason: why, evidence, approveConflict: approveConflict ?? null}, requestId});
  return one(db, "SELECT * FROM batch_holds WHERE id=?", holdId);
}

export function holdsForBatch(db, batchId) {
  return many(db, "SELECT * FROM batch_holds WHERE batch_id=? ORDER BY held_at DESC", batchId);
}

export function qualityDashboard(db, user) {
  const clauses = [];
  const params = [];
  if (user && !["executive", "admin"].includes(user.role)) {
    const scope = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
    if (scope.length) { clauses.push(`b.line_id IN (${scope.map(() => "?").join(",")})`); params.push(...scope); }
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const holds = many(db, `SELECT h.*, b.code AS batch_code, b.status AS batch_status, i.name AS item_name,
      l.code AS line_code FROM batch_holds h JOIN batches b ON b.id=h.batch_id
      JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
      JOIN lines l ON l.id=b.line_id ${where ? where + " AND" : "WHERE"} h.status='held'
      ORDER BY h.held_at DESC LIMIT 100`, ...params);
  const checks = many(db, `SELECT q.*, b.code AS batch_code FROM quality_checks q JOIN batches b ON b.id=q.batch_id
    ${where} ORDER BY q.checked_at DESC LIMIT 50`, ...params);
  const failed = count(db, `SELECT COUNT(*) AS n FROM quality_checks q JOIN batches b ON b.id=q.batch_id
    ${where ? where + " AND" : "WHERE"} q.result='fail'`, ...params);
  const heldQty = holds.reduce((sum, hold) => sum + Number(hold.qty), 0);
  const ccp = many(db,`SELECT c.id,b.code AS batch_code,p.code AS plan_code,p.parameter,c.value,c.unit,c.verdict,c.measured_at,c.verified_at
    FROM ccp_checks c JOIN ccp_plans p ON p.id=c.plan_id JOIN batches b ON b.id=c.batch_id
    ${where ? where + " AND" : "WHERE"} (c.verdict='fail' OR c.verified_at IS NULL) ORDER BY c.measured_at DESC LIMIT 50`, ...params);
  return {holds, checks, ccp, failedChecks: failed, heldQty};
}

export function openRecall(db, {code, title, batchIds, user, requestId}) {
  if (!Array.isArray(batchIds) || !batchIds.length) throw bad("اختر دفعة واحدة على الأقل للتمرين.");
  const exercise = {id: randomUUID(), code: text(code, "رمز التمرين", {max: 40}), title: text(title, "عنوان التمرين", {max: 200}),
    opened_at: nowIso(), closed_at: null, status: "open", notes: null, created_by: user.id};
  insert(db, "recall_exercises", exercise);
  const lines = [];
  for (const batchId of batchIds) {
    const batch = one(db, `SELECT b.*, wo.customer_id, wo.qty_planned FROM batches b
      JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
    if (!batch) throw notFound("دفعة غير موجودة في التمرين.");
    assertLineScope(db, user, batch.line_id, {});
    const totals = outputTotals(db, batchId);
    const onHand = Number(one(db, `SELECT COALESCE(SUM(qty),0) AS qty FROM erp_balances WHERE item_id=(
      SELECT item_id FROM work_orders WHERE id=?)`, batch.work_order_id)?.qty ?? 0);
    const distributed = Number(one(db, `SELECT COALESCE(SUM(quantity),0) AS qty FROM sales_invoices
      WHERE item_id=(SELECT item_id FROM work_orders WHERE id=?) AND is_return=0`, batch.work_order_id)?.qty ?? 0);
    const line = {id: randomUUID(), exercise_id: exercise.id, batch_id: batch.id, lot_id: null,
      customer_id: batch.customer_id ?? null, produced_qty: totals.good + totals.reserved,
      on_hand_qty: Math.min(onHand, totals.good + totals.reserved), distributed_qty: distributed,
      recovered_qty: 0, note: null};
    insert(db, "recall_lines", line);
    lines.push(line);
  }
  audit(db, {user, action: "recall.open", entity: "recall", entityId: exercise.id,
    detail: {code: exercise.code, batches: batchIds}, requestId});
  return recallDetail(db, exercise.id);
}

export function recallDetail(db, id) {
  const exercise = one(db, "SELECT * FROM recall_exercises WHERE id=?", id);
  if (!exercise) throw notFound("تمرين الاستدعاء غير موجود.");
  const lines = many(db, `SELECT r.*, b.code AS batch_code, i.name AS item_name FROM recall_lines r
    LEFT JOIN batches b ON b.id=r.batch_id LEFT JOIN work_orders wo ON wo.id=b.work_order_id
    LEFT JOIN items i ON i.id=wo.item_id WHERE r.exercise_id=?`, id);
  const totals = lines.reduce((sum, line) => ({
    produced: sum.produced + Number(line.produced_qty), onHand: sum.onHand + Number(line.on_hand_qty),
    distributed: sum.distributed + Number(line.distributed_qty), recovered: sum.recovered + Number(line.recovered_qty),
  }), {produced: 0, onHand: 0, distributed: 0, recovered: 0});
  return {...exercise, lines, totals: {...totals,
    outstanding: Math.max(0, totals.produced - totals.onHand - totals.distributed - totals.recovered)}};
}

export function recordRecallRecovery(db, {lineId, recovered, note, user, requestId}) {
  const line = one(db, "SELECT * FROM recall_lines WHERE id=?", lineId);
  if (!line) throw notFound("سطر الاستدعاء غير موجود.");
  const amount = number(recovered, "الكمية المسترجعة", {min: 0});
  db.prepare("UPDATE recall_lines SET recovered_qty=recovered_qty+?, note=? WHERE id=?").run(amount, note ?? line.note, lineId);
  audit(db, {user, action: "recall.recover", entity: "recall", entityId: line.exercise_id,
    detail: {lineId, recovered: amount, note}, requestId});
  return recallDetail(db, line.exercise_id);
}

export function closeRecall(db, {id, user, requestId, note}) {
  const exercise = one(db, "SELECT * FROM recall_exercises WHERE id=?", id);
  if (!exercise) throw notFound("تمرين الاستدعاء غير موجود.");
  db.prepare("UPDATE recall_exercises SET status='closed', closed_at=?, notes=? WHERE id=?")
    .run(nowIso(), note ?? exercise.notes, id);
  audit(db, {user, action: "recall.close", entity: "recall", entityId: id,
    detail: {totals: recallDetail(db, id).totals}, requestId});
  return recallDetail(db, id);
}

export function allergies(db) {
  return many(db, "SELECT id, code, name, allergens FROM items WHERE category='product' AND allergens IS NOT NULL AND allergens<>''");
}

/** Release of held quantity requires at least one passing pre-release check for the item. */
export function requireCheckedBeforeRelease(db, batchId) {
  ccpGate(db, batchId);
  const itemId = one(db, `SELECT wo.item_id FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE b.id=?`, batchId)?.item_id;
  const specs = count(db, "SELECT COUNT(*) AS n FROM quality_specs WHERE item_id=? AND (stage_id IS NULL OR stage_id IN (SELECT id FROM stages WHERE line_id=(SELECT line_id FROM batches WHERE id=?)))", itemId, batchId);
  const passes = count(db, "SELECT COUNT(*) AS n FROM quality_checks WHERE batch_id=? AND result='pass'", batchId);
  if (specs > 0 && passes === 0) {
    throw new HttpError(409, "QUALITY_PRECHECK", "لا يوجد فحص جودة ناجح قبل الإفراج عن الدفعة.");
  }
  return true;
}
