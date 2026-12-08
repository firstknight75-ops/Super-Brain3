import {randomUUID} from "node:crypto";
import {insert, many, one, update} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {bad, conflict, notFound, text} from "../lib/errors.mjs";
import {assertLineScope, audit} from "../lib/auth.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

function metricsFor(db, batchId) {
  const batch = one(db, `SELECT b.*, i.id AS item_id, i.code AS item_code, i.name AS item_name,
      rv.version AS recipe_version, l.code AS line_code
    FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    JOIN recipe_versions rv ON rv.id=b.recipe_version_id JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const totals = one(db, `SELECT
      COALESCE(SUM(CASE WHEN kind='good' THEN qty END),0) AS good,
      COALESCE(SUM(CASE WHEN kind='reserved' THEN qty END),0) AS reserved,
      COALESCE(SUM(CASE WHEN kind='waste' THEN qty END),0) AS waste,
      COALESCE(SUM(CASE WHEN kind='rework' THEN qty END),0) AS rework
    FROM batch_outputs WHERE batch_id=?`, batch.id);
  const energy = one(db, "SELECT COALESCE(SUM(kwh),0) AS kwh FROM energy_readings WHERE batch_id=?", batch.id);
  const cost = one(db, `SELECT cost_per_carton, total_cost FROM batch_costs WHERE batch_id=?
    ORDER BY version DESC LIMIT 1`, batch.id);
  const good = Number(totals.good);
  const planned = Number(batch.planned_qty);
  const cycleMinutes = batch.started_at && batch.ended_at
    ? Math.round((Date.parse(batch.ended_at) - Date.parse(batch.started_at)) / 60_000) : null;
  return {
    batchId: batch.id, code: batch.code, itemId: batch.item_id, item: batch.item_name,
    itemCode: batch.item_code, line: batch.line_code, status: batch.status,
    recipeVersion: batch.recipe_version, plannedQty: planned,
    good, reserved: Number(totals.reserved), waste: Number(totals.waste), rework: Number(totals.rework),
    yieldPct: planned > 0 ? round(good / planned * 100) : null,
    wastePct: planned > 0 ? round(Number(totals.waste) / planned * 100) : null,
    energyPer1000: good > 0 ? round(Number(energy.kwh) / good * 1000) : null,
    costPerCarton: cost?.cost_per_carton ?? null, totalCost: cost?.total_cost ?? null,
    cycleMinutes, endedAt: batch.ended_at, startedAt: batch.started_at,
    plannedQtyNumber: planned,
  };
}

export function designateGolden(db, {batchId, reason, user, requestId}) {
  const metrics = metricsFor(db, batchId);
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, wo.item_id FROM batches b
    JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  if (!["reviewed", "closed"].includes(batch.status)) throw conflict("الدفعة الذهبية تُختار من دفعة مراجعة أو مقفلة.");
  if (!metrics.yieldPct || metrics.yieldPct <= 0) throw conflict("الدفعة بلا إنتاج مطابق كافٍ.");
  const holds = one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", batchId);
  if (Number(holds.qty) > 0) throw conflict("لا تُعتمد دفعة ذهبية وعليها حجز قائم.");
  const why = text(reason, "سبب اختيار الدفعة الذهبية", {min: 12, max: 400});
  const existing = one(db, "SELECT * FROM golden_batches WHERE item_id=? AND batch_id=?", batch.item_id, batchId);
  const id = existing?.id ?? randomUUID();
  db.prepare("UPDATE golden_batches SET active=0 WHERE item_id=? AND active=1").run(batch.item_id);
  if (existing) {
    update(db, "golden_batches", id, {yield_pct: metrics.yieldPct, waste_pct: metrics.wastePct, reason: why,
      approved_by: user.id, approved_at: nowIso(), active: 1});
  } else {
    insert(db, "golden_batches", {id, item_id: batch.item_id, batch_id: batchId, yield_pct: metrics.yieldPct,
      waste_pct: metrics.wastePct, reason: why, approved_by: user.id, approved_at: nowIso(), active: 1});
  }
  audit(db, {user, action: "golden.designate", entity: "batch", entityId: batchId,
    detail: {item: metrics.itemCode, yieldPct: metrics.yieldPct, wastePct: metrics.wastePct, reason: why}, requestId});
  return goldenView(db, {itemId: batch.item_id});
}

export function goldenView(db, {itemId} = {}) {
  const items = itemId
    ? many(db, "SELECT id, code, name FROM items WHERE id=?", itemId)
    : many(db, "SELECT id, code, name FROM items WHERE category='product' ORDER BY code");
  return items.map(item => {
    const golden = one(db, `SELECT g.*, b.code AS batch_code, b.ended_at, b.recipe_version_id,
        rv.version AS recipe_version FROM golden_batches g JOIN batches b ON b.id=g.batch_id
        JOIN recipe_versions rv ON rv.id=b.recipe_version_id
        WHERE g.item_id=? AND g.active=1 ORDER BY g.approved_at DESC LIMIT 1`, item.id);
    if (!golden) return {itemId: item.id, item: item.name, itemCode: item.code, golden: null,
      status: "no_golden", note: "لا توجد دفعة ذهبية معتمدة لهذا الصنف."};
    const base = metricsFor(db, golden.batch_id);
    const comparable = many(db, `SELECT b.id FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
      WHERE wo.item_id=? AND b.status IN ('reviewed','closed') AND b.id<>?
      ORDER BY b.ended_at DESC LIMIT 20`, item.id, golden.batch_id)
      .map(row => metricsFor(db, row.id)).filter(row => row.yieldPct !== null);
    const sameRecipe = comparable.filter(row => row.recipeVersion === base.recipeVersion);
    const deviations = sameRecipe.map(row => ({batchId: row.batchId, code: row.code,
      recipeVersion: row.recipeVersion, yieldPct: row.yieldPct, deltaPctPoints: round(row.yieldPct - base.yieldPct),
      wastePct: row.wastePct, energyPer1000: row.energyPer1000, costPerCarton: row.costPerCarton,
      comparable: Math.abs(row.plannedQty - base.plannedQty) / Math.max(1, base.plannedQty) <= 0.2}));
    return {itemId: item.id, item: item.name, itemCode: item.code, status: "configured",
      golden: {...base, reason: golden.reason, approvedAt: golden.approved_at, approvedBy: golden.approved_by,
        recipeVersion: golden.recipe_version},
      comparableBatches: deviations,
      note: "المقارنة مشروطة بنفس نسخة الوصفة وبكمية مخططة ضمن ±20%."};
  });
}

/** Yield forecast anchored to the golden batch, widened by comparable runs. */
export function predictYield(db, {itemId, plannedQty, recipeVersionId}) {
  const view = goldenView(db, {itemId})[0];
  if (!view || !view.golden) return {itemId, status: "no_golden", expectedYieldPct: null,
    note: "لا توجد دفعة ذهبية معتمدة؛ لا يُصدر توقع."};
  const base = view.golden;
  let comparable = view.comparableBatches.filter(row => row.comparable);
  if (recipeVersionId) {
    const version = one(db, "SELECT version FROM recipe_versions WHERE id=?", recipeVersionId);
    if (version) comparable = comparable.filter(row => row.recipeVersion === version.version);
  }
  const yields = comparable.map(row => row.yieldPct).filter(value => Number.isFinite(value));
  const average = yields.length ? yields.reduce((sum, value) => sum + value, 0) / yields.length : base.yieldPct;
  // Blend the golden anchor with recent comparable runs; the anchor keeps at least half the weight.
  const expected = yields.length ? base.yieldPct * 0.6 + average * 0.4 : base.yieldPct;
  const spread = yields.length ? Math.max(...yields) - Math.min(...yields) : 4;
  const quantityNote = plannedQty && base.plannedQty
    ? Math.abs(Number(plannedQty) - base.plannedQty) / Math.max(1, base.plannedQty) > 0.2
      ? "الكمية المخططة تختلف أكثر من 20% عن الدفعة الذهبية؛ التوقع أضعف ثقة." : "الكمية المخططة ضمن نطاق المقارنة."
    : null;
  return {
    itemId, status: "estimated", expectedYieldPct: round(expected),
    range: {low: round(Math.max(0, expected - spread / 2)), high: round(Math.min(100, expected + spread / 2))},
    basis: {goldenBatch: base.code, goldenYieldPct: base.yieldPct, comparableRuns: comparable.length,
      comparableAverageYieldPct: yields.length ? round(average) : null, recipeVersion: base.recipeVersion},
    confidence: comparable.length >= 3 ? "medium" : "low",
    caveats: [quantityNote, "تقدير إحصائي من دفعات سابقة، وليس وعدًا بإنتاج الدفعة الحالية."].filter(Boolean),
  };
}
