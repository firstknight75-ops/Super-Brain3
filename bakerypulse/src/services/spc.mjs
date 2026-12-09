import {randomUUID} from "node:crypto";
import {insert, many, one} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {bad, notFound, number, isoStamp} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";

const round = (value, digits = 3) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const D2 = 1.128; // average moving range constant for individuals (n=2)

export function specFor(db, specId) {
  const spec = one(db, `SELECT q.*, i.code AS item_code, i.name AS item_name FROM quality_specs q
    JOIN items i ON i.id=q.item_id WHERE q.id=?`, specId);
  if (!spec) throw notFound("مواصفة الجودة غير موجودة.");
  return spec;
}

export function recordSpcSample(db, {specId, batchId, value, measuredAt, clientEventId, user, requestId}) {
  const spec = specFor(db, specId);
  if (spec.stage_id) {
    const stage = one(db, "SELECT line_id FROM stages WHERE id=?", spec.stage_id);
    if (!stage) throw bad("مرحلة المواصفة غير موجودة.");
  }
  let batch = null;
  if (batchId) {
    batch = one(db, `SELECT b.*, l.site_id AS line_site, wo.item_id FROM batches b
      JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
    if (!batch) throw notFound("الدفعة غير موجودة.");
    assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
    if (batch.item_id !== spec.item_id) throw bad("مواصفة الجودة لا تنتمي لصنف الدفعة.");
  }
  if (clientEventId) {
    const existing = one(db, "SELECT * FROM spc_samples WHERE client_event_id=?", clientEventId);
    if (existing) return {...existing, duplicate: true};
  }
  const row = {id: randomUUID(), spec_id: spec.id, batch_id: batch?.id ?? null, item_id: spec.item_id,
    parameter: spec.parameter, value: number(value, "قيمة العينة", {min: -1e9, max: 1e9}),
    unit: spec.unit, measured_at: isoStamp(measuredAt, "وقت القياس", {required: false}) ?? nowIso(),
    measured_by: user.id, client_event_id: clientEventId ?? null};
  insert(db, "spc_samples", row);
  audit(db, {user, action: "spc.sample.record", entity: "quality_spec", entityId: spec.id,
    detail: {batch: batch?.code ?? null, value: row.value, unit: row.unit, parameter: spec.parameter}, requestId});
  return {...row, duplicate: false};
}

function violations(points, sigma) {
  const hits = new Map();
  const add = (index, rule) => {
    if (!hits.has(index)) hits.set(index, []);
    hits.get(index).push(rule);
  };
  if (sigma === null || sigma <= 0) return [];
  points.forEach((point, index) => {
    if (point.z != null && Math.abs(point.z) > 3) add(index, "نقطة خارج حدود ٣ سيجما");
    const window = points.slice(Math.max(0, index - 2), index + 1);
    if (window.length === 3 && window.filter(row => Math.abs(row.z) > 2).length >= 2) {
      add(index, "قاعدتان من ثلاث بين ٢ و٣ سيجما");
    }
  });
  let side = 0;
  let sideCount = 0;
  for (let index = 0; index < points.length; index++) {
    const current = Math.sign(points[index].value - points[index].center);
    sideCount = current !== 0 && current === side ? sideCount + 1 : 1;
    side = current;
    if (sideCount >= 7) add(index, "سبع نقاط متتالية على جانب واحد من المتوسط");
  }
  return [...hits.entries()].sort(([a], [b]) => a - b).map(([index, rules]) => ({
    index: index + 1, value: points[index].value, rules,
  }));
}

/** Individuals and moving-range chart with capability against the approved spec. */
export function spcChart(db, {specId, from, to, user}) {
  const spec = specFor(db, specId);
  const clauses = ["spec_id=?"];
  const params = [spec.id];
  if (from) { clauses.push("substr(measured_at,1,10)>=?"); params.push(from); }
  if (to) { clauses.push("substr(measured_at,1,10)<=?"); params.push(to); }
  const rows = many(db, `SELECT s.*, b.code AS batch_code FROM spc_samples s
    LEFT JOIN batches b ON b.id=s.batch_id WHERE ${clauses.join(" AND ")}
    ORDER BY s.measured_at, s.rowid`, ...params);
  const values = rows.map(row => Number(row.value));
  const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const ranges = values.slice(1).map((value, index) => Math.abs(value - values[index]));
  const mrBar = ranges.length ? ranges.reduce((sum, value) => sum + value, 0) / ranges.length : null;
  const sigma = mrBar === null ? null : mrBar / D2;
  const points = rows.map((row, index) => ({
    index: index + 1, id: row.id, batchId: row.batch_id, batchCode: row.batch_code,
    value: Number(row.value), unit: row.unit, measuredAt: row.measured_at,
    center: mean, z: sigma ? (Number(row.value) - mean) / sigma : null,
  }));
  const lcl = mean === null || sigma === null ? null : mean - 3 * sigma;
  const ucl = mean === null || sigma === null ? null : mean + 3 * sigma;
  const findings = violations(points, sigma);
  const flagged = new Set(findings.map(item => item.index));
  for (const point of points) point.outOfControl = flagged.has(point.index);
  const usl = spec.max_value === null ? null : Number(spec.max_value);
  const lsl = spec.min_value === null ? null : Number(spec.min_value);
  let cp = null;
  let cpk = null;
  if (usl !== null && lsl !== null && sigma) {
    cp = (usl - lsl) / (6 * sigma);
    cpk = Math.min((usl - mean) / (3 * sigma), (mean - lsl) / (3 * sigma));
  }
  const counts = rows.reduce((acc, row) => ({...acc, [row.batch_code ?? "manual"]: (acc[row.batch_code ?? "manual"] ?? 0) + 1}), {});
  return {
    spec: {id: spec.id, item: spec.item_name, itemCode: spec.item_code, parameter: spec.parameter,
      unit: spec.unit, min: lsl, max: usl, target: spec.target_value ?? null,
      samplePlan: spec.sample_plan, version: spec.version, approvedAt: spec.approved_at},
    samples: points.length, enoughSamples: points.length >= 8, minimumSamples: 8,
    stats: {mean: mean === null ? null : round(mean), mrBar: mrBar === null ? null : round(mrBar),
      sigma: sigma === null ? null : round(sigma), lcl: lcl === null ? null : round(lcl),
      ucl: ucl === null ? null : round(ucl), usl, lsl,
      cp: cp === null ? null : round(cp, 2), cpk: cpk === null ? null : round(cpk, 2)},
    capability: cpk === null ? {status: "insufficient",
      note: "تحتاج 8 عينات على الأقل وحدود مواصفة معتمدة لحساب Cp/Cpk."}
      : {status: cpk >= 1.33 ? "capable" : cpk >= 1 ? "marginal" : "not_capable",
        note: cpk >= 1.33 ? "قدرة مقبولة (Cpk ≥ 1.33)." : cpk >= 1 ? "قدرة هامشية؛ راجع الانحراف." : "قدرة غير كافية؛ أوقف التحسين على العملية."},
    points, findings,
    byBatch: Object.entries(counts).map(([batch, samples]) => ({batch, samples})),
    note: "مخطط الأفراد والمتحرك (X-MR) بحدود ٣ سيجما من البيانات نفسها؛ ليس بديلًا عن حدود معتمدة مسبقًا.",
    from: from ?? null, to: to ?? null,
  };
}
