import {randomUUID} from "node:crypto";
import {insert, many, one, parse, json} from "../db.mjs";
import {nowIso, minutesBetween, dayOf} from "./time.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

/** Standard quantity and price per component for a recipe version. */
export function standardComponents(db, versionId, day) {
  const version = one(db, "SELECT * FROM recipe_versions WHERE id=?", versionId);
  if (!version) throw new Error("نسخة وصفة غير موجودة.");
  const rows = many(db, `SELECT rl.*, i.code, i.name, i.category, i.standard_cost AS item_cost, i.uom AS item_uom
    FROM recipe_lines rl JOIN items i ON i.id=rl.component_item_id WHERE rl.version_id=?`, versionId);
  const components = rows.map(row => {
    const standard = one(db, `SELECT * FROM cost_standards WHERE item_id=? AND effective_from<=?
      ORDER BY effective_from DESC, version DESC LIMIT 1`, row.component_item_id, day);
    return {
      itemId: row.component_item_id, code: row.code, name: row.name, category: row.category,
      qtyPerUnit: Number(row.qty) / Number(version.yield_qty),
      wastePct: Number(row.waste_pct),
      uom: row.uom,
      standardPrice: standard ? Number(standard.unit_cost) : row.item_cost === null ? null : Number(row.item_cost),
      priceSource: standard ? `cost_standards v${standard.version}` : row.item_cost === null ? null : "items.standard_cost",
    };
  });
  const allowancePct = components.length
    ? components.reduce((sum, item) => sum + item.wastePct, 0) / components.length
    : 0;
  return {version, components, allowancePct};
}

export function computeCostModel(input) {
  const {
    matchedUnits, unitsPerCarton, components, actualByItem, wasteUnits, downtimeMinutes,
    elapsedMinutes, line, energy, carriedCost = 0, statusFlags = [],
  } = input;
  const materialLines = components.map(component => {
    const actual = actualByItem.get(component.itemId) ?? {qty: 0, value: 0, unitCost: null, sources: new Set()};
    const stdQty = component.qtyPerUnit * (1 + component.wastePct / 100) * matchedUnits;
    const standardPrice = component.standardPrice;
    const actualPrice = actual.qty > 0 ? actual.value / actual.qty : standardPrice;
    const priceVariance = standardPrice === null ? 0 : (actualPrice - standardPrice) * actual.qty;
    const usageVariance = standardPrice === null ? 0 : (actual.qty - stdQty) * standardPrice;
    return {
      itemId: component.itemId, code: component.code, name: component.name,
      uom: component.uom, actualQty: round(actual.qty, 4), standardQty: round(stdQty, 4),
      actualPrice: actualPrice === null ? null : round(actualPrice, 4),
      standardPrice: standardPrice === null ? null : round(standardPrice, 4),
      priceSource: component.priceSource,
      actualCost: round(actual.value), standardCost: standardPrice === null ? null : round(stdQty * standardPrice),
      priceVariance: round(priceVariance), usageVariance: round(usageVariance),
      costSources: [...actual.sources],
    };
  });

  const materialActual = materialLines.reduce((sum, line) => sum + line.actualCost, 0);
  const materialStandard = materialLines.reduce((sum, line) => sum + (line.standardCost ?? 0), 0);
  const priceVariance = materialLines.reduce((sum, line) => sum + line.priceVariance, 0);
  const usageVariance = materialLines.reduce((sum, line) => sum + line.usageVariance, 0);

  const paidHours = Math.max(0, (elapsedMinutes ?? 0) / 60);
  const idleHours = Math.max(0, (downtimeMinutes ?? 0) / 60);
  const standardHours = line.ideal_units_per_hour > 0 ? matchedUnits / line.ideal_units_per_hour : 0;

  const laborActual = paidHours * line.labor_rate_per_hour;
  const laborStandard = standardHours * line.labor_rate_per_hour;
  const energyActual = energy.kwh * line.energy_rate_per_kwh;
  const energyStandard = (matchedUnits / 1000) * line.energy_kwh_per_1000_units * line.energy_rate_per_kwh;
  const overheadActual = paidHours * line.overhead_rate_per_hour;
  const overheadStandard = standardHours * line.overhead_rate_per_hour;

  const totalActual = materialActual + laborActual + energyActual + overheadActual;
  const standardTotal = materialStandard + laborStandard + energyStandard + overheadStandard;
  const varianceTotal = totalActual - standardTotal;

  const wasteExcessUnits = Math.max(0, (wasteUnits ?? 0) - matchedUnits * (input.allowancePct ?? 0) / 100);
  const standardMaterialPerUnit = matchedUnits > 0 ? materialStandard / matchedUnits : 0;

  const cartons = unitsPerCarton > 0 ? matchedUnits / unitsPerCarton : 0;
  const costPerCarton = cartons > 0 ? totalActual / cartons : null;

  const missingPrice = materialLines.some(line => line.actualPrice === null);
  const missingEnergy = (energy?.kwh ?? 0) <= 0 && line.energy_kwh_per_1000_units > 0;
  const flags = new Set(statusFlags);
  if (missingPrice) flags.add("MISSING_STANDARD_PRICE");
  if (missingEnergy) flags.add("MISSING_ENERGY_READING");
  if (energy?.source === "allocated") flags.add("ALLOCATED_ENERGY");
  if (matchedUnits <= 0) flags.add("MISSING_MATCHED_OUTPUT");

  const varianceLines = [
    {kind: "price", amount: priceVariance, detail: {label: "فرق سعر المواد", basis: "سعر الشراء الفعلي مقابل السعر المعياري × الكمية المستهلكة"}},
    {kind: "usage", amount: usageVariance, detail: {
      label: "فرق الاستهلاك أو العائد", basis: "الكمية المستهلكة مقابل الكمية المعيارية للوحدات المطابقة",
      wasteExcessUnits: round(wasteExcessUnits, 3), wasteExcessValue: round(wasteExcessUnits * standardMaterialPerUnit),
      note: "الهدر الزائد جزء من هذا الفرق وليس بندًا إضافيًا، لمنع تحميل الكلفة مرتين.",
    }},
    {kind: "labor", amount: laborActual - laborStandard, detail: {
      label: "فرق العمالة", basis: "ساعات الدوام الفعلية مقابل الساعات المعيارية × أجر الساعة",
      idleHours: round(idleHours, 3), idleCost: round(idleHours * line.labor_rate_per_hour),
    }},
    {kind: "energy", amount: energyActual - energyStandard, detail: {
      label: "فرق الطاقة", basis: "الكهرباء المقاسة أو الموزعة × التعرفة مقابل المعيار",
      measured: energy?.source === "meter", allocationBasis: energy?.allocationBasis ?? null,
    }},
    {kind: "overhead", amount: overheadActual - overheadStandard, detail: {
      label: "فرق تحميل التشغيل", basis: "ساعات الزمن المنقضي × معدل التحميل مقابل المعيار",
    }},
  ];

  return {
    materialCost: round(materialActual), laborCost: round(laborActual), energyCost: round(energyActual),
    overheadCost: round(overheadActual), totalCost: round(totalActual), carriedCost: round(carriedCost),
    standardTotal: round(standardTotal), varianceTotal: round(varianceTotal),
    matchedUnits: round(matchedUnits, 3), cartons: round(cartons, 3),
    costPerCarton: costPerCarton === null ? null : round(costPerCarton),
    variance: round(priceVariance + usageVariance + (laborActual - laborStandard) +
      (energyActual - energyStandard) + (overheadActual - overheadStandard)),
    flags: [...flags],
    status: null,
    detail: {
      materialLines, varianceLines,
      waste: {units: round(wasteUnits ?? 0, 3), allowedUnits: round(matchedUnits * (input.allowancePct ?? 0) / 100, 3),
        excessUnits: round(wasteExcessUnits, 3), excessValue: round(wasteExcessUnits * standardMaterialPerUnit)},
      hours: {elapsed: round(paidHours, 3), idle: round(idleHours, 3), standard: round(standardHours, 3)},
      rates: {laborPerHour: line.labor_rate_per_hour, overheadPerHour: line.overhead_rate_per_hour,
        energyPerKwh: line.energy_rate_per_kwh, standardUnitsPerHour: line.ideal_units_per_hour},
      energy: {kwh: round(energy?.kwh ?? 0, 3), source: energy?.source ?? "missing",
        allocationBasis: energy?.allocationBasis ?? null, standardKwh: round((matchedUnits / 1000) * line.energy_kwh_per_1000_units, 3)},
      standardMaterialPerUnit: round(standardMaterialPerUnit, 4),
      currency: "IQD",
    },
  };
}

function resolveStatus(batch, model) {
  if (model.flags.includes("MISSING_MATCHED_OUTPUT")) {
    return {status: "pending_approval", reason: "لا توجد كمية مطابقة قابلة للقسمة على عدد الكرتونات (كل الإنتاج محجوز أو معاد تشغيله)."};
  }
  if (model.flags.includes("MISSING_STANDARD_PRICE")) {
    return {status: "pending_approval", reason: "ينقص سعر معياري لمادة مستهلكة؛ لا يمكن بناء فرق السعر."};
  }
  if (batch.status !== "closed") {
    return {status: "estimated", reason: "الدفعة لم تُقفل تشغيليًا بعد؛ التكلفة تقديرية وتُعاد عند الإقفال."};
  }
  if (model.flags.includes("MISSING_ENERGY_READING")) {
    return {status: "estimated", reason: "لا يوجد قياس طاقة للدفعة أو الخط؛ بند الطاقة غير موثق."};
  }
  if (model.flags.includes("ALLOCATED_ENERGY")) {
    return {status: "estimated", reason: "الطاقة موزعة بقاعدة تحميل لا بقياس مباشر؛ التكلفة تقديرية."};
  }
  return {status: "documented", reason: null};
}

export function computeBatchCost(db, batchId, {persist = true, computedBy = null, reason = null, requestId = null} = {}) {
  const batch = one(db, "SELECT * FROM batches WHERE id=?", batchId);
  if (!batch) throw new Error("الدفعة غير موجودة.");
  const line = one(db, "SELECT * FROM lines WHERE id=?", batch.line_id);
  const {components, allowancePct} = standardComponents(db, batch.recipe_version_id, dayOf(batch.started_at ?? batch.created_at));

  const consumed = many(db, `SELECT bm.item_id, bm.unit_cost, bm.occurred_at, bm.lot_id, SUM(bm.qty) AS qty
    FROM batch_materials bm WHERE bm.batch_id=? AND bm.kind='consume' GROUP BY bm.item_id, bm.unit_cost, bm.lot_id`, batchId);
  const actualByItem = new Map();
  for (const row of consumed) {
    const item = one(db, "SELECT * FROM items WHERE id=?", row.item_id);
    const standardPrice = components.find(component => component.itemId === row.item_id)?.standardPrice ?? item.standard_cost;
    const unitCost = row.unit_cost === null ? standardPrice : Number(row.unit_cost);
    const entry = actualByItem.get(row.item_id) ?? {qty: 0, value: 0, unitCost, sources: new Set(), missingCost: false};
    entry.qty += Number(row.qty);
    entry.value += Number(row.qty) * Number(unitCost ?? 0);
    if (row.lot_id) entry.sources.add(`lot:${one(db, "SELECT lot_code FROM lots WHERE id=?", row.lot_id)?.lot_code ?? row.lot_id}`);
    if (row.unit_cost === null) entry.missingCost = true;
    actualByItem.set(row.item_id, entry);
  }

  const outputSums = one(db, `SELECT
      COALESCE(SUM(CASE WHEN kind='good' THEN qty ELSE 0 END),0) AS good,
      COALESCE(SUM(CASE WHEN kind='reserved' THEN qty ELSE 0 END),0) AS reserved,
      COALESCE(SUM(CASE WHEN kind='rework' THEN qty ELSE 0 END),0) AS rework,
      COALESCE(SUM(CASE WHEN kind='waste' THEN qty ELSE 0 END),0) AS waste,
      COALESCE(SUM(CASE WHEN kind='breakage' THEN qty ELSE 0 END),0) AS breakage
    FROM batch_outputs WHERE batch_id=?`, batchId);
  const held = Number(one(db, `SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds
    WHERE batch_id=? AND status='held'`, batchId)?.qty ?? 0);
  const good = Number(outputSums.good ?? 0);
  const matchedUnits = Math.max(0, good - Math.min(good, held));

  const downtime = Number(one(db, `SELECT COALESCE(SUM(minutes),0) AS minutes FROM batch_downtime WHERE batch_id=?`, batchId)?.minutes ?? 0);
  const end = batch.ended_at ?? nowIso();
  const elapsedMinutes = batch.started_at ? minutesBetween(batch.started_at, end) : 0;

  const readings = many(db, "SELECT * FROM energy_readings WHERE batch_id=?", batchId);
  const direct = readings.filter(row => row.source === "meter");
  const allocated = readings.filter(row => row.source === "allocated");
  const chosen = direct.length ? direct : allocated;
  const energy = {
    kwh: chosen.reduce((sum, row) => sum + Number(row.kwh), 0),
    source: direct.length ? "meter" : allocated.length ? "allocated" : "missing",
    allocationBasis: allocated.length && !direct.length ? allocated[0].allocation_basis : null,
  };

  const carried = Number(one(db, `SELECT COALESCE(SUM(cost_carried),0) AS cost FROM reprocessing_links
    WHERE to_batch_id=?`, batchId)?.cost ?? 0);

  const statusFlags = [...actualByItem.values()].some(entry => entry.missingCost) ? ["ESTIMATED_MATERIAL_COST"] : [];
  const model = computeCostModel({
    matchedUnits, unitsPerCarton: Number(batch.units_per_carton), components, actualByItem,
    wasteUnits: Number(outputSums.waste ?? 0) + Number(outputSums.breakage ?? 0),
    downtimeMinutes: downtime, elapsedMinutes, line, energy, carriedCost: carried,
    allowancePct, statusFlags,
  });
  const resolved = resolveStatus(batch, model);
  model.status = resolved.status;
  model.reason = resolved.reason;
  model.detail.outputs = {
    good: round(good, 3), reserved: round(Number(outputSums.reserved ?? 0), 3),
    rework: round(Number(outputSums.rework ?? 0), 3),
    waste: round(Number(outputSums.waste ?? 0), 3), breakage: round(Number(outputSums.breakage ?? 0), 3),
    held: round(held, 3), matched: round(matchedUnits, 3), unitsPerCarton: Number(batch.units_per_carton),
  };
  model.detail.batch = {id: batch.id, code: batch.code, status: batch.status, line: line.code, lineName: line.name};
  model.detail.flags = model.flags;
  model.detail.statusReason = resolved.reason;

  if (!persist) return model;

  const version = Number(one(db, "SELECT COALESCE(MAX(version),0) AS v FROM batch_costs WHERE batch_id=?", batchId)?.v ?? 0) + 1;
  const id = randomUUID();
  insert(db, "batch_costs", {
    id, batch_id: batchId, version, status: model.status, reason: model.reason,
    material_cost: model.materialCost, labor_cost: model.laborCost, energy_cost: model.energyCost,
    overhead_cost: model.overheadCost, total_cost: model.totalCost, carried_cost: model.carriedCost,
    standard_total: model.standardTotal, variance_total: model.varianceTotal,
    matched_units: model.matchedUnits, cartons: model.cartons, cost_per_carton: model.costPerCarton,
    detail: json({...model.detail, reason, requestId}),
    computed_at: nowIso(), computed_by: computedBy,
  });
  for (const line of model.detail.varianceLines) {
    insert(db, "cost_variances", {
      id: randomUUID(), batch_cost_id: id, kind: line.kind, amount: round(line.amount),
      detail: json(line.detail),
    });
  }
  return {...model, id, version, computedAt: nowIso()};
}

export function latestCost(db, batchId) {
  const row = one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batchId);
  if (!row) return null;
  return {
    ...row, detail: parse(row.detail, {}),
    variances: many(db, "SELECT * FROM cost_variances WHERE batch_cost_id=?", row.id)
      .map(item => ({...item, detail: parse(item.detail, {})})),
  };
}

export function verifyCost(db, batchId, {user, note}) {
  const row = one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batchId);
  if (!row) throw new Error("لا توجد تكلفة محسوبة.");
  if (row.status === "pending_approval") throw new Error(row.reason ?? "التكلفة غير مكتملة.");
  db.prepare("UPDATE batch_costs SET status='documented', verified_at=?, verified_by=?, reason=? WHERE id=?")
    .run(nowIso(), user.id, note ?? null, row.id);
  return one(db, "SELECT * FROM batch_costs WHERE id=?", row.id);
}
