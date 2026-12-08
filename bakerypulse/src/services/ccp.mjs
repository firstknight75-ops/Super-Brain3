import {randomUUID} from "node:crypto";
import {insert, many, one} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, text, number, isoStamp} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {placeHold} from "./quality.mjs";

function batchFor(db, batchId, user) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, wo.item_id
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  return batch;
}

export function plansFor(db, {itemId} = {}) {
  const rows = itemId
    ? many(db, "SELECT * FROM ccp_plans WHERE active=1 AND item_id=? ORDER BY code", itemId)
    : many(db, "SELECT * FROM ccp_plans WHERE active=1 ORDER BY item_id, code");
  return rows.map(plan => ({...plan,
    limits: {min: plan.min_value, max: plan.max_value, target: plan.target_value, unit: plan.unit}}));
}

function planForBatch(db, planId, batch) {
  const plan = one(db, "SELECT * FROM ccp_plans WHERE id=? AND active=1", planId);
  if (!plan) throw notFound("خطة CCP غير موجودة أو غير مفعّلة.");
  if (plan.item_id !== batch.item_id) throw bad("خطة CCP لا تنتمي لصنف الدفعة.");
  if (plan.stage_id) {
    const stage = one(db, "SELECT line_id FROM stages WHERE id=?", plan.stage_id);
    if (!stage || stage.line_id !== batch.line_id) throw bad("مرحلة CCP لا تنتمي لخط الدفعة.");
  }
  return plan;
}

function checksFor(db, planId, batchId) {
  return many(db, `SELECT * FROM ccp_checks WHERE plan_id=? AND batch_id=?
    ORDER BY measured_at ASC, recorded_at ASC`, planId, batchId);
}

export function ccpMonitor(db, batchId, user, now = Date.now()) {
  const batch = batchFor(db, batchId, user);
  const plans = many(db, "SELECT * FROM ccp_plans WHERE active=1 AND item_id=? ORDER BY code", batch.item_id);
  const results = plans.map(plan => {
    const checks = checksFor(db, plan.id, batchId);
    const last = checks.at(-1) ?? null;
    const failedUnverified = checks.filter(check => check.verdict === "fail" && !check.verified_at).length;
    const anchor = last?.measured_at ?? batch.started_at ?? batch.created_at;
    const frequencyMs = Number(plan.frequency_minutes) * 60_000;
    const dueAt = Date.parse(anchor) + frequencyMs;
    // Monitoring stops at batch end; a closed run is not "late" for the rest of the day.
    const endedAt = batch.ended_at ? Date.parse(batch.ended_at) : null;
    const evaluatedAt = endedAt && now > endedAt ? endedAt : now;
    const minutesLate = Math.max(0, Math.floor((evaluatedAt - dueAt) / 60_000));
    const state = failedUnverified ? "failed"
      : evaluatedAt < dueAt ? "ok"
      : !last ? "missing"
      : minutesLate > Number(plan.escalation_minutes) ? "escalated" : "overdue";
    return {planId: plan.id, code: plan.code, parameter: plan.parameter, unit: plan.unit,
      limits: {min: plan.min_value, max: plan.max_value, target: plan.target_value},
      frequencyMinutes: plan.frequency_minutes, escalationMinutes: plan.escalation_minutes,
      holdScope: plan.hold_scope, planVersion: plan.plan_version,
      approvedBy: plan.approved_by, approvedAt: plan.approved_at,
      checkCount: checks.length, lastCheck: last ? {id: last.id, value: last.value, verdict: last.verdict,
        measuredAt: last.measured_at, recordedAt: last.recorded_at, evidenceRef: last.evidence_ref,
        verifiedAt: last.verified_at, verifiedBy: last.verified_by, correctiveAction: last.corrective_action} : null,
      failedUnverified, nextDueAt: new Date(dueAt).toISOString(), minutesLate,
      state, blocksRelease: state !== "ok"};
  });
  return {batchId, batchCode: batch.code, plans: results,
    blocksRelease: results.some(plan => plan.blocksRelease),
    states: [...new Set(results.map(plan => plan.state))]};
}

export function recordCcpCheck(db, {batchId, planId, value, measuredAt, deviceRef, evidenceRef,
  clientEventId, user, requestId}) {
  const batch = batchFor(db, batchId, user);
  if (["prepared", "closed"].includes(batch.status))
    throw conflict("لا يمكن تسجيل فحص CCP قبل بدء الدفعة أو بعد إقفالها.");
  const plan = planForBatch(db, planId, batch);
  if (clientEventId) {
    const replay = one(db, "SELECT * FROM ccp_checks WHERE client_event_id=?", clientEventId);
    if (replay) {
      if (replay.batch_id !== batchId || replay.plan_id !== planId)
        throw conflict("معرّف الحدث مستخدم لفحص CCP آخر.");
      return {check: replay, verdict: replay.verdict, duplicate: true, late: false, holdId: null};
    }
  }
  const measured = number(value, "قيمة فحص CCP", {min: -1e9, max: 1e9});
  const measuredIso = measuredAt ? isoStamp(measuredAt, "وقت القياس") : nowIso();
  const started = batch.started_at ? Date.parse(batch.started_at) : Date.now();
  if (Date.parse(measuredIso) < started - 5 * 60_000)
    throw bad("وقت القياس يسبق تشغيل الدفعة.");
  const below = plan.min_value !== null && measured < Number(plan.min_value);
  const above = plan.max_value !== null && measured > Number(plan.max_value);
  if (!below && !above && plan.min_value === null && plan.max_value === null)
    throw bad("خطة CCP بلا حدود معتمدة؛ لا يمكن إصدار حكم.");
  const verdict = below || above ? "fail" : "pass";
  const recorded = nowIso();
  const late = Date.parse(recorded) - Date.parse(measuredIso) > Number(plan.frequency_minutes) * 60_000;
  const id = randomUUID();
  insert(db, "ccp_checks", {
    id, plan_id: plan.id, batch_id: batchId, value: measured, unit: plan.unit,
    measured_at: measuredIso, recorded_at: recorded, recorded_by: user.id, device_ref: deviceRef ?? null,
    evidence_ref: evidenceRef ?? null, verdict, client_event_id: clientEventId ?? null,
  });
  let holdId = null;
  if (verdict === "fail" && plan.hold_scope === "batch") {
    const active = one(db, "SELECT id FROM batch_holds WHERE batch_id=? AND status='held' ORDER BY held_at DESC LIMIT 1", batchId);
    if (active) holdId = active.id;
    else {
      const placed = placeHold(db, {batchId, reasonCode: `CCP-${plan.code}`.slice(0, 120),
        note: `تجاوز حد ${plan.code} (${plan.parameter} ${measured}${plan.unit} خارج ${plan.min_value}–${plan.max_value}). حجز تلقائي لحين التحقق والمعالجة.`,
        user, requestId});
      holdId = placed.id;
    }
  }
  audit(db, {user, action: "quality.ccp.check", entity: "batch", entityId: batchId,
    detail: {planId: plan.id, code: plan.code, value: measured, unit: plan.unit, verdict,
      measuredAt: measuredIso, late, deviceRef: deviceRef ?? null, evidence: evidenceRef ?? null, holdId}, requestId});
  return {check: one(db, "SELECT * FROM ccp_checks WHERE id=?", id), verdict, duplicate: false, late, holdId};
}

export function verifyCcpCheck(db, {checkId, correctiveAction, verificationRef, user, requestId}) {
  const check = one(db, `SELECT c.*, b.line_id, b.code AS batch_code, l.site_id AS line_site
    FROM ccp_checks c JOIN batches b ON b.id=c.batch_id JOIN lines l ON l.id=b.line_id
    WHERE c.id=?`, checkId);
  if (!check) throw notFound("فحص CCP غير موجود.");
  assertLineScope(db, user, check.line_id, {siteId: check.line_site});
  if (check.verified_at) throw conflict("تم التحقق من هذا الفحص مسبقًا.");
  const action = text(correctiveAction, "إجراء المعالجة", {max: 1000});
  if (action.length < 12) throw bad("إجراء المعالجة يجب أن يكون 12 محرفًا على الأقل.");
  const reference = text(verificationRef, "مرجع التحقق", {max: 120});
  db.prepare(`UPDATE ccp_checks SET corrective_action=?, verification_ref=?, verified_at=?, verified_by=?
    WHERE id=?`).run(action, reference, nowIso(), user.id, checkId);
  audit(db, {user, action: "quality.ccp.verify", entity: "batch", entityId: check.batch_id,
    detail: {checkId, planId: check.plan_id, verdict: check.verdict, correctiveAction: action,
      verificationRef: reference}, requestId});
  return one(db, "SELECT * FROM ccp_checks WHERE id=?", checkId);
}

/** A batch may not be released while a CCP check failed unverified or monitoring is late. */
export function requireCcpClear(db, batchId, now = Date.now()) {
  const batch = one(db, "SELECT b.* FROM batches b WHERE b.id=?", batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const monitor = ccpMonitor(db, batchId, {id: "system", role: "executive", siteId: null}, now);
  if (monitor.blocksRelease) {
    const blocked = monitor.plans.filter(plan => plan.blocksRelease)
      .map(plan => ({plan: plan.code, state: plan.state, nextDueAt: plan.nextDueAt, failedUnverified: plan.failedUnverified}));
    throw new HttpError(409, "CCP_PENDING", "لا يمكن الإفراج قبل استكمال مراقبة CCP والتحقق من المعالجة.", {plans: blocked});
  }
  return true;
}
