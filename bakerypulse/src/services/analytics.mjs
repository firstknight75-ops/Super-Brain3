import {many, one, count, parse} from "../db.mjs";
import {today, addDays, dayOf} from "../lib/time.mjs";

const num = value => Number(value ?? 0);
const ratio = (top, bottom) => bottom > 0 ? Number((top / bottom).toFixed(4)) : null;

function scoped(db, {lineId, shiftId, itemId, from, to, user} = {}) {
  const clauses = [];
  const params = [];
  if (lineId) { clauses.push("b.line_id=?"); params.push(lineId); }
  if (shiftId) { clauses.push("b.shift_id=?"); params.push(shiftId); }
  if (itemId) { clauses.push("wo.item_id=?"); params.push(itemId); }
  if (from) { clauses.push("substr(b.created_at,1,10)>=?"); params.push(from); }
  if (to) { clauses.push("substr(b.created_at,1,10)<=?"); params.push(to); }
  if (user && !["executive", "admin"].includes(user.role)) {
    const scope = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
    if (scope.length) {
      clauses.push(`b.line_id IN (${scope.map(() => "?").join(",")})`);
      params.push(...scope);
    }
  }
  return {where: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params};
}

export function kpis(db, options = {}) {
  const {where, params} = scoped(db, options);
  const from = options.from ?? addDays(today(), -30);
  const to = options.to ?? today();
  const batches = many(db, `SELECT b.*, l.ideal_units_per_hour, l.code AS line_code, wo.item_id,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='good') AS good,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='reserved') AS reserved,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='rework') AS rework,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind IN ('waste','breakage')) AS waste,
      (SELECT COALESCE(SUM(minutes),0) FROM batch_downtime d WHERE d.batch_id=b.id) AS downtime,
      (SELECT COUNT(*) FROM quality_checks q WHERE q.batch_id=b.id AND q.result='fail') AS failed_checks,
      (SELECT COUNT(*) FROM quality_checks q WHERE q.batch_id=b.id) AS checks,
      (SELECT COALESCE(SUM(qty),0) FROM batch_holds h WHERE h.batch_id=b.id AND h.status='held') AS held,
      (SELECT customer_id FROM work_orders WHERE id=b.work_order_id) AS customer_id,
      (SELECT due_date FROM work_orders WHERE id=b.work_order_id) AS due_date
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id
    ${where}`, ...params);

  const good = batches.reduce((sum, row) => sum + num(row.good), 0);
  const reserved = batches.reduce((sum, row) => sum + num(row.reserved), 0);
  const rework = batches.reduce((sum, row) => sum + num(row.rework), 0);
  const waste = batches.reduce((sum, row) => sum + num(row.waste), 0);
  const downtime = batches.reduce((sum, row) => sum + num(row.downtime), 0);
  const held = batches.reduce((sum, row) => sum + num(row.held), 0);

  let elapsed = 0;
  let ideal = 0;
  let matWeighted = 0;
  let cartonWeighted = 0;
  let cartons = 0;
  let variance = 0;
  let standardTotal = 0;
  let totalCost = 0;
  let materialCost = 0;
  let missingCosts = 0;
  for (const batch of batches) {
    if (!batch.started_at) continue;
    const end = batch.ended_at ?? batch.reviewed_at ?? batch.closed_at;
    if (!end) continue;
    const minutes = Math.max(0, (Date.parse(end) - Date.parse(batch.started_at)) / 60_000 - num(batch.downtime));
    elapsed += minutes / 60;
    ideal += (minutes / 60) * num(batch.ideal_units_per_hour);
    const cost = one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batch.id);
    const usable = cost && cost.status !== "pending_approval" && num(cost.cartons) > 0;
    if (usable) {
      matWeighted += num(cost.cost_per_carton) * num(cost.cartons);
      cartonWeighted += num(cost.cartons);
      cartons += num(cost.cartons);
      variance += num(cost.variance_total);
      standardTotal += num(cost.standard_total);
      totalCost += num(cost.total_cost);
      materialCost += num(cost.material_cost);
    } else missingCosts += 1;
  }
  const produced = good + waste + rework;
  const failedBatches = batches.filter(row => num(row.failed_checks) > 0).length;
  const batchesWithChecks = batches.filter(row => num(row.checks) > 0).length;
  const closedOnTime = batches.filter(row => row.closed_at && row.due_date && dayOf(row.closed_at) <= row.due_date).length;
  const closed = batches.filter(row => row.closed_at).length;

  const availability = elapsed + downtime / 60 > 0 ? elapsed / (elapsed + downtime / 60) : null;
  const performance = ideal > 0 ? (good + rework + waste) / ideal : null;
  const quality = produced > 0 ? good / produced : null;
  const oee = availability !== null && performance !== null && quality !== null
    ? availability * performance * quality : null;

  return [
    {
      key: "oee", label: "الفعالية الكلية OEE", unit: "ratio", value: oee,
      numerator: {availability, performance, quality}, denominator: "الزمن المتاح × المعدل المثالي × الإنتاج المطابق",
      definition: "الإتاحة × الأداء × الجودة؛ كل جزء محسوب من بسطه ومقامه قبل الضرب.",
      source: "أحداث الدفعات والتوقفات والفحوص", updatedAt: new Date().toISOString(),
      completeness: Number(((batches.length - missingCosts) / Math.max(1, batches.length) * 100).toFixed(1)),
    },
    {key: "availability", label: "إتاحة الخط", unit: "ratio", value: availability,
      numerator: elapsed, denominator: elapsed + downtime / 60, definition: "زمن التشغيل ÷ (زمن التشغيل + التوقفات).",
      source: "batch_downtime", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "performance", label: "أداء الخط", unit: "ratio", value: performance,
      numerator: good + rework + waste, denominator: ideal, definition: "الإنتاج الكلي ÷ (زمن التشغيل × المعدل المثالي).",
      source: "recipes.ideal_units_per_hour", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "quality", label: "جودة الإنتاج من أول مرة", unit: "ratio", value: quality,
      numerator: good, denominator: produced, definition: "المطابق ÷ (المطابق + الهدر + إعادة التشغيل).",
      source: "batch_outputs", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "waste_pct", label: "نسبة الهدر", unit: "ratio", value: ratio(waste, good + waste),
      numerator: waste, denominator: good + waste, definition: "الهدر والكسر ÷ (المطابق + الهدر).",
      source: "batch_outputs.kind=waste|breakage", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "fpy", label: "دفعات بلا فحص فاشل", unit: "ratio",
      value: ratio(batchesWithChecks - failedBatches, batchesWithChecks),
      numerator: batchesWithChecks - failedBatches, denominator: batchesWithChecks,
      definition: "الدفعات التي لم تسجل فحصًا فاشلًا ÷ الدفعات المفحوصة.",
      source: "quality_checks", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "on_time_close", label: "الإقفال في الموعد", unit: "ratio", value: ratio(closedOnTime, closed),
      numerator: closedOnTime, denominator: closed, definition: "الدفعات المقفلة قبل موعد أمر التصنيع ÷ الدفعات المقفلة.",
      source: "batches.closed_at مقابل work_orders.due_date", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "good_units", label: "الإنتاج المطابق", unit: "piece", value: good,
      numerator: good, denominator: null, definition: "مجموع الإنتاج المطابق في الفترة (لا يشمل المحجوز).",
      source: "batch_outputs.kind=good", updatedAt: new Date().toISOString(), completeness: 100},
    {key: "held_units", label: "وحدات محجوزة", unit: "piece", value: held,
      numerator: held, denominator: null, definition: "مجموع الكميات المحجوزة النشطة.", source: "batch_holds",
      updatedAt: new Date().toISOString(), completeness: 100},
    {key: "cost_per_carton", label: "تكلفة الكرتونة المطابقة", unit: "IQD/carton",
      value: cartonWeighted > 0 ? Number((matWeighted / cartonWeighted).toFixed(0)) : null,
      numerator: matWeighted, denominator: cartonWeighted,
      definition: "مجموع تكلفة الدفعات ÷ مجموع الكرتونات المطابقة (مرجّح).",
      source: "batch_costs", updatedAt: new Date().toISOString(),
      completeness: batches.length ? Number(((batches.length - missingCosts) / batches.length * 100).toFixed(1)) : 0},
    {key: "cost_variance", label: "فرق التكلفة عن المعيار", unit: "IQD", value: Number(variance.toFixed(0)),
      numerator: variance, denominator: standardTotal, definition: "التكلفة الفعلية − التكلفة المعيارية للوحدات المطابقة.",
      source: "batch_costs.variance_total", updatedAt: new Date().toISOString(),
      completeness: batches.length ? Number(((batches.length - missingCosts) / batches.length * 100).toFixed(1)) : 0},
    {key: "downtime_minutes", label: "دقائق التوقف", unit: "minute", value: downtime,
      numerator: downtime, denominator: null, definition: "مجموع دقائق التوقف المسجلة.", source: "batch_downtime",
      updatedAt: new Date().toISOString(), completeness: 100},
    {key: "material_cost_share", label: "نسبة كلفة المواد", unit: "ratio", value: ratio(materialCost, totalCost),
      numerator: materialCost, denominator: totalCost, definition: "كلفة المواد ÷ إجمالي التكلفة التشغيلية.",
      source: "batch_costs", updatedAt: new Date().toISOString(), completeness: 100},
  ].map(kpi => ({...kpi, period: {from, to}, filters: {lineId: options.lineId ?? null, shiftId: options.shiftId ?? null, itemId: options.itemId ?? null}}));
}

export function byLine(db, options = {}) {
  const lines = many(db, "SELECT * FROM lines ORDER BY code");
  return lines.map(line => {
    const values = kpis(db, {...options, lineId: line.id});
    const pick = key => values.find(kpi => kpi.key === key)?.value ?? null;
    return {lineId: line.id, code: line.code, name: line.name, oee: pick("oee"),
      costPerCarton: pick("cost_per_carton"), wastePct: pick("waste_pct"), held: pick("held_units")};
  });
}

export function pulse(db, user) {
  const todayValue = today();
  const todays = kpis(db, {from: todayValue, to: todayValue, user});
  const pick = key => todays.find(kpi => kpi.key === key)?.value ?? null;
  const openCases = many(db, "SELECT * FROM sb_cases WHERE stage NOT IN ('closed','rejected')");
  const awaitingApproval = openCases.filter(row => row.stage === "proposed").length;
  const todayBatches = many(db, `SELECT b.code, b.status, b.id FROM batches b WHERE substr(b.created_at,1,10)=?`, todayValue);
  const costRows = many(db, `SELECT bc.batch_id, bc.total_cost, bc.variance_total, bc.cost_per_carton, bc.status, b.code
    FROM batch_costs bc JOIN batches b ON b.id=bc.batch_id
    WHERE bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=b.id)
      AND bc.status<>'pending_approval' AND bc.cartons>0
      AND substr(bc.computed_at,1,10)=? ORDER BY bc.variance_total ASC`, todayValue);
  const worst = costRows.slice().sort((a, b) => a.variance_total - b.variance_total)[0] ?? null;
  const alerts = [];
  for (const hold of many(db, `SELECT h.*, b.code FROM batch_holds h JOIN batches b ON b.id=h.batch_id
    WHERE h.status='held' ORDER BY h.held_at DESC LIMIT 5`)) {
    alerts.push({kind: "quality_hold", severity: "warning", title: `كمية محجوزة ${hold.qty} في ${hold.code}`,
      reason: hold.reason_code, at: hold.held_at});
  }
  for (const order of many(db, `SELECT mo.*, e.code AS equipment_code FROM maintenance_orders mo
    JOIN equipment e ON e.id=mo.equipment_id WHERE mo.status='open' LIMIT 5`)) {
    alerts.push({kind: "maintenance", severity: "critical", title: `أمر صيانة مفتوح ${order.code}`,
      reason: order.reason, at: order.opened_at});
  }
  for (const lot of many(db, `SELECT l.lot_code, i.name, l.expiry, l.qty_on_hand FROM lots l JOIN items i ON i.id=l.item_id
    WHERE l.qty_on_hand>0 AND l.expiry IS NOT NULL AND julianday(l.expiry)-julianday(date('now'))<=7 LIMIT 5`)) {
    alerts.push({kind: "expiry", severity: "warning", title: `تشغيلة ${lot.lot_code} تنتهي ${lot.expiry}`,
      reason: `${lot.name} · ${lot.qty_on_hand}`, at: null});
  }
  const pendingSync = count(db, "SELECT COUNT(*) AS n FROM sb_outbox WHERE status='pending'");
  const rejectedErp = count(db, "SELECT COUNT(*) AS n FROM erp_submissions WHERE status IN ('rejected','needs_reconciliation')");
  const openHolds = count(db, "SELECT COUNT(*) AS n FROM batch_holds WHERE status='held'");
  return {
    date: todayValue,
    today: {batches: todayBatches.length, running: todayBatches.filter(row => row.status === "running").length,
      goodUnits: pick("good_units") ?? 0,
      oee: pick("oee"), wastePct: pick("waste_pct"),
      costPerCarton: pick("cost_per_carton"), costVariance: pick("cost_variance")},
    losses: {worstVariance: worst ? {batch: worst.code, variance: worst.variance_total,
      costPerCarton: worst.cost_per_carton, status: worst.status} : null,
      openCases: openCases.length, awaitingApproval,
      decisions: openCases.slice(0, 5).map(row => {
        const snapshot = parse(row.snapshot, {});
        const link = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", row.sb_case_id);
        return {caseId: row.sb_case_id, title: snapshot.title, stage: row.stage, expected: snapshot.expected,
          budget: snapshot.budget, batchId: link?.batch_id ?? null, initiativeId: link?.initiative_id ?? null};
      })},
    alerts, sync: {pendingSuperBrain: pendingSync, rejectedErp, openHolds},
    kpis: todays,
    lines: byLine(db, {from: addDays(todayValue, -7), to: todayValue, user}),
  };
}

export function costSummary(db, {from, to, lineId, user} = {}) {
  const {where, params} = scoped(db, {from, to, lineId, user});
  const rows = many(db, `SELECT b.id, b.code, b.status, b.closed_at, l.code AS line_code, i.name AS item_name,
      bc.id AS cost_id, bc.version, bc.status AS cost_status, bc.total_cost, bc.standard_total, bc.variance_total,
      bc.cartons, bc.cost_per_carton, bc.material_cost, bc.labor_cost, bc.energy_cost, bc.overhead_cost,
      bc.verified_at, bc.reason
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id
    JOIN batch_costs bc ON bc.batch_id=b.id AND bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=b.id)
    ${where} ORDER BY bc.computed_at DESC LIMIT 100`, ...params);
  const ids = rows.map(row => row.cost_id);
  const byKind = ids.length ? many(db, `SELECT kind, SUM(amount) AS amount FROM cost_variances
    WHERE batch_cost_id IN (${ids.map(() => "?").join(",")}) GROUP BY kind`, ...ids) : [];
  const totals = rows.reduce((sum, row) => ({
    total: sum.total + num(row.total_cost), standard: sum.standard + num(row.standard_total),
    variance: sum.variance + num(row.variance_total), cartons: sum.cartons + num(row.cartons),
  }), {total: 0, standard: 0, variance: 0, cartons: 0});
  return {
    rows, variances: byKind.map(row => ({...row, amount: Number(num(row.amount).toFixed(0))})),
    totals: {...totals, costPerCarton: totals.cartons ? Math.round(totals.total / totals.cartons) : null},
    statusCounts: rows.reduce((acc, row) => ({...acc, [row.cost_status]: (acc[row.cost_status] ?? 0) + 1}), {}),
  };
}

export function profitability(db, {from, to} = {}) {
  const start = from ?? addDays(today(), -30);
  const end = to ?? today();
  const rows = many(db, `SELECT i.id AS item_id, i.name AS item_name, i.code AS item_code,
      SUM(CASE WHEN si.is_return=0 THEN si.revenue ELSE -si.revenue END) AS revenue,
      SUM(CASE WHEN si.is_return=0 THEN si.quantity ELSE -si.quantity END) AS units,
      COUNT(*) AS invoice_lines
    FROM sales_invoices si JOIN items i ON i.id=si.item_id
    WHERE si.date BETWEEN ? AND ? GROUP BY i.id ORDER BY revenue DESC`, start, end);
  return rows.map(row => {
    const cost = one(db, `SELECT bc.cost_per_carton, rv.units_per_carton FROM batch_costs bc
      JOIN batches b ON b.id=bc.batch_id JOIN recipe_versions rv ON rv.id=b.recipe_version_id
      JOIN work_orders wo ON wo.id=b.work_order_id WHERE wo.item_id=?
      AND bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=bc.batch_id)
      AND bc.cost_per_carton IS NOT NULL ORDER BY bc.computed_at DESC LIMIT 1`, row.item_id);
    const unitCost = cost ? Number(cost.cost_per_carton) / Number(cost.units_per_carton) : null;
    const cogs = unitCost === null ? null : unitCost * num(row.units);
    const margin = cogs === null ? null : num(row.revenue) - cogs;
    return {
      itemId: row.item_id, item: row.item_name, code: row.item_code, revenue: num(row.revenue),
      units: num(row.units), invoiceLines: row.invoice_lines,
      unitCost: unitCost === null ? null : Number(unitCost.toFixed(2)), cogs: cogs === null ? null : Math.round(cogs),
      margin: margin === null ? null : Math.round(margin),
      marginPct: margin === null || num(row.revenue) === 0 ? null : Number((margin / num(row.revenue) * 100).toFixed(1)),
      completeness: cogs === null ? "ناقص: لا توجد تكلفة معتمدة للصنف" : "مكتمل",
      note: "الإيراد من فواتير ERP (بعد المرتجعات) والتكلفة من آخر تكلفة كرتونة مقفلة.",
    };
  });
}

export function dashboardFilters(db) {
  return {
    lines: many(db, "SELECT id, code, name FROM lines ORDER BY code"),
    shifts: many(db, "SELECT id, code, name FROM shifts ORDER BY start_min"),
    items: many(db, "SELECT id, code, name FROM items WHERE category='product' ORDER BY code"),
  };
}
