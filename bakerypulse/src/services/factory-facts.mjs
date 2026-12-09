import {many, one} from "../db.mjs";
import {today, addDays, daysBetween, nowIso} from "../lib/time.mjs";
import {notFound, conflict, bad, number} from "../lib/errors.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const clamp = (value, min, max) => Math.max(min, Math.min(max, Number(value) || 0));

function siteShifts(db, siteId) {
  return many(db, "SELECT * FROM shifts WHERE site_id=? ORDER BY start_min", siteId);
}

function shiftMinutes(shift) {
  const end = shift.end_min <= shift.start_min ? shift.end_min + 1440 : shift.end_min;
  return end - shift.start_min;
}

function snapshot(kind, {source, from, to, unit, ruleVersion, assumptions = [], missing = []}) {
  return {id: null, source, period: {from, to}, unit, ruleVersion,
    capturedAt: nowIso(), assumptions, missing};
}

function openQuantity(db, orderId) {
  return Number(one(db, `SELECT COALESCE(SUM(qty),0) AS qty FROM sales_order_shipments WHERE order_id=?`, orderId).qty);
}

function remainingWorkOrder(db, workOrderId) {
  const order = one(db, "SELECT * FROM work_orders WHERE id=?", workOrderId);
  const planned = Number(one(db, `SELECT COALESCE(SUM(planned_qty),0) AS qty FROM batches
    WHERE work_order_id=? AND status<>'merged'`, workOrderId).qty);
  return {order, remaining: round(Math.max(0, Number(order?.qty_planned ?? 0) - planned), 3)};
}

function productStock(db, itemId, day) {
  const balance = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM erp_balances WHERE item_id=?", itemId).qty ?? 0);
  const lots = one(db, `SELECT COALESCE(SUM(CASE WHEN expiry IS NULL OR expiry>=? THEN qty_on_hand ELSE 0 END),0) AS onHand,
    COALESCE(SUM(CASE WHEN expiry IS NOT NULL AND expiry<? THEN qty_on_hand ELSE 0 END),0) AS expired
    FROM lots WHERE item_id=?`, day, day, itemId);
  // Batch holds reduce the affected batch quantity in `impactedQty`; the ERP
  // balance has no batch link, so subtracting the hold again would double count.
  const held = 0;
  const reserved = 0; // Open sales orders are demand, not a stock reservation in this snapshot.
  return {itemId, qtyAvailable: round(Math.max(balance, Number(lots.onHand ?? 0))),
    qtyHeld: round(held), qtyExpired: round(Number(lots.expired ?? 0)), qtyReserved: reserved,
    balanceQty: round(balance), lotsOnHand: round(Number(lots.onHand ?? 0))};
}

/**
 * Inputs for disruption impact: the affected batch/line, confirmed and
 * potential customer demand, allocations, due dates, matching stock, other
 * qualified lines, extra-shift capacity and the cost model.
 */
export function buildImpactFacts(db, {lineId, subjectType, subjectId, input = {}}) {
  const line = one(db, `SELECT l.*, s.id AS site FROM lines l JOIN sites s ON s.id=l.site_id WHERE l.id=?`, lineId);
  if (!line) throw notFound("خط الإنتاج غير موجود.");
  const day = today();
  let subject = null;
  if (subjectType === "batch_hold") {
    const hold = one(db, `SELECT h.*, b.code AS batch_code, b.line_id, b.work_order_id, b.status AS batch_status,
        b.planned_qty, wo.item_id, wo.customer_id, wo.due_date, i.code AS item_code, i.name AS item_name,
        i.allergens, i.shelf_life_days
      FROM batch_holds h JOIN batches b ON b.id=h.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
      JOIN items i ON i.id=wo.item_id
      WHERE h.id=? OR (h.batch_id=? AND h.status='held') ORDER BY h.held_at DESC LIMIT 1`, subjectId, subjectId);
    if (!hold) throw notFound("لا يوجد حجز نشط للدفعة المطلوبة.");
    if (hold.line_id !== line.id) throw conflict("الحجز لا ينتمي إلى الخط المحدد.");
    subject = {hold, itemId: hold.item_id, batchId: hold.batch_id, heldQty: Number(hold.qty),
      workOrderId: hold.work_order_id, batchCode: hold.batch_code, itemCode: hold.item_code,
      itemName: hold.item_name, allergens: hold.allergens ?? ""};
  } else if (subjectType === "line_stop") {
    const openCorrective = one(db, `SELECT mo.*, e.code AS equipment_code FROM maintenance_orders mo
      JOIN equipment e ON e.id=mo.equipment_id JOIN machines m ON m.id=e.machine_id
      WHERE m.line_id=? AND mo.status='open' AND mo.kind='corrective' LIMIT 1`, line.id);
    subject = {hold: null, itemId: null, batchId: null, heldQty: 0, workOrderId: null,
      lineCode: line.code, equipment: openCorrective ?? null};
  } else {
    throw bad("نوع الحالة يجب أن يكون batch_hold أو line_stop.");
  }
  const horizon = clamp(input.horizonDays ?? 14, 1, 60);
  const recoveryDays = clamp(input.recoveryDays ?? (subjectType === "batch_hold" ? 2 : 1), 0, 90);
  const missing = [];
  const assumptions = [];
  const demand = [];
  const seenWorkOrders = new Set();

  const itemFilter = subject.itemId ? "so.item_id=?" : "1=1";
  const itemParams = subject.itemId ? [subject.itemId] : [];
  const salesOrders = many(db, `SELECT so.*, c.name AS customer_name, c.code AS customer_code
    FROM sales_orders so LEFT JOIN customers c ON c.id=so.customer_id
    WHERE ${itemFilter} AND so.status NOT IN ('closed','cancelled','shipped') ORDER BY so.due_date, so.code`,
    ...itemParams);
  for (const order of salesOrders) {
    const shipped = openQuantity(db, order.id);
    const open = round(Math.max(0, Number(order.qty_ordered) - shipped), 3);
    if (open <= 0.001) continue;
    const linked = order.work_order_id
      ? one(db, "SELECT * FROM work_orders WHERE id=?", order.work_order_id)
      : one(db, `SELECT * FROM work_orders WHERE item_id=? AND customer_id IS ?
        AND ABS(julianday(due_date)-julianday(?))<=2 ORDER BY code LIMIT 1`,
        order.item_id, order.customer_id ?? null, order.due_date);
    const batches = linked ? many(db, "SELECT id, code FROM batches WHERE work_order_id=?", linked.id) : [];
    if (linked) seenWorkOrders.add(linked.id);
    let impacted = 0;
    if (subjectType === "batch_hold" && linked?.id === subject.workOrderId) {
      impacted = Math.min(open, subject.heldQty);
    } else if (subjectType === "line_stop" && linked?.line_id === line.id &&
      daysBetween(day, order.due_date) <= horizon) {
      impacted = open;
    }
    demand.push({
      id: `so:${order.id}`, code: order.code, customer: order.customer_name ?? order.customer_code ?? null,
      itemId: order.item_id, itemCode: null, allergens: "",
      qtyOrdered: Number(order.qty_ordered), qtyShipped: shipped, impactedQty: round(impacted),
      confirmed: true, dueDate: order.due_date, daysUntilDue: Math.max(0, daysBetween(day, order.due_date)),
      batchIds: batches.map(row => row.id), source: "sales_order",
      link: {batchLinked: batches.length > 0 && Boolean(linked),
        workOrderId: linked?.id ?? null,
        reason: linked ? "لا توجد دفعة مرتبطة بأمر التصنيع بعد." : "لا يوجد أمر تصنيع مرتبط بطلب العميل."},
    });
  }

  const workOrders = many(db, `SELECT wo.*, i.code AS item_code, i.allergens, c.name AS customer_name,
      l.code AS line_code FROM work_orders wo JOIN items i ON i.id=wo.item_id
    JOIN lines l ON l.id=wo.line_id LEFT JOIN customers c ON c.id=wo.customer_id
    WHERE wo.status<>'closed' AND ${subject.itemId ? "wo.item_id=?" : "wo.line_id=?"}
    ORDER BY wo.due_date, wo.code`, subject.itemId ?? line.id);
  for (const workOrder of workOrders) {
    if (seenWorkOrders.has(workOrder.id)) continue;
    const {remaining} = remainingWorkOrder(db, workOrder.id);
    if (remaining <= 0.001) continue;
    const batches = many(db, "SELECT id, code FROM batches WHERE work_order_id=? AND status<>'merged'", workOrder.id);
    const onAffectedLine = workOrder.line_id === line.id;
    let impacted = 0;
    if (subjectType === "batch_hold" && workOrder.id === subject.workOrderId) {
      impacted = Math.min(remaining, subject.heldQty);
    } else if (subjectType === "line_stop" && onAffectedLine) {
      impacted = remaining;
    }
    if (subjectType === "batch_hold" && !onAffectedLine && workOrder.id !== subject.workOrderId) continue;
    demand.push({
      id: `wo:${workOrder.id}`, code: workOrder.code, customer: workOrder.customer_name ?? null,
      itemId: workOrder.item_id, itemCode: workOrder.item_code, allergens: workOrder.allergens ?? "",
      qtyOrdered: Number(workOrder.qty_planned), qtyShipped: 0, impactedQty: round(impacted),
      confirmed: true, dueDate: workOrder.due_date,
      daysUntilDue: Math.max(0, daysBetween(day, workOrder.due_date)),
      batchIds: batches.map(row => row.id), source: "work_order",
      link: {batchLinked: batches.length > 0, workOrderId: workOrder.id,
        reason: batches.length ? null : "أمر التصنيع بلا دفعة تشغيل مرتبطة."},
    });
  }

  const stockItems = [subject.itemId, ...(input.substituteItemIds ?? [])].filter(Boolean);
  const stock = stockItems.map(itemId => {
    const item = one(db, "SELECT * FROM items WHERE id=?", itemId);
    return {...productStock(db, itemId, day), itemCode: item?.code, allergens: item?.allergens ?? "",
      isSubstituteFor: itemId === subject.itemId ? null : subject.itemId, source: "bakerypulse_stock"};
  });
  if (!stock.some(row => row.qtyAvailable > 0)) {
    missing.push("مخزون مطابق أو بديل متاح للصنف (الكميات الحالية صفر أو محجوزة).");
  }
  if (!input.substituteItemIds?.length) {
    assumptions.push("لا يوجد بديل صنف معتمد معلن؛ بديل المخزون يقتصر على الصنف نفسه.");
  }

  const lines = many(db, `SELECT l.* FROM lines l WHERE l.active=1 AND l.id<>? ORDER BY l.code`, line.id)
    .map(other => {
      const qualifiedItems = many(db, `SELECT DISTINCT wo.item_id FROM work_orders wo
        WHERE wo.line_id=?`, other.id).map(row => row.item_id);
      const shifts = siteShifts(db, other.site_id);
      const dailyMinutes = shifts.reduce((sum, shift) => sum + shiftMinutes(shift), 0);
      const openCorrective = Number(one(db, `SELECT COUNT(*) AS n FROM maintenance_orders mo
        JOIN equipment e ON e.id=mo.equipment_id JOIN machines m ON m.id=e.machine_id
        WHERE m.line_id=? AND mo.status='open' AND mo.kind='corrective'`, other.id).n ?? 0);
      return {id: other.id, code: other.code, name: other.name,
        qualifiedItems, qualified: qualifiedItems.length > 0,
        idealUnitsPerHour: Number(other.ideal_units_per_hour),
        availableMinutes: Math.max(0, dailyMinutes * 2 - openCorrective * 240),
        changeoverMinutes: 45, allergensCleared: true, active: true};
    });
  if (!lines.some(row => row.qualified)) missing.push("خط بديل مؤهل للصنف مع سعة ورديات متاحة.");

  const shifts = siteShifts(db, line.site_id);
  const dailyMinutes = shifts.reduce((sum, shift) => sum + shiftMinutes(shift), 0);
  const longest = shifts.reduce((max, shift) => Math.max(max, shiftMinutes(shift)), 0);
  const unitPrice = Number(one(db, `SELECT AVG(unit_price) AS price FROM sales_orders WHERE item_id=?`,
    subject.itemId ?? "")?.price ?? 0) || 0;
  const extraShift = input.extraShift ? {...input.extraShift} : {
    available: false, minutes: longest, laborAvailable: true,
    laborCostPerHour: Number(line.labor_rate_per_hour), overtimeMultiplier: 1.5, startOffsetDays: 1,
  };
  if (!extraShift.available) missing.push("وردية إضافية معتمدة أو عمالة إضافية متاحة.");
  const latenessRate = input.costs?.latenessPerUnitPerDay ??
    (unitPrice > 0 ? round(unitPrice * 0.01, 2) : null);
  if (latenessRate === null) missing.push("تعريفة تأخير تسليم معلنة أو سعر بيع الصنف.");
  assumptions.push("الكميات المؤكدة من أوامر البيع وأوامر التصنيع؛ الطلبات غير المرتبطة تُعرض منفصلة.");
  assumptions.push("حجز الدفعة يُستبعد عبر الكمية المتأثرة، ومخزون ERP لا يُخصم مرتين لنفس الحجز.");
  assumptions.push("طاقة الخطوط من نوافذ الورديات الفعلية، و٤٥ دقيقة تغيير لكل انتقال.");
  if (input.costs?.latenessPerUnitPerDay === undefined) {
    assumptions.push("تعريفة التأخير تقديرية (١٪ من سعر الوحدة يوميًا) حتى تُعلن المالية تعريفة معتمدة.");
  }
  return {
    snapshot: snapshot("impact", {source: "bakerypulse+sales_orders+work_orders+inventory",
      from: day, to: addDays(day, horizon), unit: "piece", ruleVersion: "impact@1.0.0",
      assumptions, missing}),
    case: {type: subjectType, lineId: line.id, lineCode: line.code,
      subjectId: subject.hold?.id ?? subjectId, subjectCode: subject.batchCode ?? line.code,
      recoveryDays, expectedStopHours: input.expectedStopHours ?? null},
    affectedOrders: demand,
    stock,
    lines: lines.filter(row => row.qualified),
    extraShift,
    reschedule: {enabled: true, proposedDelayDays: input.proposedDelayDays ?? recoveryDays,
      concessionPerUnit: input.costs?.concessionPerUnit ?? 0,
      concessionPerOrder: input.costs?.concessionPerOrder ?? 0,
      salesContact: input.costs?.salesContact ?? null},
    costs: {laborPerHour: Number(line.labor_rate_per_hour),
      latenessPerUnitPerDay: latenessRate ?? 0,
      changeoverCost: round((Number(line.labor_rate_per_hour) + Number(line.overhead_rate_per_hour)) * 0.75),
      overtimeMultiplier: 1.5, stockHandlingCostPerUnit: input.costs?.stockHandlingCostPerUnit ?? 0,
      concessionPerUnit: input.costs?.concessionPerUnit ?? 0,
      concessionPerOrder: input.costs?.concessionPerOrder ?? 0},
    constraints: {lineFamily: line.family, shiftMinutesPerDay: dailyMinutes,
      holdQty: subject.heldQty, holdBatch: subject.batchCode ?? null},
  };
}

export function batchMetric(db, batchId, metric) {
  if (metric === "waste_pct" || metric === "waste") {
    const row = one(db, `SELECT COALESCE(SUM(CASE WHEN kind='waste' THEN qty ELSE 0 END),0) AS waste,
      COALESCE(SUM(CASE WHEN kind='good' THEN qty ELSE 0 END),0) AS good FROM batch_outputs WHERE batch_id=?`, batchId);
    const total = Number(row.waste) + Number(row.good);
    return total > 0 ? round(Number(row.waste) / total * 100, 3) : null;
  }
  if (metric === "yield_pct" || metric === "yield") {
    const row = one(db, `SELECT COALESCE(SUM(CASE WHEN kind='good' THEN qty ELSE 0 END),0) AS good,
      (SELECT planned_qty FROM batches WHERE id=?) AS planned FROM batch_outputs WHERE batch_id=?`, batchId, batchId);
    return Number(row.planned) > 0 ? round(Number(row.good) / Number(row.planned) * 100, 3) : null;
  }
  if (metric === "fail_rate") {
    const row = one(db, `SELECT COUNT(*) AS checks, COALESCE(SUM(CASE WHEN result='fail' THEN 1 ELSE 0 END),0) AS failed
      FROM quality_checks WHERE batch_id=?`, batchId);
    return Number(row.checks) > 0 ? round(Number(row.failed) / Number(row.checks) * 100, 3) : null;
  }
  if (metric === "weight_g" || metric === "weight") {
    const row = one(db, `SELECT AVG(value) AS value, COUNT(*) AS n FROM quality_checks
      WHERE batch_id=? AND parameter LIKE '%وزن%'`, batchId);
    return Number(row.n) > 0 ? round(Number(row.value), 3) : null;
  }
  return null;
}

/** Batches after the corrective action, with line/recipe context and sample size. */
export function buildCorrectiveFacts(db, issue, {reoccurrence = null} = {}) {
  const corrective = issue.corrective_json ? JSON.parse(issue.corrective_json) : null;
  const correctiveAt = corrective?.approvedAt ?? issue.opened_at;
  const windowDays = Number(issue.window_days);
  const since = correctiveAt;
  const batches = many(db, `SELECT b.*, wo.item_id FROM batches b
    JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE wo.item_id=? AND b.id<>? AND b.status IN ('reviewed','closed') AND b.ended_at IS NOT NULL
      AND b.ended_at>=? ORDER BY b.ended_at`, issue.item_id, issue.batch_id, since);
  const rows = [];
  for (const batch of batches) {
    const value = batchMetric(db, batch.id, issue.metric);
    const samples = Number(one(db, `SELECT COUNT(*) AS n FROM quality_checks WHERE batch_id=?`, batch.id).n ?? 0) ||
      Number(one(db, `SELECT COUNT(*) AS n FROM batch_outputs WHERE batch_id=?`, batch.id).n ?? 0);
    rows.push({id: batch.id, code: batch.code, itemId: batch.item_id, lineId: batch.line_id,
      recipeVersionId: batch.recipe_version_id, measuredAt: batch.ended_at,
      metricValue: value, sampleSize: Math.max(1, samples), source: "bakerypulse_batches"});
  }
  const detected = reoccurrence ?? (() => {
    const failed = one(db, `SELECT q.*, b.code AS batch_code FROM quality_checks q
      JOIN batches b ON b.id=q.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
      WHERE wo.item_id=? AND q.result='fail' AND q.checked_at>=? AND q.batch_id<>?
      ORDER BY q.checked_at DESC LIMIT 1`, issue.item_id, correctiveAt, issue.batch_id);
    return failed ? {detected: true, at: failed.checked_at, batchId: failed.batch_id,
      rule: `عاد العيب في فحص «${failed.parameter}» بالدفعة ${failed.batch_code} بعد اعتماد الإجراء.`}
      : {detected: false};
  })();
  const missing = [];
  if (!corrective) missing.push("خط أساس ومقياس نجاح مثبتان عند اعتماد الإجراء.");
  if (!rows.length) missing.push("دفعات لاحقة مماثلة داخل نافذة التحقق.");
  return {
    snapshot: snapshot("corrective", {source: "bakerypulse_quality_checks+batches", from: since,
      to: addDays(String(correctiveAt).slice(0, 10), windowDays), unit: issue.baseline_unit ?? "unit",
      ruleVersion: "corrective@1.0.0", missing,
      assumptions: ["المقارنة تشمل الدفعات اللاحقة المماثلة في الصنف والخط وإصدار الوصفة فقط.",
        "حالة الإفراج عن الدفعات لا تتغير بنتيجة التقييم."]}),
    issue: {id: issue.id, code: issue.code, category: issue.category, itemId: issue.item_id,
      lineId: issue.line_id, recipeVersionId: issue.recipe_version_id,
      baseline: {metric: issue.metric, value: issue.baseline_value, unit: issue.baseline_unit},
      target: {direction: issue.target_direction, value: issue.target_value,
        improvementPct: issue.target_pct, windowDays, minSamples: issue.min_samples,
        measureOwner: issue.measure_owner}},
    corrective: corrective ? {approvedAt: corrective.approvedAt, approvedBy: corrective.approvedBy,
      note: corrective.note ?? null} : null,
    batches: rows,
    reoccurrence: detected,
    source: "quality_checks",
  };
}

function mapCostRow(row) {
  return {id: row.id, kind: row.kind, amount: row.amount, estimated: Boolean(row.estimated),
    batchId: row.batch_id, movementRef: row.movement_ref, documentRef: row.document_ref,
    correctionOf: row.correction_of,
    allocationRule: row.allocation_rule, financeApproved: Boolean(row.approved_at),
    approvedAt: row.approved_at, note: row.note, postedAt: row.posted_at};
}

export function buildQualityCostFacts(db, issue) {
  const items = many(db, "SELECT * FROM quality_cost_items WHERE issue_id=? ORDER BY posted_at, rowid", issue.id);
  const otherClaims = many(db, `SELECT c.*, c.issue_id FROM quality_cost_items c
    WHERE c.issue_id<>? AND c.batch_id=?`, issue.id, issue.batch_id);
  const missing = [];
  if (!items.length) missing.push("بنود تكلفة موثقة للقضية (هدر، إعادة فحص، إعادة تشغيل، مرتجع، تعويض).");
  if (items.some(row => row.amount === null || row.amount === undefined)) {
    missing.push("تسعير البنود غير المسعّرة من المالية.");
  }
  return {
    snapshot: snapshot("quality-cost", {source: "bakerypulse_quality_cost_items+documents",
      from: String(issue.opened_at).slice(0, 10), to: today(), unit: "IQD",
      ruleVersion: "quality-cost@1.0.0", missing,
      assumptions: ["كل بند مرتبط بدفعة ومرجع حركة أو مستند وقاعدة تخصيص.",
        "المبالغ المقدّرة لا تُخلط مع المحققة.", "التصحيحات والمرتجعات تدخل بمراجعها فقط."]}),
    issue: {id: issue.id, code: issue.code, currency: "IQD"},
    items: items.map(mapCostRow),
    otherClaims: otherClaims.map(row => ({...mapCostRow(row), issueId: row.issue_id})),
    source: "quality_cost_items",
  };
}

function openDemand(db, itemId, day, horizonDays) {
  const orders = many(db, `SELECT wo.*, c.name AS customer_name FROM work_orders wo
    LEFT JOIN customers c ON c.id=wo.customer_id
    WHERE wo.item_id=? AND wo.status<>'closed' AND wo.due_date<=?
    ORDER BY wo.due_date, wo.code`, itemId, addDays(day, horizonDays));
  return orders.map(order => {
    const planned = Number(one(db, `SELECT COALESCE(SUM(planned_qty),0) AS qty FROM batches
      WHERE work_order_id=? AND status<>'merged'`, order.id).qty);
    return {id: order.id, code: order.code, customer: order.customer_name ?? null,
      qty: round(Math.max(0, Number(order.qty_planned) - planned), 3),
      dueDate: order.due_date, daysUntilDue: Math.max(0, daysBetween(day, order.due_date)),
      lineId: order.line_id};
  }).filter(order => order.qty > 0.001);
}

export function buildBatchSizingFacts(db, {itemId, input = {}}) {
  const item = one(db, "SELECT * FROM items WHERE id=? AND category='product'", itemId);
  if (!item) throw notFound("الصنف غير موجود أو ليس منتجًا.");
  const day = today();
  const horizonDays = clamp(input.horizonDays ?? (item.shelf_life_days ?? 30), 1, 180);
  const orders = openDemand(db, item.id, day, horizonDays);
  if (!orders.length) throw conflict("لا يوجد طلب مفتوح لهذا الصنف داخل أفق الصلاحية.");
  const lineId = input.lineId ?? orders[0].lineId;
  const line = one(db, "SELECT * FROM lines WHERE id=?", lineId);
  if (!line) throw conflict("لا يوجد خط إنتاج مرتبط بالطلب.");
  const shifts = siteShifts(db, line.site_id);
  const dailyMinutes = shifts.reduce((sum, shift) => sum + shiftMinutes(shift), 0) || 480;
  const version = one(db, `SELECT rv.* FROM recipe_versions rv JOIN recipes r ON r.id=rv.recipe_id
    WHERE r.item_id=? AND rv.status='approved' ORDER BY rv.version DESC LIMIT 1`, item.id);
  let availableUnits = Infinity;
  whenComponents: {
    if (!version) break whenComponents;
    const components = many(db, `SELECT rl.*, i.code FROM recipe_lines rl JOIN items i ON i.id=rl.component_item_id
      WHERE rl.version_id=?`, version.id);
    for (const component of components) {
      const available = Number(one(db, `SELECT COALESCE(SUM(qty_on_hand),0) AS qty FROM lots
        WHERE item_id=? AND qty_on_hand>0 AND (expiry IS NULL OR expiry>=?)`, component.component_item_id, day).qty);
      const perUnit = Number(component.qty) / Number(version.yield_qty) * (1 + Number(component.waste_pct) / 100);
      if (perUnit > 0) availableUnits = Math.min(availableUnits, available / perUnit);
    }
  }
  if (!Number.isFinite(availableUnits)) {
    availableUnits = Number(input.materials?.availableUnits ?? 0);
  }
  availableUnits = Math.floor(input.materials?.availableUnits ?? availableUnits);
  const maxRun = Math.max(1, Math.floor(input.run?.max ?? Number(line.ideal_units_per_hour) * 8));
  const minRun = Math.max(1, Math.floor(input.run?.min ?? Math.min(500, maxRun)));
  const cost = one(db, `SELECT bc.material_cost, bc.labor_cost, bc.energy_cost, bc.matched_units
    FROM batch_costs bc JOIN batches b ON b.id=bc.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE wo.item_id=? AND bc.matched_units>0 ORDER BY bc.computed_at DESC LIMIT 1`, item.id);
  const unitMaterial = cost ? Number(cost.material_cost) / Number(cost.matched_units) : Number(item.standard_cost ?? 0);
  const unitLabor = cost ? Number(cost.labor_cost) / Number(cost.matched_units)
    : Number(line.labor_rate_per_hour) / Number(line.ideal_units_per_hour);
  const unitEnergy = cost ? Number(cost.energy_cost) / Number(cost.matched_units)
    : Number(line.energy_kwh_per_1000_units) / 1000 * Number(line.energy_rate_per_kwh);
  const unitPrice = Number(one(db, `SELECT AVG(unit_price) AS price FROM sales_orders WHERE item_id=?`, item.id)?.price ?? 0) ||
    Number(item.standard_cost ?? 0) * 1.5;
  const missing = [];
  if (!cost) missing.push("تكلفة دفعة مطابقة سابقة لاشتقاق تكلفة الوحدة الفعلية.");
  if (!item.shelf_life_days) missing.push("صلاحية الصنف (أيام).");
  if (!Number.isFinite(availableUnits)) missing.push("كميات مواد متاحة لاشتقاق حد التشغيل.");
  return {
    snapshot: snapshot("batch-sizing", {source: "bakerypulse_work_orders+inventory+batch_costs",
      from: day, to: addDays(day, horizonDays), unit: "piece", ruleVersion: "batch-sizing@1.0.0", missing,
      assumptions: ["الطلب من أوامر التصنيع المفتوحة داخل أفق الصلاحية.",
        "الفاقد يقل مع كبر الحجم، والفائض غير القابل للبيع يخسر هامش المساهمة.",
        "تكلفة الوحدة من آخر دفعة مطابقة؛ وإلا من معايير الخط وتُعلَّم تقديرية."]}),
    item: {id: item.id, code: item.code, name: item.name, uom: item.uom,
      shelfLifeDays: item.shelf_life_days, allergens: item.allergens ?? ""},
    orders,
    run: {min: minRun, max: maxRun, step: clamp(input.run?.step ?? Math.max(50, Math.round(maxRun / 12)), 1, 100000)},
    equipment: {maxUnitsPerRun: maxRun, unitsPerHour: Number(line.ideal_units_per_hour)},
    capacity: {availableMinutes: clamp(input.capacity?.availableMinutes ?? dailyMinutes, 30, 1440 * 7)},
    materials: {availableUnits},
    demandWindowDays: horizonDays,
    costs: {setup: Number(line.labor_rate_per_hour) * 0.5 + Number(line.overhead_rate_per_hour) * 0.25,
      changeover: (Number(line.labor_rate_per_hour) + Number(line.overhead_rate_per_hour)) * 0.75,
      cleaning: Number(line.labor_rate_per_hour) * 0.35,
      setupMinutes: 30, changeoverMinutes: 45, cleaningMinutes: 20,
      unitMaterial: round(unitMaterial, 4), unitLabor: round(unitLabor, 4), unitEnergy: round(unitEnergy, 4),
      overheadPerRun: Number(line.overhead_rate_per_hour) * 0.5, wasteBasePct: 3,
      disposalPerUnit: 0, holdingPerUnitDay: 0, unitPrice: round(unitPrice, 2),
      lostMarginPerUnit: Math.max(0, round(unitPrice - unitMaterial - unitLabor - unitEnergy, 2)),
      latePerUnitPerDay: 0},
    sequence: {groupingAllowed: true, changeoverRequired: true,
      requiresClearedAllergens: true, clearedAllergens: item.allergens ?? "",
      cleaningMinutes: 20},
    sourceNote: cost ? "actual_batch_cost" : "estimated_line_standard",
  };
}

export function buildEquipmentFacts(db, {equipmentId, input = {}}) {
  const equipment = one(db, `SELECT e.*, m.code AS machine_code, m.name AS machine_name, m.ideal_units_per_hour,
      l.id AS line_id, l.code AS line_code, l.name AS line_name, l.labor_rate_per_hour,
      l.overhead_rate_per_hour, l.ideal_units_per_hour AS line_rate,
      l.energy_kwh_per_1000_units, l.energy_rate_per_kwh
    FROM equipment e JOIN machines m ON m.id=e.machine_id JOIN lines l ON l.id=m.line_id WHERE e.id=?`, equipmentId);
  if (!equipment) throw notFound("المعدة غير موجودة.");
  const since = addDays(today(), -365);
  const failures = many(db, `SELECT * FROM maintenance_orders WHERE equipment_id=? AND kind='corrective'
    AND opened_at>=? ORDER BY opened_at`, equipmentId, since);
  const downtime = one(db, `SELECT COUNT(*) AS events, COALESCE(SUM(minutes),0) AS minutes
    FROM batch_downtime WHERE machine_id=? AND started_at>=?`, equipment.machine_id, since);
  const maintenanceCost = Number(one(db, `SELECT COALESCE(SUM(cost),0) AS cost FROM maintenance_orders
    WHERE equipment_id=? AND opened_at>=?`, equipmentId, since).cost);
  const quotes = many(db, "SELECT * FROM equipment_quotes WHERE equipment_id=? ORDER BY created_at DESC", equipmentId)
    .map(row => ({option: row.option, cost: Number(row.cost), source: row.source,
      validUntil: row.valid_until, reliable: Boolean(row.reliable)}));
  const energy = one(db, `SELECT COALESCE(SUM(kwh),0) AS kwh FROM energy_readings WHERE line_id=? AND recorded_at>=?`,
    equipment.line_id, since);
  const hours = Number(one(db, `SELECT COALESCE(SUM((julianday(COALESCE(ended_at,?))-julianday(started_at))*24),0) AS hours
    FROM batches WHERE line_id=? AND ended_at>=?`, nowIso(), equipment.line_id, since).hours ?? 0);
  const kwhPerHour = hours > 0.5 ? round(Number(energy.kwh) / hours, 2)
    : round(Number(equipment.energy_kwh_per_1000_units ?? 0) / 1000 * Number(equipment.line_rate), 2);
  const failureCount = Math.max(1, failures.length);
  const downtimeMinutes = Number(downtime.minutes);
  const productionLossPerHour = Number(input.productionLossPerHour ??
    (Number(equipment.labor_rate_per_hour) + Number(equipment.overhead_rate_per_hour)) * 2);
  const replacement = quotes.find(quote => quote.option === "replace" && quote.reliable);
  const overhaul = quotes.find(quote => quote.option === "overhaul" && quote.reliable);
  const annualMaintenance = Math.max(Number(input.options?.continue?.annualMaintenance ?? 0), maintenanceCost);
  const baseEnergy = input.options?.continue?.energyKwhPerHour ?? kwhPerHour;
  const options = {
    continue: {cost: 0, annualMaintenance, partsPerYear: 0,
      expectedFailuresPerYear: Math.max(failures.length, Number(input.options?.continue?.expectedFailuresPerYear ?? failures.length)),
      downtimeHoursPerFailure: round(Math.max(0.5, downtimeMinutes / 60 / failureCount), 2),
      energyKwhPerHour: baseEnergy, residualValue: 0},
    overhaul: {cost: overhaul?.cost ?? null,
      estimatedCost: Math.round(annualMaintenance * 2.5),
      annualMaintenance: annualMaintenance * 0.6, partsPerYear: 0,
      expectedFailuresPerYear: Math.max(1, failures.length * 0.5),
      downtimeHoursPerFailure: round(Math.max(0.5, downtimeMinutes / 60 / failureCount * 0.7), 2),
      energyKwhPerHour: round(baseEnergy * 0.9, 2), residualValue: 0,
      leadDays: input.options?.overhaul?.leadDays ?? 7, installDays: input.options?.overhaul?.installDays ?? 2},
    replace: {cost: replacement?.cost ?? null,
      estimatedCost: Math.round(Math.max(annualMaintenance * 8, Number(input.options?.replace?.estimatedCost ?? 0))),
      annualMaintenance: annualMaintenance * 0.25, partsPerYear: 0,
      expectedFailuresPerYear: Math.max(0.5, failures.length * 0.2),
      downtimeHoursPerFailure: round(Math.max(0.25, downtimeMinutes / 60 / failureCount * 0.4), 2),
      energyKwhPerHour: round(baseEnergy * 0.8, 2),
      residualValue: replacement?.cost ? Math.round(replacement.cost * 0.15) : 0,
      leadDays: input.options?.replace?.leadDays ?? 45, installDays: input.options?.replace?.installDays ?? 7},
  };
  const missing = [];
  if (!replacement) missing.push("عرض سعر موثوق للاستبدال (تكلفة، توريد، تركيب).");
  if (!overhaul) missing.push("عرض سعر موثوق للإصلاح الجذري.");
  if (!failures.length) missing.push("سجل أعطال موثّق خلال ١٢ شهرًا.");
  if (hours < 1) missing.push("ساعات تشغيل فعلية لحساب استهلاك الطاقة.");
  return {
    snapshot: snapshot("equipment-strategy", {source: "bakerypulse_maintenance+downtime+energy+quotes",
      from: since, to: today(), unit: "IQD", ruleVersion: "equipment-strategy@1.0.0", missing,
      assumptions: ["التكلفة الرأسمالية من عرض موثوق إن وجد؛ وإلا تقدير من تاريخ الصيانة ويُعلَّم.",
        "خسارة الإنتاج من ساعات التوقف × قيمة ساعة الإنتاج.",
        "الأفق موحّد لجميع البدائل."]}),
    equipment: {id: equipment.id, code: equipment.code, name: equipment.name,
      criticality: equipment.criticality, lineCode: equipment.line_code, ageYears: equipment.installed_at
        ? round((Date.now() - Date.parse(equipment.installed_at)) / 31_557_600_000, 1) : null},
    horizonYears: clamp(input.horizonYears ?? 3, 1, 15),
    operatingHoursPerYear: clamp(input.operatingHoursPerYear ?? Math.round(hours || 4000), 100, 8760),
    energyRatePerKwh: Number(input.energyRatePerKwh ?? 120),
    productionLossPerHour,
    options, quotes,
    history: {failures: failures.map(row => ({at: row.opened_at, cost: row.cost,
      minutes: Number(one(db, "SELECT COALESCE(SUM(minutes),0) AS m FROM batch_downtime WHERE maintenance_order_id=?", row.id)?.m ?? 0)})),
      downtimeEvents: Number(downtime.events), downtimeHours: round(downtimeMinutes / 60),
      maintenanceCost},
    energyReadings: hours >= 1 ? [{kwh: Number(energy.kwh), hours: round(hours, 2)}] : [],
    uncertainty: {paybackRangePct: 25},
    maintenanceOrderId: input.maintenanceOrderId ?? null,
    investmentRef: input.investmentRef ?? null,
  };
}

export {round};
