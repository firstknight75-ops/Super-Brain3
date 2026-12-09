import {randomUUID} from "node:crypto";
import {insert, many, one, json, parse} from "../db.mjs";
import {nowIso, today} from "../lib/time.mjs";
import {bad, conflict, notFound, text, number, forbidden} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {buildCorrectiveFacts, buildQualityCostFacts} from "./factory-facts.mjs";
import {runEngine} from "./factory-analysis.mjs";

export const ISSUE_METRICS = {
  waste_pct: {label: "نسبة الهدر %", direction: "decrease", unit: "%"},
  yield_pct: {label: "نسبة العائد %", direction: "increase", unit: "%"},
  fail_rate: {label: "نسبة فحوص الفشل %", direction: "decrease", unit: "%"},
  weight_g: {label: "متوسط الوزن (غ)", direction: "increase", unit: "g"},
};
export const COST_KINDS = ["waste", "reinspection", "rework", "returns", "compensation", "correction"];

function issueContext(db, issue) {
  return one(db, `SELECT q.*, b.code AS batch_code, b.status AS batch_status, i.name AS item_name,
      l.code AS line_code FROM quality_issues q JOIN batches b ON b.id=q.batch_id
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    JOIN lines l ON l.id=b.line_id WHERE q.id=?`, issue.id);
}

function assertIssueScope(db,user,issue) {
  const site = one(db,"SELECT site_id FROM lines WHERE id=?",issue.line_id);
  assertLineScope(db,user,issue.line_id,{siteId:site?.site_id});
}

function issueView(db, id, {runAnalyses = false, user, requestId} = {}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", id);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  if (user) assertIssueScope(db,user,issue);
  const context = issueContext(db, issue);
  const costs = many(db, "SELECT * FROM quality_cost_items WHERE issue_id=? ORDER BY posted_at, rowid", id);
  const cycles = many(db, "SELECT * FROM quality_issue_cycles WHERE issue_id=? ORDER BY cycle", id)
    .map(row => ({...row, result: parse(row.result, {})}));
  return {
    ...issue, ...context,
    baseline: {metric: issue.metric, value: issue.baseline_value, unit: issue.baseline_unit},
    target: {value: issue.target_value, direction: issue.target_direction, pct: issue.target_pct,
      windowDays: issue.window_days, minSamples: issue.min_samples, owner: issue.measure_owner},
    corrective: parse(issue.corrective_json, null),
    effectiveness: parse(issue.effectiveness_json, null),
    cycles,
    costs: costs.map(row => ({...row, estimated: Boolean(row.estimated),
      financeApproved: Boolean(row.approved_at)})),
    costSummary: {
      realized: costs.filter(row => !row.estimated && row.approved_at).reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
      estimated: costs.filter(row => row.estimated).reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
      unpriced: costs.filter(row => row.amount === null || row.amount === undefined).length,
    },
    releaseGuard: "نتيجة هذا التقييم لا تُفرج عن أي دفعة؛ الإفراج يبقى عبر مسار الجودة والحجز.",
    runs: runAnalyses ? many(db, `SELECT id, kind, status, data_status, created_at FROM analysis_runs
      WHERE subject_id=? ORDER BY created_at DESC LIMIT 10`, id) : undefined,
  };
}

export function createQualityIssue(db, {batchId, category, title, metric, baselineValue, baselineUnit,
  targetValue, targetDirection, targetPct, windowDays = 30, minSamples = 3, measureOwner, note, user, requestId}) {
  const batch = one(db, `SELECT b.*, wo.item_id FROM batches b
    JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const line = one(db, "SELECT site_id FROM lines WHERE id=?", batch.line_id);
  assertLineScope(db, user, batch.line_id, {siteId: line?.site_id});
  if (!ISSUE_METRICS[metric]) throw bad("مقياس الجودة غير معروف.");
  const measured = ISSUE_METRICS[metric];
  const direction = targetDirection ?? measured.direction;
  if (!["decrease", "increase"].includes(direction)) throw bad("اتجاه الهدف يجب أن يكون decrease أو increase.");
  const baseline = baselineValue === undefined || baselineValue === null || baselineValue === ""
    ? null : number(baselineValue, "خط الأساس", {min: -1e9, max: 1e9});
  const target = targetValue === undefined || targetValue === null || targetValue === ""
    ? null : number(targetValue, "القيمة المستهدفة", {min: -1e9, max: 1e9});
  if (baseline === null || target === null) throw bad("حدد خط الأساس والقيمة المستهدفة عند فتح القضية.");
  const pct = targetPct === undefined || targetPct === null || targetPct === ""
    ? Math.abs(baseline) > 0 ? Math.abs((target - baseline) / baseline * 100) : null
    : number(targetPct, "نسبة التحسن المستهدفة", {min: 0.1, max: 100});
  if (pct === null) throw bad("حدد نسبة تحسن مستهدفة.");
  const window = number(windowDays, "فترة التحقق", {min: 1, max: 365, integer: true});
  const samples = number(minSamples, "الحد الأدنى للعينة", {min: 1, max: 200, integer: true});
  const owner = text(measureOwner, "مسؤول القياس", {max: 120});
  const sequence = Number(one(db, "SELECT COUNT(*) AS n FROM quality_issues").n ?? 0) + 1;
  const id = randomUUID();
  insert(db, "quality_issues", {
    id, code: `QI-${String(sequence).padStart(4, "0")}`, batch_id: batchId, item_id: batch.item_id,
    line_id: batch.line_id, recipe_version_id: batch.recipe_version_id, category: text(category, "صنف القضية", {max: 80}),
    title: text(title, "عنوان القضية", {max: 200}), metric, baseline_value: baseline,
    baseline_unit: baselineUnit ?? measured.unit, target_value: target, target_direction: direction,
    target_pct: pct, window_days: window, min_samples: samples, measure_owner: owner,
    status: "open", prior_issue_id: null, cycle: 1, corrective_json: null,
    effectiveness_json: null, effectiveness_verdict: null, opened_at: nowIso(), opened_by: user.id,
    closed_at: null,
  });
  audit(db, {user, action: "quality.issue.open", entity: "quality_issue", entityId: id,
    detail: {batchId, metric, baseline, target, targetPct: pct, windowDays: window, minSamples: samples,
      measureOwner: owner, note: note ?? null}, requestId});
  return issueView(db, id);
}

export function listQualityIssues(db, {status, limit = 50, user} = {}) {
  return many(db, `SELECT q.*, b.code AS batch_code, i.name AS item_name, l.code AS line_code
    FROM quality_issues q JOIN batches b ON b.id=q.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id JOIN lines l ON l.id=b.line_id
    ${status ? "WHERE q.status=?" : ""} ORDER BY q.opened_at DESC LIMIT ?`,
    ...(status ? [status, Number(limit)] : [Number(limit)])).filter(issue => {
      try { assertIssueScope(db,user,issue); return true; }
      catch (error) { if (error.status === 403) return false; throw error; }
    });
}

export function getQualityIssue(db, id, options = {}) {
  return issueView(db, id, options);
}

export function approveCorrectiveAction(db, {id, baselineValue, targetValue, targetPct, windowDays,
  minSamples, measureOwner, note, user, requestId}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", id);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  if (issue.corrective_json) throw conflict("الإجراء التصحيحي معتمد مسبقًا؛ القيم مثبتة ولا تُعدّل.");
  const lineSite = one(db, "SELECT site_id FROM lines WHERE id=?", issue.line_id)?.site_id;
  assertLineScope(db, user, issue.line_id, {siteId: lineSite});
  const baseline = baselineValue ?? issue.baseline_value;
  const target = targetValue ?? issue.target_value;
  if (baseline === null || target === null) throw bad("لا يمكن تثبيت إجراء بلا خط أساس وقيمة مستهدفة.");
  const pct = targetPct ?? issue.target_pct;
  const window = windowDays ?? issue.window_days;
  const samples = minSamples ?? issue.min_samples;
  if (typeof note !== "string" || note.trim().length < 8) {
    throw bad("وثّق الإجراء التصحيحي المطبق (8 محارف على الأقل).");
  }
  const frozen = {approvedAt: nowIso(), approvedBy: user.id, approvedByName: user.name ?? null,
    baselineValue: Number(baseline), baselineUnit: issue.baseline_unit, targetValue: Number(target),
    targetDirection: issue.target_direction, targetPct: Number(pct), windowDays: Number(window),
    minSamples: Number(samples), measureOwner: measureOwner ?? issue.measure_owner, note: note.trim(),
    rule: "corrective@1.0.0"};
  db.prepare(`UPDATE quality_issues SET baseline_value=?, target_value=?, target_pct=?, window_days=?,
    min_samples=?, measure_owner=?, corrective_json=?, status='corrective_approved' WHERE id=?`)
    .run(frozen.baselineValue, frozen.targetValue, frozen.targetPct, frozen.windowDays,
      frozen.minSamples, frozen.measureOwner, json(frozen), id);
  audit(db, {user, action: "quality.corrective.approve", entity: "quality_issue", entityId: id,
    detail: frozen, requestId});
  return issueView(db, id);
}

export async function evaluateIssueEffectiveness(db, {id, user, requestId, reoccurrence}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", id);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  assertIssueScope(db,user,issue);
  if (!issue.corrective_json) throw conflict("اعتمد الإجراء التصحيحي وثبّت خط الأساس قبل تقييم الفعالية.");
  const facts = buildCorrectiveFacts(db, issue);
  const run = await runEngine(db, {kind: "corrective", subjectType: "quality_issue", subjectId: id,
    subjectLabel: `فعالية إجراء ${issue.code}`, facts, user, requestId});
  const result = run.result;
  const existingCycle = one(db, "SELECT id FROM quality_issue_cycles WHERE issue_id=? AND cycle=?", id, issue.cycle);
  if (existingCycle) {
    db.prepare(`UPDATE quality_issue_cycles SET verdict=?, result=?, closed_at=?, closed_by=? WHERE id=?`)
      .run(result.verdict, json(result), nowIso(), user.id, existingCycle.id);
  } else {
    insert(db, "quality_issue_cycles", {id: randomUUID(), issue_id: id, cycle: issue.cycle,
      verdict: result.verdict, result: json(result), closed_at: nowIso(), closed_by: user.id,
      reopened_issue_id: null});
  }
  const status = result.verdict === "effective" ? "effective"
    : result.verdict === "ineffective" ? "ineffective" : issue.status;
  db.prepare("UPDATE quality_issues SET effectiveness_json=?, effectiveness_verdict=?, status=? WHERE id=?")
    .run(json(result), result.verdict, status, id);
  audit(db, {user, action: "quality.effectiveness.evaluate", entity: "quality_issue", entityId: id,
    detail: {verdict: result.verdict, samples: result.comparison?.evaluatedBatches,
      minSamples: result.comparison?.minSamples, runId: run.id}, requestId});
  return {...issueView(db, id), analysisRunId: run.id, correctionRequired: result.verdict === "ineffective"};
}

/**
 * Opens a new corrective cycle linked to the original issue. The original row
 * and its effectiveness result stay untouched in the case history.
 */
export function reopenQualityIssue(db, {id, batchId, measureOwner, note, user, requestId}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", id);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  if (issue.effectiveness_verdict !== "ineffective") {
    throw conflict(issue.effectiveness_verdict === "insufficient_data"
      ? "البيانات غير كافية للحكم؛ أكمل عينة التحقق قبل فتح دورة تصحيح."
      : "لا تُفتح دورة تصحيح إلا بعد نتيجة غير فعّالة أو عودة العيب.");
  }
  const targetBatchId = batchId ?? issue.batch_id;
  const batch = one(db, `SELECT b.*, wo.item_id FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE b.id=?`, targetBatchId);
  if (!batch) throw notFound("الدفعة التي أُعيد فيها العيب غير موجودة.");
  const line = one(db, "SELECT site_id FROM lines WHERE id=?", batch.line_id);
  assertLineScope(db, user, batch.line_id, {siteId: line?.site_id});
  const previous = parse(issue.effectiveness_json, {});
  const previousMean = previous.stats?.meanAfter;
  const nextCycle = Number(issue.cycle) + 1;
  const code = `${issue.code}-R${nextCycle}`;
  if (one(db, "SELECT id FROM quality_issues WHERE code=?", code)) {
    throw conflict("دورة التصحيح مفتوحة مسبقًا لهذه القضية.");
  }
  const nextId = randomUUID();
  insert(db, "quality_issues", {
    id: nextId, code, batch_id: targetBatchId, item_id: batch.item_id, line_id: batch.line_id,
    recipe_version_id: batch.recipe_version_id, category: issue.category,
    title: `${issue.title} — دورة ${nextCycle}`, metric: issue.metric,
    baseline_value: previousMean ?? issue.baseline_value, baseline_unit: issue.baseline_unit,
    target_value: issue.target_value, target_direction: issue.target_direction, target_pct: issue.target_pct,
    window_days: issue.window_days, min_samples: issue.min_samples,
    measure_owner: measureOwner ?? issue.measure_owner, status: "open", prior_issue_id: issue.id,
    cycle: nextCycle, corrective_json: null, effectiveness_json: null, effectiveness_verdict: null,
    opened_at: nowIso(), opened_by: user.id, closed_at: null,
  });
  db.prepare("UPDATE quality_issues SET status='closed', closed_at=? WHERE id=?").run(nowIso(), id);
  db.prepare("UPDATE quality_issue_cycles SET reopened_issue_id=? WHERE issue_id=? AND cycle=?")
    .run(nextId, id, issue.cycle);
  audit(db, {user, action: "quality.issue.reopen", entity: "quality_issue", entityId: nextId,
    detail: {priorIssueId: id, cycle: nextCycle, batchId: targetBatchId, note: note ?? null,
      previousVerdict: issue.effectiveness_verdict, previousResult: previous.stats ?? null}, requestId});
  return {...issueView(db, nextId), priorIssue: {...issueView(db, id), priorIssue: undefined},
    previousResult: previous};
}

export function addQualityCost(db, {issueId, kind, amount, estimated, batchId, movementRef, documentRef,
  allocationRule, correctionOf, note, user, requestId}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", issueId);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  if (!COST_KINDS.includes(kind)) throw bad("نوع بند التكلفة غير معروف.");
  const rule = text(allocationRule, "قاعدة التخصيص", {max: 300});
  const targetBatch = batchId ?? issue.batch_id;
  if (!one(db, "SELECT id FROM batches WHERE id=?", targetBatch)) throw notFound("الدفعة غير موجودة.");
  const isCorrection = Boolean(correctionOf) || kind === "correction";
  if (!isCorrection && !movementRef && !documentRef) {
    throw bad("كل بند تكلفة يحتاج مرجع حركة مخزون أو مستندًا تجاريًا.");
  }
  if (isCorrection && !correctionOf) throw bad("التصحيح يحتاج مرجع البند أو المستند الأصلي.");
  const priced = amount !== undefined && amount !== null && amount !== "";
  const value = priced ? Number(amount) : null;
  if (priced && !Number.isFinite(value)) throw bad("مبلغ البند غير صالح.");
  if (value !== null && value < 0 && !isCorrection) throw bad("المبلغ السالب مسموح للتصحيحات فقط.");
  const reference = movementRef || documentRef || correctionOf;
  const duplicate = one(db, `SELECT c.*, q.code AS issue_code FROM quality_cost_items c
    JOIN quality_issues q ON q.id=c.issue_id WHERE c.issue_id=? AND c.kind=? AND
      ((? IS NOT NULL AND c.document_ref=?) OR (? IS NOT NULL AND c.movement_ref=?) OR
       (? IS NOT NULL AND c.correction_of=?))`,
    issueId, kind, documentRef ?? null, documentRef ?? null, movementRef ?? null, movementRef ?? null,
    correctionOf ?? null, correctionOf ?? null);
  if (duplicate) throw conflict(`البند مكرر داخل القضية (مرجع ${reference}).`);
  const foreign = one(db, `SELECT c.*, q.code AS issue_code FROM quality_cost_items c
    JOIN quality_issues q ON q.id=c.issue_id WHERE c.issue_id<>? AND c.batch_id=? AND
      ((? IS NOT NULL AND c.document_ref=?) OR (? IS NOT NULL AND c.movement_ref=?))
      AND (? IS NULL OR ABS(COALESCE(c.amount,0)-?)<0.01)`,
    issueId, targetBatch, documentRef ?? null, documentRef ?? null, movementRef ?? null, movementRef ?? null,
    value, value ?? 0);
  if (foreign) throw conflict(`التكلفة مسجلة مسبقًا في القضية ${foreign.issue_code}.`);
  const id = randomUUID();
  insert(db, "quality_cost_items", {id, issue_id: issueId, kind, amount: value,
    estimated: estimated ? 1 : 0, batch_id: targetBatch, movement_ref: movementRef ?? null,
    document_ref: documentRef ?? null, allocation_rule: rule, correction_of: correctionOf ?? null,
    note: note ?? null, posted_at: nowIso(), posted_by: user.id, approved_at: null, approved_by: null});
  audit(db, {user, action: "quality.cost.add", entity: "quality_issue", entityId: issueId,
    detail: {costId: id, kind, amount: value, estimated: Boolean(estimated), batchId: targetBatch,
      reference, allocationRule: rule, correctionOf: correctionOf ?? null}, requestId});
  return issueView(db, issueId);
}

export function approveQualityCosts(db, {issueId, itemIds, user, requestId}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", issueId);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  const pending = many(db, `SELECT * FROM quality_cost_items WHERE issue_id=? AND approved_at IS NULL`,
    issueId).filter(row => !itemIds?.length || itemIds.includes(row.id));
  if (!pending.length) return issueView(db, issueId);
  for (const row of pending) {
    db.prepare("UPDATE quality_cost_items SET approved_at=?, approved_by=? WHERE id=?")
      .run(nowIso(), user.id, row.id);
  }
  audit(db, {user, action: "quality.cost.approve", entity: "quality_issue", entityId: issueId,
    detail: {items: pending.map(row => row.id), amount: pending.reduce((sum, row) => sum + Number(row.amount ?? 0), 0)},
    requestId});
  return issueView(db, issueId);
}

export async function analyzeIssueCost(db, {issueId, user, requestId}) {
  const issue = one(db, "SELECT * FROM quality_issues WHERE id=?", issueId);
  if (!issue) throw notFound("قضية الجودة غير موجودة.");
  assertIssueScope(db,user,issue);
  const facts = buildQualityCostFacts(db, issue);
  const run = await runEngine(db, {kind: "quality-cost", subjectType: "quality_issue", subjectId: issueId,
    subjectLabel: `تكلفة الجودة ${issue.code}`, facts, user, requestId});
  return run;
}
