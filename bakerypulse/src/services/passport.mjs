import {randomBytes, randomUUID} from "node:crypto";
import {insert, many, one, parse, json} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, forbidden, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {outputTotals} from "./execution.mjs";
import {requireCcpClear, ccpMonitor} from "./ccp.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

/**
 * The public passport stays disabled until a closed recall drill has been
 * accepted in the field. The acceptance is recorded separately from the drill
 * so the gate cannot be satisfied by test data alone.
 */
export function recallAcceptanceGate(db) {
  const acceptance = one(db, `SELECT a.*, r.code AS exercise_code, r.closed_at
    FROM commercial_acceptances a LEFT JOIN recall_exercises r ON r.id=a.reference
    WHERE a.kind='recall_field' ORDER BY a.accepted_at DESC LIMIT 1`);
  return acceptance ? {
    accepted: true, at: acceptance.accepted_at, by: acceptance.accepted_by,
    evidence: acceptance.evidence, exerciseId: acceptance.reference,
    exerciseCode: acceptance.exercise_code, exerciseClosedAt: acceptance.closed_at,
  } : {accepted: false, at: null, by: null, evidence: null,
    reason: "لم يُسجّل قبول ميداني لتمرين استدعاء مكتمل؛ الجواز العام معطّل."};
}

export function acceptRecallDrill(db, {exerciseId, evidence, note, user, requestId}) {
  if (!["executive", "admin"].includes(user.role)) {
    throw forbidden("قبول تمرين الاستدعاء الميداني متاح للإدارة التنفيذية أو مدير النظام.");
  }
  const exercise = one(db, "SELECT * FROM recall_exercises WHERE id=?", exerciseId);
  if (!exercise) throw notFound("تمرين الاستدعاء غير موجود.");
  if (exercise.status !== "closed") throw conflict("لا يُقبل التمرين قبل إغلاقه وتوثيق نتائجه.");
  const reference = text(evidence, "مرجع دليل القبول الميداني", {min: 3, max: 200});
  const existing = one(db, "SELECT * FROM commercial_acceptances WHERE kind='recall_field' AND reference=?", exercise.id);
  if (existing) throw conflict("تمرين الاستدعاء مقبول ميدانيًا مسبقًا.", {acceptanceId: existing.id});
  const row = {id: randomUUID(), kind: "recall_field", reference: exercise.id, evidence: reference,
    accepted_at: nowIso(), accepted_by: user.id, note: note ? text(note, "ملاحظة القبول", {max: 500}) : null};
  insert(db, "commercial_acceptances", row);
  audit(db, {user, action: "passport.recall.accept", entity: "recall", entityId: exercise.id,
    detail: {evidence: reference, note: note ?? null}, requestId});
  return {acceptance: row, gate: recallAcceptanceGate(db)};
}

function passportSnapshot(db, batch, gate, user) {
  const totals = outputTotals(db, batch.id);
  const checks = many(db, "SELECT result, COUNT(*) AS n FROM quality_checks WHERE batch_id=? GROUP BY result", batch.id);
  const passes = Number(checks.find(row => row.result === "pass")?.n ?? 0);
  const failures = Number(checks.find(row => row.result === "fail")?.n ?? 0);
  const checksTotal = checks.reduce((sum, row) => sum + Number(row.n), 0);
  const ccp = ccpMonitor(db, batch.id, user);
  const cartons = one(db, `SELECT COUNT(*) AS count, COALESCE(SUM(qty),0) AS qty,
      COUNT(DISTINCT shipment_document) AS shipments
    FROM cartons WHERE batch_id=?`, batch.id);
  return {
    version: 1,
    batch: {code: batch.code, item: batch.item_name, itemCode: batch.item_code,
      line: batch.line_code, shift: batch.shift_code, producedOn: batch.started_at ?? batch.created_at,
      startedAt: batch.started_at, endedAt: batch.ended_at, recipeVersion: batch.recipe_version,
      quantity: round(totals.good + totals.reserved), unit: batch.item_uom},
    quality: {checks: checksTotal, passes, failures,
      status: failures > 0 ? "rechecked" : checksTotal > 0 ? "checked" : "no_checks"},
    ccp: {state: ccp.states.length === 1 ? ccp.states[0] : ccp.states.join("+") || "none",
      plans: ccp.plans.length, blocksRelease: ccp.blocksRelease,
      lastCheckAt: ccp.plans.map(plan => plan.lastCheck?.measuredAt).filter(Boolean).sort().at(-1) ?? null},
    trace: {cartons: Number(cartons.count), cartonQty: round(cartons.qty),
      shipments: Number(cartons.shipments)},
    recallGate: {exercise: gate.exerciseCode, acceptedAt: gate.at},
    issuedAt: nowIso(),
    notice: "شهادة إفراج تشغيلية لا تُغني عن الشهادات التنظيمية أو نتائج المختبر الخارجي.",
  };
}

export function issuePassport(db, {batchId, user, requestId}) {
  const batch = one(db, `SELECT b.*, l.code AS line_code, s.code AS shift_code, wo.item_id,
      i.code AS item_code, i.name AS item_name, i.uom AS item_uom, rv.version AS recipe_version
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN shifts s ON s.id=b.shift_id
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    JOIN recipe_versions rv ON rv.id=b.recipe_version_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.site_id});
  const gate = recallAcceptanceGate(db);
  if (!gate.accepted) {
    throw new HttpError(409, "PASSPORT_RECALL_GATE", gate.reason, {gate});
  }
  if (!["reviewed", "closed"].includes(batch.status)) {
    throw conflict("لا يصدر الجواز إلا لدفعة مراجعة أو مقفلة.");
  }
  const openHolds = one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", batch.id);
  if (Number(openHolds.qty) > 0) throw conflict("لا يصدر الجواز مع كمية محجوزة قائمة.", {heldQty: Number(openHolds.qty)});
  const existing = one(db, "SELECT * FROM batch_passports WHERE batch_id=? AND status='active'", batch.id);
  if (existing) throw conflict("للدفعة جواز فعّال؛ أبطله قبل إصدار نسخة جديدة.", {passportId: existing.id});
  const specs = one(db, `SELECT COUNT(*) AS n FROM quality_specs WHERE item_id=?`, batch.item_id);
  const passes = one(db, "SELECT COUNT(*) AS n FROM quality_checks WHERE batch_id=? AND result='pass'", batch.id);
  if (Number(specs.n) > 0 && Number(passes.n) === 0) {
    throw conflict("لا يوجد فحص جودة ناجح للدفعة.");
  }
  requireCcpClear(db, batch.id);
  const snapshot = passportSnapshot(db, batch, gate, user);
  const row = {id: randomUUID(), batch_id: batch.id, token: randomBytes(24).toString("base64url"),
    status: "active", snapshot: json(snapshot), issued_at: nowIso(), issued_by: user.id};
  insert(db, "batch_passports", row);
  audit(db, {user, action: "passport.issue", entity: "batch", entityId: batch.id,
    detail: {token: row.token, snapshotVersion: snapshot.version, recallExercise: gate.exerciseCode}, requestId});
  return passportView(db, row.id);
}

function passportView(db, id) {
  const row = one(db, "SELECT * FROM batch_passports WHERE id=?", id);
  if (!row) throw notFound("الجواز غير موجود.");
  return {...row, snapshot: parse(row.snapshot), publicPath: `/passport/${row.token}`,
    tokenMasked: `${row.token.slice(0, 8)}…`};
}

export function passportStatus(db, batchId, user) {
  const batch = one(db, "SELECT line_id, site_id FROM batches WHERE id=?", batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  if (user) assertLineScope(db, user, batch.line_id, {siteId: batch.site_id});
  const rows = many(db, "SELECT * FROM batch_passports WHERE batch_id=? ORDER BY issued_at DESC", batchId)
    .map(row => passportView(db, row.id));
  return {gate: recallAcceptanceGate(db), passports: rows,
    active: rows.find(row => row.status === "active") ?? null};
}

export function publicPassport(db, token) {
  const row = one(db, "SELECT * FROM batch_passports WHERE token=?", String(token ?? ""));
  if (!row) throw notFound("الجواز غير موجود.");
  if (row.status !== "active") {
    throw new HttpError(410, "PASSPORT_REVOKED", "أُبطل هذا الجواز ولم يعد صالحًا للعرض العام.", {
      status: row.status, revokedAt: row.revoked_at, reason: row.revoke_reason,
    });
  }
  return {status: row.status, issuedAt: row.issued_at, snapshot: parse(row.snapshot)};
}

export function revokePassport(db, {passportId, batchId, reason, user, requestId}) {
  const row = passportId ? one(db, "SELECT * FROM batch_passports WHERE id=?", passportId)
    : one(db, "SELECT * FROM batch_passports WHERE batch_id=? AND status='active'", batchId);
  if (!row) throw notFound("الجواز غير موجود.");
  if (row.status !== "active") throw conflict("الجواز غير فعّال أصلًا.");
  const batch = one(db, `SELECT b.line_id, b.site_id FROM batches b WHERE b.id=?`, row.batch_id);
  assertLineScope(db, user, batch.line_id, {siteId: batch.site_id});
  const why = text(reason, "سبب إبطال الجواز", {min: 5, max: 300});
  db.prepare("UPDATE batch_passports SET status='revoked', revoked_at=?, revoked_by=?, revoke_reason=? WHERE id=?")
    .run(nowIso(), user.id, why, row.id);
  audit(db, {user, action: "passport.revoke", entity: "batch", entityId: row.batch_id,
    detail: {passportId: row.id, reason: why}, requestId});
  return passportView(db, row.id);
}
