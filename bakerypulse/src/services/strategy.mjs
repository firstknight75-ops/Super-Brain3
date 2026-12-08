import {randomUUID} from "node:crypto";
import {insert, many, one, json, parse, update, count} from "../db.mjs";
import {nowIso, today, addDays} from "../lib/time.mjs";
import {bad, conflict, notFound, number, oneOf, text, isoDay} from "../lib/errors.mjs";
import {audit} from "../lib/auth.mjs";
import {kpis} from "./analytics.mjs";

const METRICS = {
  cost_per_carton: {label: "تكلفة الكرتونة المطابقة", unit: "IQD", direction: "down"},
  waste_pct: {label: "نسبة الهدر", unit: "ratio", direction: "down"},
  quality: {label: "الإنتاج المطابق من أول مرة", unit: "ratio", direction: "up"},
  oee: {label: "الفعالية الكلية", unit: "ratio", direction: "up"},
  on_time_close: {label: "الإقفال في الموعد", unit: "ratio", direction: "up"},
  cost_variance: {label: "فرق التكلفة", unit: "IQD", direction: "down"},
};

function measure(db, metric) {
  const values = kpis(db, {from: addDays(today(), -30), to: today()});
  const kpi = values.find(item => item.key === metric);
  return {value: kpi?.value ?? null, source: kpi?.source ?? null, completeness: kpi?.completeness ?? 0,
    numerator: kpi?.numerator ?? null, denominator: kpi?.denominator ?? null};
}

export function strategyView(db) {
  const objectives = many(db, "SELECT * FROM objectives ORDER BY period_start DESC, code");
  const keyResults = many(db, "SELECT * FROM key_results ORDER BY code");
  const initiatives = many(db, "SELECT * FROM initiatives ORDER BY code");
  const shares = many(db, "SELECT * FROM attribution_shares");
  const links = many(db, `SELECT dl.*, sc.stage, sc.subject FROM decision_links dl
    LEFT JOIN sb_cases sc ON sc.sb_case_id=dl.sb_case_id`);
  const cases = many(db, "SELECT * FROM sb_cases");
  return {
    objectives: objectives.map(objective => ({
      ...objective,
      keyResults: keyResults.filter(kr => kr.objective_id === objective.id).map(kr => {
        const observed = measure(db, kr.source_metric);
        const direction = kr.direction;
        const progress = observed.value === null || kr.baseline === kr.target ? null
          : direction === "down"
            ? Math.max(0, Math.min(1.5, (kr.baseline - observed.value) / (kr.baseline - kr.target)))
            : Math.max(0, Math.min(1.5, (observed.value - kr.baseline) / (kr.target - kr.baseline)));
        const totalShare = shares.filter(share => share.key_result_id === kr.id)
          .reduce((sum, share) => sum + Number(share.share_pct), 0);
        return {
          ...kr, ...observed, progress: progress === null ? null : Number(progress.toFixed(3)),
          attributionTotal: Number(totalShare.toFixed(2)),
          initiatives: initiatives.filter(item => item.key_result_id === kr.id).map(initiative => ({
            ...initiative,
            currentShare: Number(shares.find(share => share.initiative_id === initiative.id)?.share_pct ?? 0),
            cases: links.filter(link => link.initiative_id === initiative.id).map(link => ({
              caseId: link.sb_case_id, stage: link.stage, subject: link.subject,
              impactValue: link.impact_value, measurement: parse(link.measurement, null),
            })),
          })),
        };
      }),
    })),
    unlinkedCases: cases.filter(row => !links.some(link => link.sb_case_id === row.sb_case_id))
      .map(row => {
        const snapshot = parse(row.snapshot, {});
        return {caseId: row.sb_case_id, title: snapshot.title, stage: row.stage, expected: snapshot.expected,
          batchId: links.find(link => link.sb_case_id === row.sb_case_id)?.batch_id ?? null};
      }),
    metrics: METRICS,
    updatedAt: new Date().toISOString(),
  };
}

export function createObjective(db, {code, title, description, periodStart, periodEnd, owner, user, requestId}) {
  const id = randomUUID();
  insert(db, "objectives", {
    id, code: text(code, "رمز الهدف", {max: 40}), title: text(title, "عنوان الهدف", {max: 200}),
    description: description ?? null, period_start: isoDay(periodStart, "بداية الفترة"),
    period_end: isoDay(periodEnd, "نهاية الفترة"), owner: owner ?? user.name, status: "active",
  });
  audit(db, {user, action: "strategy.objective.create", entity: "objective", entityId: id,
    detail: {code, title}, requestId});
  return one(db, "SELECT * FROM objectives WHERE id=?", id);
}

export function createKeyResult(db, {objectiveId, code, name, baseline, target, sourceMetric, user, requestId}) {
  const objective = one(db, "SELECT * FROM objectives WHERE id=?", objectiveId);
  if (!objective) throw notFound("الهدف غير موجود.");
  const metric = METRICS[sourceMetric];
  if (!metric) throw bad("مصدر قراءة غير معروف للنتيجة.");
  const start = number(baseline, "خط الأساس");
  const goal = number(target, "المستهدف");
  if (start === goal) throw bad("المستهدف يجب أن يختلف عن خط الأساس.");
  if (metric.direction === "down" && goal > start) throw bad("هذه النتيجة تنخفض؛ يجب أن يكون المستهدف أقل من الأساس.");
  if (metric.direction === "up" && goal < start) throw bad("هذه النتيجة ترتفع؛ يجب أن يكون المستهدف أعلى من الأساس.");
  const id = randomUUID();
  insert(db, "key_results", {
    id, objective_id: objectiveId, code: text(code, "رمز النتيجة", {max: 40}), name: text(name, "اسم النتيجة", {max: 200}),
    baseline: start, target: goal, unit: metric.unit, direction: metric.direction,
    source_metric: sourceMetric, updated_at: nowIso(),
  });
  audit(db, {user, action: "strategy.kr.create", entity: "key_result", entityId: id,
    detail: {code, baseline: start, target: goal, sourceMetric}, requestId});
  return one(db, "SELECT * FROM key_results WHERE id=?", id);
}

export function createInitiative(db, {code, title, keyResultId, budget, owner, user, requestId}) {
  const kr = one(db, "SELECT * FROM key_results WHERE id=?", keyResultId);
  if (!kr) throw notFound("النتيجة الرئيسية غير موجودة.");
  const amount = number(budget ?? 0, "ميزانية المبادرة", {min: 0});
  const id = randomUUID();
  insert(db, "initiatives", {
    id, code: text(code, "رمز المبادرة", {max: 40}), title: text(title, "عنوان المبادرة", {max: 200}),
    key_result_id: keyResultId, budget: amount, status: "active", owner: owner ?? user.name,
    started_at: today(), ended_at: null,
  });
  audit(db, {user, action: "strategy.initiative.create", entity: "initiative", entityId: id,
    detail: {code, budget: amount, keyResult: kr.code}, requestId});
  return one(db, "SELECT * FROM initiatives WHERE id=?", id);
}

export function setAttribution(db, {keyResultId, shares, user, requestId}) {
  const kr = one(db, "SELECT * FROM key_results WHERE id=?", keyResultId);
  if (!kr) throw notFound("النتيجة الرئيسية غير موجودة.");
  if (!Array.isArray(shares) || shares.length > 20) throw bad("حدد حصصًا لمبادرات النتيجة.");
  const validated = [];
  let total = 0;
  for (const share of shares) {
    const initiative = one(db, "SELECT * FROM initiatives WHERE id=?", share.initiativeId);
    if (!initiative) throw notFound("مبادرة غير موجودة.");
    if (initiative.key_result_id && initiative.key_result_id !== keyResultId) {
      throw conflict(`المبادرة ${initiative.code} مرتبطة بنتيجة أخرى.`);
    }
    const pct = number(share.sharePct, "حصة الإسناد", {min: 0.01, max: 100});
    total += pct;
    validated.push({initiative, pct});
  }
  if (total > 100.0001) throw conflict(`مجموع حصص الإسناد ${total.toFixed(2)}% يتجاوز 100%.`, {total});
  db.prepare("DELETE FROM attribution_shares WHERE key_result_id=?").run(keyResultId);
  for (const {initiative, pct} of validated) {
    insert(db, "attribution_shares", {
      id: randomUUID(), key_result_id: keyResultId, initiative_id: initiative.id, share_pct: pct,
    });
    if (!initiative.key_result_id) db.prepare("UPDATE initiatives SET key_result_id=? WHERE id=?").run(keyResultId, initiative.id);
  }
  audit(db, {user, action: "strategy.attribution", entity: "key_result", entityId: keyResultId,
    detail: {shares, total}, requestId});
  return {keyResultId, total: Number(total.toFixed(2)), shares: shares.length};
}

export function objectiveView(db, objectiveId) {
  const view = strategyView(db);
  const objective = view.objectives.find(item => item.id === objectiveId);
  if (!objective) throw notFound("الهدف غير موجود.");
  return objective;
}

export function decisionTrace(db, caseId) {
  const cached = one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", caseId);
  if (!cached) throw notFound("القضية غير موجودة.");
  const link = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", caseId);
  const deviation = link ? one(db, "SELECT * FROM deviations WHERE id=?", link.deviation_id) : null;
  const batch = deviation ? one(db, `SELECT b.*, i.name AS item_name, wo.code AS work_order_code
    FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id WHERE b.id=?`, deviation.batch_id) : null;
  const initiative = link?.initiative_id ? one(db, "SELECT * FROM initiatives WHERE id=?", link.initiative_id) : null;
  const keyResult = link?.key_result_id ? one(db, "SELECT * FROM key_results WHERE id=?", link.key_result_id) : null;
  const cost = batch ? one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batch.id) : null;
  const measurement = parse(link?.measurement, null);
  return {
    keyResult: keyResult ? {code: keyResult.code, name: keyResult.name, baseline: keyResult.baseline,
      target: keyResult.target, unit: keyResult.unit} : null,
    initiative: initiative ? {code: initiative.code, title: initiative.title, budget: initiative.budget} : null,
    case: {id: caseId, stage: cached.stage, subject: cached.subject},
    deviation: deviation ? {code: deviation.code, metric: deviation.metric, baseline: deviation.baseline,
      actual: deviation.actual, unit: deviation.unit, impact: deviation.impact_amount, source: deviation.source} : null,
    batch: batch ? {id: batch.id, code: batch.code, item: batch.item_name, workOrder: batch.work_order_code} : null,
    cost: cost ? {version: cost.version, costPerCarton: cost.cost_per_carton, variance: cost.variance_total,
      status: cost.status, computedAt: cost.computed_at} : null,
    scenario: parse(link?.scenario, null),
    decision: parse(link?.decision, null),
    measurement,
    chain: ["النتيجة", "المبادرة", "القضية", "الدفعة", "الانحراف", "القرار", "القياس"],
  };
}

export function strategySeedingNeeded(db) {
  return count(db, "SELECT COUNT(*) AS n FROM objectives") === 0;
}
