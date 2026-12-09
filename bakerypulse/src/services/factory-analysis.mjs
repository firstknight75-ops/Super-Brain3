import {randomUUID} from "node:crypto";
import {createHash} from "node:crypto";
import {insert, many, one, json, parse} from "../db.mjs";
import {nowIso, today, addDays, isDay} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, forbidden, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";
import {call,factoryAnalysis} from "./brain.mjs";
import {buildImpactFacts, buildBatchSizingFacts, buildEquipmentFacts} from "./factory-facts.mjs";

const stable = value => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
};
const hash = value => createHash("sha256").update(stable(value)).digest("hex");
const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

const ENDPOINTS = {impact: "impact-analysis", "batch-sizing": "batch-sizing",
  "equipment-strategy": "equipment-strategy", corrective: "corrective-effectiveness",
  "quality-cost": "quality-cost"};
const RULES = {impact: "impact@1.0.0", "batch-sizing": "batch-sizing@1.0.0",
  "equipment-strategy": "equipment-strategy@1.0.0", corrective: "corrective@1.0.0",
  "quality-cost": "quality-cost@1.0.0"};

/** Rebuildable facts signature: what must not move between analysis and approval. */
export function constraintSignature(kind, facts) {
  if (kind === "impact") {
    return {
      stock: (facts.stock ?? []).map(row => ({itemId: row.itemId, available: row.qtyAvailable,
        held: row.qtyHeld, expired: row.qtyExpired, reserved: row.qtyReserved})),
      orders: (facts.affectedOrders ?? []).map(row => ({id: row.id, qtyOrdered: row.qtyOrdered,
        qtyShipped: row.qtyShipped, impactedQty: row.impactedQty, dueDate: row.dueDate,
        batchIds: row.batchIds})),
      lines: (facts.lines ?? []).map(row => ({id: row.id, qualifiedItems: row.qualifiedItems,
        availableMinutes: row.availableMinutes})),
      shift: facts.extraShift?.available === true && facts.extraShift?.minutes > 0,
    };
  }
  if (kind === "batch-sizing") {
    return {
      orders: (facts.orders ?? []).map(row => ({id: row.id, qty: row.qty, dueDate: row.dueDate})),
      materials: facts.materials?.availableUnits, capacity: facts.capacity?.availableMinutes,
      run: facts.run, equipment: facts.equipment,
    };
  }
  if (kind === "equipment-strategy") {
    return {
      options: facts.options, quotes: facts.quotes,
      failures: facts.history?.failures?.length ?? 0,
      downtimeHours: facts.history?.downtimeHours ?? 0,
      energy: facts.energyReadings, horizon: facts.horizonYears,
    };
  }
  return {facts};
}

function analysisView(db, id) {
  const run = one(db, "SELECT * FROM analysis_runs WHERE id=?", id);
  if (!run) throw notFound("التحليل غير موجود.");
  const snapshot = one(db, "SELECT * FROM analysis_snapshots WHERE id=?", run.snapshot_id);
  const decision = one(db, "SELECT * FROM analysis_decisions WHERE run_id=?", id);
  return {
    ...run,
    result: parse(run.result, {}),
    recommended: parse(run.recommended, null),
    missing: parse(run.missing, []),
    snapshot: snapshot ? {...snapshot, facts: undefined,
      assumptions: parse(snapshot.assumptions, []), missing: parse(snapshot.missing, []),
      request_key: undefined} : null,
    decision: decision ? {...decision, revalidation: parse(decision.revalidation, null),
      measurement: parse(decision.measurement, null), expected: parse(decision.expected, {})} : null,
  };
}

export async function runEngine(db, {kind, subjectType, subjectId, subjectLabel, facts, user, requestId, key}) {
  const requestKey = key ? `${kind}:${String(key)}` : null;
  if (requestKey) {
    const existing = one(db, "SELECT id FROM analysis_runs WHERE snapshot_id IN (SELECT id FROM analysis_snapshots WHERE request_key=?)", requestKey);
    if (existing) return analysisView(db, existing.id);
  }
  const snapshotId = randomUUID();
  facts.snapshot = {...facts.snapshot, id: snapshotId};
  const constraintHash = hash(constraintSignature(kind, facts));
  const row = {id: randomUUID(), kind, subjectType, subjectId, subjectLabel, facts,
    snapshot: facts.snapshot, constraintHash, requestKey, createdAt: nowIso(), createdBy: user?.id ?? null};
  insert(db, "analysis_snapshots", {
    id: snapshotId, kind, subject_type: subjectType, subject_id: subjectId,
    source: facts.snapshot.source, period_from: facts.snapshot.period?.from ?? null,
    period_to: facts.snapshot.period?.to ?? null, unit: facts.snapshot.unit ?? null,
    rule_version: facts.snapshot.ruleVersion ?? RULES[kind], facts_hash: hash({facts, input: facts.input ?? null}),
    constraint_hash: constraintHash, facts: json(facts), assumptions: json(facts.snapshot.assumptions ?? []),
    missing: json(facts.snapshot.missing ?? []), created_at: row.createdAt, created_by: row.createdBy,
    request_key: requestKey,
  });
  let result;
  try {
    result = ["corrective","quality-cost","equipment-strategy"].includes(kind) ? await factoryAnalysis({kind,facts}) :
      (await call(ENDPOINTS[kind], {method:"POST",body:facts})).data;
  } catch (error) {
    insert(db, "analysis_runs", {
      id: row.id, kind, snapshot_id: snapshotId, subject_type: subjectType, subject_id: subjectId,
      subject_label: subjectLabel, engine: ENDPOINTS[kind], engine_version: null, status: "engine_unavailable",
      result: json({error: error.message, code: error.code ?? "BRAIN_ERROR"}),
      recommended: null, data_status: "unavailable", missing: json(facts.snapshot.missing ?? []),
      created_at: row.createdAt, created_by: row.createdBy,
    });
    throw error;
  }
  insert(db, "analysis_runs", {
    id: row.id, kind, snapshot_id: snapshotId, subject_type: subjectType, subject_id: subjectId,
    subject_label: subjectLabel, engine: result.engine ?? ENDPOINTS[kind],
    engine_version: result.engineVersion ?? null, status: "completed", result: json(result),
    recommended: json(result.recommended ?? null), data_status: result.dataStatus ?? "complete",
    missing: json(result.missingData ?? facts.snapshot.missing ?? []),
    created_at: row.createdAt, created_by: row.createdBy,
  });
  audit(db, {user, action: `analysis.${kind}.run`, entity: "analysis_run", entityId: row.id,
    detail: {subjectType, subjectId, dataStatus: result.dataStatus,
      recommended: result.recommended?.id ?? result.recommended?.key ?? null,
      missing: result.missingData ?? []}, requestId});
  return analysisView(db, row.id);
}

export async function analyzeImpact(db, {lineId, subjectType, subjectId, input = {}, user, requestId, key}) {
  const line = one(db, "SELECT * FROM lines WHERE id=?", lineId);
  if (!line) throw notFound("خط الإنتاج غير موجود.");
  assertLineScope(db, user, line.id, {siteId: line.site_id});
  const facts = {...buildImpactFacts(db, {lineId, subjectType, subjectId, input}), input};
  const label = subjectType === "batch_hold"
    ? `أثر حجز الدفعة ${facts.case.subjectCode ?? ""}`.trim()
    : `أثر توقف الخط ${line.code}`;
  return runEngine(db, {kind: "impact", subjectType,
    subjectId: subjectType === "batch_hold" ? facts.case.subjectId : line.id,
    subjectLabel: label, facts, user, requestId, key});
}

export async function analyzeBatchSizing(db, {itemId, lineId, input = {}, user, requestId, key}) {
  const facts = {...buildBatchSizingFacts(db, {itemId, input: {...input, lineId}}), input: {...input, lineId}};
  if (user && !["executive", "admin"].includes(user.role)) {
    for (const lineIdScoped of new Set(facts.orders.map(order => order.lineId))) {
      const line = one(db, "SELECT site_id FROM lines WHERE id=?", lineIdScoped);
      assertLineScope(db, user, lineIdScoped, {siteId: line?.site_id});
    }
  }
  return runEngine(db, {kind: "batch-sizing", subjectType: "item", subjectId: itemId,
    subjectLabel: `حجم دفعة ${facts.item.name}`, facts, user, requestId, key});
}

export async function analyzeEquipment(db, {equipmentId, input = {}, user, requestId, key}) {
  const equipment = one(db, `SELECT e.*, m.line_id FROM equipment e JOIN machines m ON m.id=e.machine_id
    WHERE e.id=?`, equipmentId);
  if (!equipment) throw notFound("المعدة غير موجودة.");
  const line = one(db, "SELECT site_id FROM lines WHERE id=?", equipment.line_id);
  assertLineScope(db, user, equipment.line_id, {siteId: line?.site_id});
  const facts = {...buildEquipmentFacts(db, {equipmentId, input}), input};
  return runEngine(db, {kind: "equipment-strategy", subjectType: "equipment", subjectId: equipmentId,
    subjectLabel: `قرار المعدة ${facts.equipment.name}`, facts, user, requestId, key});
}

export function listAnalyses(db, {kind, limit = 50} = {}) {
  return many(db, `SELECT r.*, s.rule_version, s.source, s.period_from, s.period_to, s.unit
    FROM analysis_runs r JOIN analysis_snapshots s ON s.id=r.snapshot_id
    ${kind ? "WHERE r.kind=?" : ""} ORDER BY r.created_at DESC LIMIT ?`, ...(kind ? [kind, Number(limit)] : [Number(limit)]))
    .map(row => ({...row, result: undefined, recommended: parse(row.recommended, null), missing: parse(row.missing, [])}));
}

export function getAnalysis(db, id) {
  return analysisView(db, id);
}

function rebuildFacts(db, run, kind) {
  const facts = parse(one(db, "SELECT facts FROM analysis_snapshots WHERE id=?", run.snapshot_id).facts, {});
  const input = facts.input ?? {};
  if (kind === "impact") {
    return buildImpactFacts(db, {lineId: facts.case.lineId, subjectType: facts.case.type,
      subjectId: facts.case.subjectId, input});
  }
  if (kind === "batch-sizing") {
    return buildBatchSizingFacts(db, {itemId: run.subject_id, input: {...input, lineId: facts.orders?.[0]?.lineId}});
  }
  if (kind === "equipment-strategy") {
    return buildEquipmentFacts(db, {equipmentId: run.subject_id, input});
  }
  return facts;
}

export async function approveAnalysis(db, {id, alternativeId, objective, owner, measureDue, note,
  sbCaseId, maintenanceOrderId, investmentRef, user, requestId}) {
  const run = one(db, "SELECT * FROM analysis_runs WHERE id=?", id);
  if (!run) throw notFound("التحليل غير موجود.");
  if (run.status !== "completed") throw conflict("لا يمكن اعتماد تحليل لم يكتمل تنفيذه.");
  if (one(db, "SELECT id FROM analysis_decisions WHERE run_id=?", id)) {
    throw conflict("سبق اعتماد هذا التحليل؛ أي تعديل يحتاج تحليلًا جديدًا.");
  }
  const result = parse(run.result, {});
  const alternatives = Array.isArray(result.alternatives) ? result.alternatives : [];
  const option = alternatives.find(item => item.id === alternativeId);
  const isEquipment = run.kind === "equipment-strategy";
  const equipmentOption = Array.isArray(result.options) ? result.options.find(item => item.key === alternativeId) : null;
  if (!option && !equipmentOption) throw bad("البديل المختار غير موجود في نتيجة التحليل.");
  if ((option && !option.feasible) || (equipmentOption && !equipmentOption.feasible)) throw conflict("لا يمكن اعتماد بديل غير ممكن التنفيذ.");
  const target = text(objective, "هدف القياس", {max: 300});
  const responsible = text(owner, "مسؤول القياس", {max: 120});
  if (!isDay(measureDue) || measureDue < today()) throw bad("حدد موعد قياس مستقبليًا بصيغة YYYY-MM-DD.");
  if (note && note.trim().length < 8) throw bad("وثّق ملاحظة الاعتماد (8 محارف على الأقل).");

  const rebuilt = rebuildFacts(db, run, run.kind);
  const snapshot = one(db, "SELECT * FROM analysis_snapshots WHERE id=?", run.snapshot_id);
  const rebuiltHash = hash(constraintSignature(run.kind, rebuilt));
  if (rebuiltHash !== snapshot.constraint_hash) {
    const before = parse(snapshot.facts, {});
    throw new HttpError(409, "STALE_INPUTS",
      "تغيّر المخزون أو الحجز أو السعة أو الطلب بعد المحاكاة؛ أعد تشغيل التحليل قبل الاعتماد.",
      {changed: diffConstraints(run.kind, before, rebuilt)});
  }
  if (sbCaseId) {
    const linked = one(db, "SELECT sb_case_id FROM sb_cases WHERE sb_case_id=?", sbCaseId);
    if (!linked) throw bad("قضية Super Brain غير موجودة محليًا؛ حدّثها أولًا.");
  }
  const expected = option ? {
    alternativeId: option.id, label: option.label,
    covers: option.covers ?? [], coveredQty: option.totals?.coveredQty ?? 0,
    maxDelayDays: option.totals?.maxDelayDays ?? 0, extraCost: option.totals?.extraCost ?? 0,
    baselineTotalCost: result.baseline?.totals?.totalCost ?? null,
    totalCost: option.totals?.totalCost ?? null,
  } : {
    alternativeId: equipmentOption.key, label: equipmentOption.label,
    tco: equipmentOption.tco, perYear: equipmentOption.perYear,
    payback: equipmentOption.payback ?? null,
    baselineTotalCost: result.options?.find(row => row.key === "continue")?.tco ?? null,
  };
  const decisionId = randomUUID();
  insert(db, "analysis_decisions", {
    id: decisionId, run_id: id, alternative_id: expected.alternativeId,
    analysis_version: `${run.engine_version ?? "unknown"}|${snapshot.rule_version}`,
    snapshot_hash: snapshot.facts_hash, objective: target, owner: responsible, measure_due: measureDue,
    note: note?.trim() ?? null, status: "approved", approved_at: nowIso(), approved_by: user.id,
    revalidation: json({checkedAt: nowIso(), constraintsHash: rebuiltHash, passed: true}),
    measurement: null, measured_at: null, measured_by: null, sb_case_id: sbCaseId ?? null,
    maintenance_order_id: maintenanceOrderId ?? null, investment_ref: investmentRef ?? null,
    expected: json(expected),
  });
  db.prepare("UPDATE analysis_runs SET status='approved' WHERE id=?").run(id);
  audit(db, {user, action: "analysis.approve", entity: "analysis_run", entityId: id,
    detail: {decisionId, alternativeId: expected.alternativeId, objective: target, owner: responsible,
      measureDue, sbCaseId: sbCaseId ?? null, maintenanceOrderId: maintenanceOrderId ?? null,
      investmentRef: investmentRef ?? null}, requestId});
  return analysisView(db, id);
}

function diffConstraints(kind, before, after) {
  const differences = [];
  if (kind === "impact") {
    for (const row of after.stock ?? []) {
      const previous = (before.stock ?? []).find(item => item.itemId === row.itemId);
      if (!previous) differences.push({field: `stock.${row.itemId}`, before: null, after: row.qtyAvailable});
      else if (previous.qtyAvailable !== row.qtyAvailable || previous.qtyHeld !== row.qtyHeld) {
        differences.push({field: `stock.${row.itemId}`, before: previous.qtyAvailable, after: row.qtyAvailable,
          heldBefore: previous.qtyHeld, heldAfter: row.qtyHeld});
      }
    }
    for (const row of after.affectedOrders ?? []) {
      const previous = (before.affectedOrders ?? []).find(item => item.id === row.id);
      if (previous && (previous.qtyShipped !== row.qtyShipped || previous.impactedQty !== row.impactedQty)) {
        differences.push({field: `order.${row.code}`, before: previous.impactedQty, after: row.impactedQty});
      }
    }
  } else if (kind === "batch-sizing") {
    if (before.materials?.availableUnits !== after.materials?.availableUnits) differences.push({
      field: "materials", before: before.materials?.availableUnits, after: after.materials?.availableUnits});
    if ((before.orders ?? []).length !== (after.orders ?? []).length) differences.push({
      field: "orders", before: before.orders?.length, after: after.orders?.length});
  } else if (kind === "equipment-strategy") {
    if ((before.quotes ?? []).length !== (after.quotes ?? []).length) differences.push({
      field: "quotes", before: before.quotes?.length, after: after.quotes?.length});
  }
  return differences;
}

export function verifyAnalysis(db, {id, actualCost, actualCostRef, note, user, requestId}) {
  const run = one(db, "SELECT * FROM analysis_runs WHERE id=?", id);
  if (!run) throw notFound("التحليل غير موجود.");
  const decision = one(db, "SELECT * FROM analysis_decisions WHERE run_id=?", id);
  if (!decision) throw conflict("لا يوجد قرار معتمد لقياس أثره.");
  const expected = parse(decision.expected, {});
  let orderResults = [];
  if (run.kind === "impact") {
    orderResults = (expected.covers ?? []).map(row => {
      const shipments = many(db, `SELECT s.* FROM sales_order_shipments s JOIN sales_orders o ON o.id=s.order_id
        WHERE o.code=? ORDER BY s.shipped_at`, row.code);
      const shippedQty = shipments.reduce((sum, shipment) => sum + Number(shipment.qty), 0);
      const actualAt = shipments.at(-1)?.shipped_at ?? null;
      const expectedAt = row.dueDate ? addDays(row.dueDate, Math.ceil(Number(row.delayDays ?? 0))) : null;
      const varianceDays = actualAt && expectedAt
        ? Math.round((Date.parse(actualAt) - Date.parse(`${expectedAt}T23:59:59+03:00`)) / 86_400_000) : null;
      return {orderId: row.orderId, code: row.code, expectedQty: row.qty, shippedQty: round(shippedQty),
        dueDate: row.dueDate, expectedShipBy: expectedAt, actualShipAt: actualAt,
        delayVarianceDays: varianceDays,
        quantityVariance: round(shippedQty - Number(row.qty)),
        shipped: shippedQty >= Number(row.qty) - 0.001,
        evidence: shipments.map(shipment => ({document: shipment.document, qty: shipment.qty,
          shippedAt: shipment.shipped_at, invoice: shipment.invoice_document}))};
    });
  }
  const actual = actualCost === undefined || actualCost === null || actualCost === "" ? null : Number(actualCost);
  if (actual !== null && !Number.isFinite(actual)) throw bad("الكلفة الفعلية غير صالحة.");
  const expectedCost = run.kind === "impact" ? Number(expected.extraCost ?? 0) : Number(expected.tco ?? 0);
  const measurement = {
    measuredAt: nowIso(), measuredBy: user.id,
    expectedCost, actualCost: actual, costVariance: actual === null ? null : round(actual - expectedCost),
    actualCostRef: actualCostRef ?? null, note: note ?? null,
    orders: orderResults,
    coverage: {expected: expected.coveredQty ?? null,
      shipped: orderResults.reduce((sum, row) => sum + Number(row.shippedQty ?? 0), 0),
      complete: orderResults.length ? orderResults.every(row => row.shipped) : null},
    dataComplete: run.kind === "impact"
      ? orderResults.every(row => row.actualShipAt !== null && row.shipped)
      : actual !== null,
  };
  db.prepare(`UPDATE analysis_decisions SET measurement=?, measured_at=?, measured_by=?, status='measured'
    WHERE run_id=?`).run(json(measurement), measurement.measuredAt, user.id, id);
  db.prepare("UPDATE analysis_runs SET status='measured' WHERE id=?").run(id);
  audit(db, {user, action: "analysis.measure", entity: "analysis_run", entityId: id,
    detail: {expectedCost, actualCost: actual, actualCostRef: actualCostRef ?? null,
      orders: orderResults.length, dataComplete: measurement.dataComplete}, requestId});
  return analysisView(db, id);
}

/** Candidates shown inside the exception tower: active holds and stopped lines. */
export function addEquipmentQuote(db, {equipmentId, option, cost, source, validUntil, reliable, note, user, requestId}) {
  const equipment = one(db, "SELECT id FROM equipment WHERE id=?", equipmentId);
  if (!equipment) throw notFound("المعدة غير موجودة.");
  if (!["overhaul", "replace"].includes(option)) throw bad("نوع العرض يجب أن يكون overhaul أو replace.");
  const amount = Number(cost);
  if (!Number.isFinite(amount) || amount <= 0) throw bad("قيمة عرض السعر غير صالحة.");
  const vendor = text(source, "مصدر العرض", {max: 200});
  if (validUntil && !isDay(validUntil)) throw bad("تاريخ صلاحية العرض غير صالح.");
  insert(db, "equipment_quotes", {id: randomUUID(), equipment_id: equipmentId, option, cost: amount,
    source: vendor, valid_until: validUntil ?? null, reliable: reliable === false ? 0 : 1,
    note: note ?? null, created_at: nowIso(), created_by: user.id});
  audit(db, {user, action: "analysis.equipment.quote", entity: "equipment", entityId: equipmentId,
    detail: {option, cost: amount, source: vendor, validUntil: validUntil ?? null,
      reliable: reliable !== false}, requestId});
  return many(db, "SELECT * FROM equipment_quotes WHERE equipment_id=? ORDER BY created_at DESC", equipmentId);
}

export function impactCandidates(db, {lineId, user} = {}) {
  const line = one(db, "SELECT * FROM lines WHERE id=?", lineId);
  if (!line) throw notFound("خط الإنتاج غير موجود.");
  assertLineScope(db, user, line.id, {siteId: line.site_id});
  const holds = many(db, `SELECT h.id, h.batch_id, h.qty, h.reason_code, h.held_at, b.code AS batch_code,
      i.name AS item_name, wo.due_date FROM batch_holds h JOIN batches b ON b.id=h.batch_id
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    WHERE b.line_id=? AND h.status='held' ORDER BY h.held_at DESC`, line.id)
    .map(row => ({type: "batch_hold", subjectId: row.id, batchId: row.batch_id, code: row.batch_code,
      item: row.item_name, qty: row.qty, reason: row.reason_code, at: row.held_at, dueDate: row.due_date,
      label: `حجز الدفعة ${row.batch_code} · ${row.item_name}`}));
  const stops = many(db, `SELECT mo.id, mo.code, mo.reason, mo.opened_at, e.code AS equipment_code
    FROM maintenance_orders mo JOIN equipment e ON e.id=mo.equipment_id JOIN machines m ON m.id=e.machine_id
    WHERE m.line_id=? AND mo.status='open' AND mo.kind='corrective'`, line.id)
    .map(row => ({type: "line_stop", subjectId: row.equipment_code, code: row.equipment_code,
      reason: row.reason, at: row.opened_at, maintenanceOrderId: row.id,
      label: `توقف الخط بسبب ${row.equipment_code}`}));
  return {lineId: line.id, lineCode: line.code, candidates: [...holds, ...stops]};
}
