import {randomUUID} from "node:crypto";
import {insert, many, one, tx} from "../db.mjs";
import {config} from "../config.mjs";
import {nowIso, today, addDays} from "../lib/time.mjs";
import {bad, conflict, notFound, number, text, isoStamp} from "../lib/errors.mjs";
import {audit} from "../lib/auth.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

function nextOrderCode(db) {
  const prefix = `SO-${today().slice(0, 4)}-`;
  const rows = many(db, "SELECT code FROM sales_orders WHERE code LIKE ?", `${prefix}%`);
  const next = rows.reduce((max, row) => Math.max(max, Number(row.code.slice(prefix.length)) || 0), 0) + 1;
  return `${prefix}${String(next).padStart(3, "0")}`;
}

export function createSalesOrder(db, {customerId, itemId, qtyOrdered, unitPrice, dueDate, poRef, user, requestId}) {
  const customer = one(db, "SELECT * FROM customers WHERE id=?", customerId);
  if (!customer) throw notFound("العميل غير موجود.");
  const item = one(db, "SELECT * FROM items WHERE id=? AND category='product'", itemId);
  if (!item) throw notFound("الصنف غير موجود أو ليس منتجًا تامًا.");
  const row = {id: randomUUID(), code: nextOrderCode(db), customer_id: customer.id, item_id: item.id,
    qty_ordered: number(qtyOrdered, "الكمية المطلوبة", {min: 0.001, max: 1e9}),
    unit_price: number(unitPrice, "سعر الوحدة", {min: 0.001, max: 1e12}),
    due_date: isoStamp(dueDate, "تاريخ الاستحقاق")?.slice(0, 10) ?? bad("تاريخ الاستحقاق مطلوب."),
    status: "open", po_ref: poRef ? text(poRef, "مرجع أمر الشراء", {max: 100}) : null,
    created_at: nowIso(), created_by: user.id};
  insert(db, "sales_orders", row);
  audit(db, {user, action: "sales.order.create", entity: "sales_order", entityId: row.id,
    detail: {code: row.code, customer: customer.code, item: item.code, qty: row.qty_ordered,
      unitPrice: row.unit_price, dueDate: row.due_date}, requestId});
  return orderView(db, row.id);
}

export function recordOrderShipment(db, {orderId, document, qty, shippedAt, invoiceDocument, user, requestId}) {
  const order = one(db, "SELECT * FROM sales_orders WHERE id=?", orderId);
  if (!order) throw notFound("طلب البيع غير موجود.");
  if (order.status === "cancelled") throw conflict("الطلب ملغى.");
  const doc = text(document, "مستند الشحنة", {max: 100});
  if (one(db, "SELECT id FROM sales_order_shipments WHERE order_id=? AND document=?", order.id, doc)) {
    throw conflict("مستند الشحنة مسجل مسبقًا لهذا الطلب.");
  }
  const amount = number(qty, "الكمية المشحونة", {min: 0.001, max: 1e9});
  const shipped = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM sales_order_shipments WHERE order_id=?", order.id).qty);
  if (shipped + amount > Number(order.qty_ordered) + 0.001) {
    throw conflict(`الشحنة تتجاوز الكمية المطلوبة (المتبقي ${round(Number(order.qty_ordered) - shipped)}).`);
  }
  const row = {id: randomUUID(), order_id: order.id, document: doc, qty: amount,
    shipped_at: isoStamp(shippedAt, "وقت الشحن", {required: false}) ?? nowIso(),
    invoice_document: invoiceDocument ? text(invoiceDocument, "مستند الفاتورة", {max: 100}) : null,
    recorded_by: user.id};
  tx(db, () => {
    insert(db, "sales_order_shipments", row);
    const status = shipped + amount >= Number(order.qty_ordered) - 0.001 ? "shipped" : "partial";
    db.prepare("UPDATE sales_orders SET status=? WHERE id=?").run(status, order.id);
  });
  audit(db, {user, action: "sales.shipment.record", entity: "sales_order", entityId: order.id,
    detail: {document: doc, qty: amount, invoiceDocument: row.invoice_document}, requestId});
  return orderView(db, order.id);
}

export function orderView(db, id) {
  const order = one(db, `SELECT so.*, c.code AS customer_code, c.name AS customer_name, i.code AS item_code,
      i.name AS item_name, i.uom FROM sales_orders so JOIN customers c ON c.id=so.customer_id
    JOIN items i ON i.id=so.item_id WHERE so.id=?`, id);
  if (!order) throw notFound("طلب البيع غير موجود.");
  const shipments = many(db, "SELECT * FROM sales_order_shipments WHERE order_id=? ORDER BY shipped_at", id);
  const shipped = shipments.reduce((sum, row) => sum + Number(row.qty), 0);
  return {...order, qtyOrdered: Number(order.qty_ordered), unitPrice: Number(order.unit_price),
    shipments, shippedQty: round(shipped), remainingQty: round(Number(order.qty_ordered) - shipped)};
}

export function setByproductPolicy(db, {itemId, creditPerUnit, unit, note, effectiveFrom, user, requestId}) {
  const item = one(db, "SELECT * FROM items WHERE id=?", itemId);
  if (!item) throw notFound("الصنف غير موجود.");
  const from = isoStamp(effectiveFrom, "تاريخ السريان", {required: false})?.slice(0, 10) ?? today();
  const row = {id: randomUUID(), item_id: item.id,
    credit_per_unit: number(creditPerUnit, "ائتمان الناتج الثانوي", {min: 0, max: 1e9}),
    unit: text(unit, "الوحدة", {max: 20}), note: note ? text(note, "ملاحظة السياسة", {max: 300}) : null,
    approved_by: user.id, approved_at: nowIso(), effective_from: from};
  const existing = one(db, "SELECT id FROM byproduct_policies WHERE item_id=? AND effective_from=?", item.id, from);
  if (existing) throw conflict("سياسة النواتج الثانوية لهذا الصنف والتاريخ موجودة.");
  insert(db, "byproduct_policies", row);
  audit(db, {user, action: "sales.byproduct.policy", entity: "item", entityId: item.id,
    detail: {creditPerUnit: row.credit_per_unit, unit: row.unit, effectiveFrom: from, note: row.note}, requestId});
  return row;
}

function unitEconomy(db, itemId, date) {
  const cost = one(db, `SELECT bc.total_cost, bc.matched_units, bc.cost_per_carton, rv.units_per_carton, bc.verified_at
    FROM batch_costs bc JOIN batches b ON b.id=bc.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN recipe_versions rv ON rv.id=b.recipe_version_id
    WHERE wo.item_id=? AND bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=bc.batch_id)
    ORDER BY (bc.verified_at IS NOT NULL) DESC, bc.computed_at DESC LIMIT 1`, itemId);
  const policy = one(db, `SELECT * FROM byproduct_policies WHERE item_id=? AND effective_from<=?
    ORDER BY effective_from DESC LIMIT 1`, itemId, date ?? today());
  const unitCost = cost && Number(cost.matched_units) > 0
    ? Number(cost.total_cost) / Number(cost.matched_units)
    : cost && cost.cost_per_carton && Number(cost.units_per_carton)
      ? Number(cost.cost_per_carton) / Number(cost.units_per_carton) : null;
  return {unitCost: unitCost === null ? null : round(unitCost, 4),
    unitCostSource: cost ? (cost.verified_at ? "تكلفة معتمدة" : "تكلفة غير معتمدة بعد") : "لا توجد تكلفة",
    byproductCredit: policy ? Number(policy.credit_per_unit) : 0,
    byproductPolicy: policy ? {creditPerUnit: Number(policy.credit_per_unit), unit: policy.unit,
      effectiveFrom: policy.effective_from, note: policy.note} : null,
    netUnitCost: unitCost === null ? null : round(Math.max(0, unitCost - (policy ? Number(policy.credit_per_unit) : 0)), 4)};
}

/**
 * Attribute every invoice document to the shipments it covers exactly once.
 *
 * A document can cover several orders for the same customer and item (one
 * shipment per order). Attributing its full quantity and value to each of them
 * counts the same invoice twice, so the document is consumed in due-date order
 * against the shipped quantity of each order. Unconsumed quantity stays
 * unattributed rather than being valued as revenue for a shipment it never
 * covered.
 */
function allocateInvoiceDocuments(db, groupOrders, start, end) {
  const shipments = new Map(groupOrders.map(order => [order.id,
    many(db, "SELECT * FROM sales_order_shipments WHERE order_id=? ORDER BY shipped_at", order.id)]));
  const customerId = groupOrders[0].customer_id;
  const itemId = groupOrders[0].item_id;
  const documents = [...new Set(groupOrders.flatMap(order =>
    (shipments.get(order.id) ?? []).map(row => row.invoice_document).filter(Boolean)))];
  const invoices = documents.flatMap(document => many(db, `SELECT * FROM sales_invoices
    WHERE document=? AND item_id=? AND customer_id=? AND is_return=0`, document, itemId, customerId));
  // Credit notes and returns carry no shipment document, so they are read from the
  // same customer/item window and attributed to the orders they belong to.
  const credits = many(db, `SELECT * FROM sales_invoices WHERE item_id=? AND customer_id=?
    AND is_return=1 AND date BETWEEN ? AND ?`, itemId, customerId, start, end);
  const ordered = [...groupOrders].sort((left, right) =>
    String(left.due_date).localeCompare(String(right.due_date)) || String(left.code).localeCompare(String(right.code)));
  const shipped = new Map(ordered.map(order => [order.id,
    (shipments.get(order.id) ?? []).reduce((sum, row) => sum + Number(row.qty), 0)]));
  const open = new Map(shipped);
  const attributed = new Map(ordered.map(order => [order.id, {
    qty: 0, value: 0, billedQty: 0, creditQty: 0, creditValue: 0,
    documents: new Set((shipments.get(order.id) ?? []).map(row => row.invoice_document).filter(Boolean)),
  }]));
  const budget = new Map(invoices.map(invoice => [invoice.id, Number(invoice.quantity)]));
  for (const invoice of invoices.sort((left, right) => String(left.date).localeCompare(String(right.date)))) {
    const unitValue = Number(invoice.quantity) > 0 ? Number(invoice.revenue) / Number(invoice.quantity) : 0;
    for (const order of ordered) {
      const available = budget.get(invoice.id);
      if (available <= 1e-9) break;
      const capacity = open.get(order.id) ?? 0;
      if (capacity <= 1e-9) continue;
      const take = Math.min(available, capacity);
      const entry = attributed.get(order.id);
      entry.qty += take;
      entry.value += take * unitValue;
      budget.set(invoice.id, available - take);
      open.set(order.id, capacity - take);
    }
  }
  // Billed quantity that no shipment covers is still evidence of an over-invoice,
  // so it is attached to the last order the document is linked to without being valued.
  for (const invoice of invoices) {
    const remaining = budget.get(invoice.id) ?? 0;
    if (remaining <= 1e-9) continue;
    const owners = ordered.filter(order => attributed.get(order.id).documents.has(invoice.document));
    if (owners.length) attributed.get(owners.at(-1).id).billedQty += remaining;
  }
  const creditQty = credits.reduce((sum, row) => sum + Number(row.quantity), 0);
  const creditValue = credits.reduce((sum, row) => sum + Number(row.revenue), 0);
  const attributedQty = [...attributed.values()].reduce((sum, entry) => sum + entry.qty, 0);
  const shippedQty = [...shipped.values()].reduce((sum, value) => sum + value, 0);
  for (const order of ordered) {
    if (creditQty <= 0) break;
    const entry = attributed.get(order.id);
    const share = attributedQty > 0 ? entry.qty / attributedQty
      : shippedQty > 0 ? (shipped.get(order.id) ?? 0) / shippedQty : 0;
    entry.creditQty += creditQty * share;
    entry.creditValue += creditValue * share;
  }
  return attributed;
}

export function commercialProfitability(db, {from, to} = {}) {
  const start = from ?? addDays(today(), -30);
  const end = to ?? addDays(today(), 7);
  const orders = many(db, `SELECT so.*, c.name AS customer_name, c.code AS customer_code,
      i.name AS item_name, i.code AS item_code FROM sales_orders so
    JOIN customers c ON c.id=so.customer_id JOIN items i ON i.id=so.item_id
    WHERE so.due_date BETWEEN ? AND ? ORDER BY so.due_date, so.code`, start, end);
  const allocations = new Map();
  const groups = new Map();
  for (const order of orders) {
    const groupKey = `${order.customer_id}|${order.item_id}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(order);
  }
  for (const group of groups.values())
    for (const [id, entry] of allocateInvoiceDocuments(db, group, start, end)) allocations.set(id, entry);
  const rows = orders.map(order => {
    const shipments = many(db, "SELECT * FROM sales_order_shipments WHERE order_id=? ORDER BY shipped_at", order.id);
    const shippedQty = shipments.reduce((sum, row) => sum + Number(row.qty), 0);
    const allocation = allocations.get(order.id) ?? {qty: 0, value: 0, billedQty: 0,
      documents: new Set(), creditQty: 0, creditValue: 0};
    const invoiceDocs = [...allocation.documents];
    const attributedQty = round(allocation.qty);
    const invoicedQty = round(allocation.qty + allocation.billedQty);
    const revenue = round(allocation.value);
    const creditQty = round(allocation.creditQty);
    const creditRevenue = round(allocation.creditValue);
    const netRevenue = round(revenue - creditRevenue);
    const netInvoicedQty = round(invoicedQty - creditQty);
    const economy = unitEconomy(db, order.item_id, order.due_date);
    const cogs = economy.netUnitCost === null ? null : economy.netUnitCost * netInvoicedQty;
    const margin = cogs === null ? null : netRevenue - cogs;
    const expectedRevenue = Number(order.unit_price) * attributedQty;
    const priceVariance = revenue - expectedRevenue;
    const tolerance = 0.005;
    const flags = [];
    if (Number(order.qty_ordered) - shippedQty > 0.001) flags.push("short_shipped");
    if (shippedQty - invoicedQty > 0.001) flags.push("unbilled");
    if (invoicedQty - shippedQty > 0.001) flags.push("over_invoiced");
    if (invoicedQty - Number(order.qty_ordered) > 0.001) flags.push("over_shipped");
    if (Math.abs(priceVariance) > Math.max(1, expectedRevenue * 0.02)) flags.push("price_variance");
    if (economy.unitCost === null) flags.push("missing_cost");
    const match = {
      ordered: Number(order.qty_ordered), shipped: round(shippedQty), invoiced: round(invoicedQty),
      orderedValue: round(Number(order.unit_price) * Number(order.qty_ordered)),
      invoiceValue: round(revenue), priceVariance: round(priceVariance),
      status: flags.length === 0 ? "matched" : flags.includes("over_invoiced") ? "over_invoiced"
        : flags.includes("unbilled") ? "unbilled"
          : flags.includes("short_shipped") ? "short_shipped" : flags.includes("price_variance") ? "price_variance" : "partial",
      flags, invoiceDocuments: invoiceDocs,
    };
    const complete = Math.abs(Number(order.qty_ordered) - invoicedQty) <= tolerance * Math.max(1, Number(order.qty_ordered));
    return {orderId: order.id, orderCode: order.code, poRef: order.po_ref, customerId: order.customer_id,
      customer: order.customer_name, customerCode: order.customer_code, itemId: order.item_id,
      item: order.item_name, itemCode: order.item_code, dueDate: order.due_date, status: order.status,
      orderedQty: Number(order.qty_ordered), orderedValue: round(Number(order.unit_price) * Number(order.qty_ordered)),
      shippedQty: round(shippedQty), attributedQty, invoicedQty: round(invoicedQty), revenue: round(revenue),
      creditQty, creditRevenue, netRevenue, netInvoicedQty,
      unitCost: economy.unitCost, unitCostSource: economy.unitCostSource,
      byproductCreditUnit: economy.byproductCredit, netUnitCost: economy.netUnitCost,
      cogs: cogs === null ? null : round(cogs), margin: margin === null ? null : round(margin),
      marginPct: margin === null || netRevenue === 0 ? null : round(margin / netRevenue * 100, 1),
      match, complete, valuation: margin === null ? "unavailable" : "estimated_item_cost", actualMargin: null,
      note: "الهامش تقديري حتى ربط الشحنة بالدفعات وتكاليفها المعتمدة."};
  });
  const customers = new Map();
  for (const row of rows) {
    const current = customers.get(row.customerId) ?? {customerId: row.customerId, customer: row.customer,
      customerCode: row.customerCode, orders: 0, orderedValue: 0, revenue: 0, creditRevenue: 0,
      netRevenue: 0, cogs: 0, margin: 0, invoiceValue: 0, matchedOrders: 0, flaggedOrders: 0,
      missingCost: 0};
    current.orders += 1;
    current.orderedValue += row.orderedValue;
    current.revenue += row.revenue;
    current.creditRevenue += row.creditRevenue;
    current.netRevenue += row.netRevenue;
    current.invoiceValue += row.match.invoiceValue;
    if (row.cogs !== null) current.cogs += row.cogs;
    if (row.margin !== null) current.margin += row.margin;
    if (row.match.status === "matched") current.matchedOrders += 1;
    else current.flaggedOrders += 1;
    if (row.unitCost === null) current.missingCost += 1;
    customers.set(row.customerId, current);
  }
  const shippedInvoiceDocs = new Set(rows.flatMap(row => row.match.invoiceDocuments));
  const periodInvoices = many(db, `SELECT si.*, i.name AS item_name, c.name AS customer_name
    FROM sales_invoices si JOIN items i ON i.id=si.item_id LEFT JOIN customers c ON c.id=si.customer_id
    WHERE si.date BETWEEN ? AND ? AND si.is_return=0 ORDER BY si.date`, start, end);
  const unmatchedInvoices = periodInvoices.filter(row => !shippedInvoiceDocs.has(row.document))
    .map(row => ({document: row.document, date: row.date, customer: row.customer_name,
      item: row.item_name, quantity: Number(row.quantity), revenue: Number(row.revenue),
      reason: "فاتورة بلا شحنة طلب مرتبطة"}));
  const totals = rows.reduce((sum, row) => ({
    orders: sum.orders + 1, revenue: sum.revenue + row.revenue,
    creditRevenue: sum.creditRevenue + row.creditRevenue, netRevenue: sum.netRevenue + row.netRevenue,
    cogs: sum.cogs + (row.cogs ?? 0), margin: sum.margin + (row.margin ?? 0),
    orderedValue: sum.orderedValue + row.orderedValue,
  }), {orders: 0, revenue: 0, creditRevenue: 0, netRevenue: 0, cogs: 0, margin: 0, orderedValue: 0});
  return {from: start, to: end, orders: rows,
    customers: [...customers.values()].map(row => ({...row,
      orderedValue: round(row.orderedValue), revenue: round(row.revenue),
      creditRevenue: round(row.creditRevenue), netRevenue: round(row.netRevenue),
      cogs: round(row.cogs), margin: round(row.margin),
      marginPct: row.netRevenue ? round(row.margin / row.netRevenue * 100, 1) : null}))
      .sort((a, b) => b.margin - a.margin),
    totals: {...totals, revenue: round(totals.revenue), creditRevenue: round(totals.creditRevenue),
      netRevenue: round(totals.netRevenue), cogs: round(totals.cogs),
      margin: round(totals.margin), orderedValue: round(totals.orderedValue),
      marginPct: totals.netRevenue ? round(totals.margin / totals.netRevenue * 100, 1) : null},
    unmatchedInvoices,
    policy: "الهامش = صافي إيراد الفواتير المطابقة (بعد إشعارات الدائن) − تكلفة الوحدة (آخر تكلفة معتمدة أو الأحدث) × الكمية المفوترة الصافية − ائتمان النواتج الثانوية. يُنسب كل مستند فاتورة مرة واحدة إلى الشحنات التي يغطيها بالترتيب الزمني، والكمية غير المفوترة لا تُقيَّم كإيراد. مطابقة الكميات الثلاث تُقاس على القيم الإجمالية قبل المرتجعات حتى لا يخفي الإشعار الدائن نقص الشحن.",
  };
}

const purchaseTolerance = 0.001;

/**
 * Phase 1 of the purchase-side view: read only from the ERP-owned receipt leg
 * (`supplier_deliveries`). It shows ordered vs delivered, accepted, rejected, lateness
 * and rejection rate, and never reads purchase_orders or supplier_invoices, so the
 * screen can stand before the ERP feed contract carries invoices and prices.
 */
export function purchaseDeliveries(db, {from, to} = {}) {
  const start = from ?? addDays(today(), -60);
  const end = to ?? addDays(today(), 7);
  const rows = many(db, `SELECT sd.*, s.code AS supplier_code, s.name AS supplier_name,
      i.code AS item_code, i.name AS item_name, i.uom FROM supplier_deliveries sd
    JOIN suppliers s ON s.id=sd.supplier_id JOIN items i ON i.id=sd.item_id
    WHERE sd.due_date BETWEEN ? AND ? ORDER BY sd.due_date, sd.document`, start, end);
  const lines = rows.map(row => {
    const ordered = Number(row.ordered);
    const delivered = Number(row.delivered);
    const accepted = Number(row.accepted);
    const rejected = Number(row.rejected);
    const receivedDate = row.received_at ? String(row.received_at).slice(0, 10) : null;
    const reference = receivedDate ?? today();
    const lateDays = Math.max(0, Math.round((Date.parse(`${reference}T00:00:00Z`)
      - Date.parse(`${row.due_date}T00:00:00Z`)) / 86_400_000));
    const flags = [];
    if (!receivedDate) flags.push("not_received");
    if (delivered + purchaseTolerance < ordered) flags.push("short_delivered");
    if (delivered > ordered + purchaseTolerance) flags.push("over_delivered");
    if (rejected > purchaseTolerance) flags.push("quality_rejection");
    if (Math.abs(accepted + rejected - delivered) > purchaseTolerance) flags.push("quantity_mismatch");
    if (lateDays > 0) flags.push(receivedDate ? "late_receipt" : "overdue");
    return {
      document: row.document, supplier: row.supplier_name, supplierCode: row.supplier_code,
      item: row.item_name, itemCode: row.item_code, uom: row.uom,
      dueDate: row.due_date, receivedAt: row.received_at, receivedDate,
      ordered, delivered, accepted, rejected,
      shortfall: round(Math.max(0, ordered - delivered)),
      surplus: round(Math.max(0, delivered - ordered)),
      fillRatePct: ordered ? round(delivered / ordered * 100, 2) : null,
      rejectionPct: delivered ? round(rejected / delivered * 100, 2) : null,
      acceptancePct: delivered ? round(accepted / delivered * 100, 2) : null,
      lateDays, received: Boolean(receivedDate),
      flags, state: flags[0] ?? "on_time",
      acceptance: {blocked: flags.length > 0, reasons: flags},
    };
  });
  const totals = lines.reduce((sum, row) => ({
    deliveries: sum.deliveries + 1,
    ordered: sum.ordered + row.ordered,
    delivered: sum.delivered + row.delivered,
    accepted: sum.accepted + row.accepted,
    rejected: sum.rejected + row.rejected,
    late: sum.late + (row.lateDays > 0 ? 1 : 0),
    pending: sum.pending + (row.received ? 0 : 1),
    flagged: sum.flagged + (row.flags.length ? 1 : 0),
  }), {deliveries: 0, ordered: 0, delivered: 0, accepted: 0, rejected: 0, late: 0, pending: 0, flagged: 0});
  return {from: start, to: end, lines, totals: {
    ...totals,
    ordered: round(totals.ordered), delivered: round(totals.delivered),
    accepted: round(totals.accepted), rejected: round(totals.rejected),
    fillRatePct: totals.ordered ? round(totals.delivered / totals.ordered * 100, 2) : null,
    rejectionPct: totals.delivered ? round(totals.rejected / totals.delivered * 100, 2) : null,
  }, policy: "المرحلة الأولى تقرأ supplier_deliveries وحدها: المطلوب مقابل المستلم والمقبول والمرفوض. التأخر = تاريخ الوصول − تاريخ الاستحقاق، وللتسليم غير المستلم يُحسب حتى اليوم. نسبة الرفض = المرفوض ÷ المستلم، ونسبة التوريد = المستلم ÷ المطلوب. لا تُقرأ أوامر الشراء ولا فواتير المورد في هذه المرحلة، فلا سعر ولا عملة ولا مطابقة مالية." };
}

/**
 * Purchase-side three-way match: purchase order -> goods receipt -> supplier invoice.
 * Deliberately separate from the sales match: the documents, the tolerance and the
 * accountable owner differ. A receipt row on the purchase order line carries the
 * cumulative delivered/accepted/rejected quantity, so a partial delivery is a
 * delivered quantity below the ordered one rather than a missing link.
 */
export function purchaseMatching(db, {from, to} = {}) {
  const start = from ?? addDays(today(), -60);
  const end = to ?? addDays(today(), 7);
  const orders = many(db, `SELECT po.*, s.code AS supplier_code, s.name AS supplier_name,
      i.code AS item_code, i.name AS item_name, i.uom FROM purchase_orders po
    JOIN suppliers s ON s.id=po.supplier_id JOIN items i ON i.id=po.item_id
    WHERE po.due_date BETWEEN ? AND ? ORDER BY po.due_date, po.code`, start, end);
  const allInvoiceLines = [];
  const lines = orders.map(order => {
    const receipts = many(db, `SELECT * FROM supplier_deliveries
      WHERE document=? AND item_id=? ORDER BY received_at, id`, order.code, order.item_id);
    const invoices = many(db, `SELECT * FROM supplier_invoices
      WHERE po_code=? AND item_id=? AND supplier_id=? ORDER BY date, document`,
    order.code, order.item_id, order.supplier_id);
    const delivered = receipts.reduce((sum, row) => sum + Number(row.delivered), 0);
    const accepted = receipts.reduce((sum, row) => sum + Number(row.accepted), 0);
    const rejected = receipts.reduce((sum, row) => sum + Number(row.rejected), 0);
    const receivedAt = receipts.map(row => row.received_at).filter(Boolean).sort().at(-1) ?? null;
    const grossInvoices = invoices.filter(row => !Number(row.is_credit_note));
    const creditNotes = invoices.filter(row => Number(row.is_credit_note));
    const invoicedQty = grossInvoices.reduce((sum, row) => sum + Number(row.quantity), 0);
    const invoicedValue = grossInvoices.reduce((sum, row) => sum + Number(row.amount), 0);
    const creditedQty = creditNotes.reduce((sum, row) => sum + Number(row.quantity), 0);
    // Invoice money stays split by currency: one order can carry invoice lines in a
    // currency other than its own, so the order never gets a single mixed amount.
    const valueByCurrency = new Map();
    for (const row of invoices) {
      if (!valueByCurrency.has(row.currency))
        valueByCurrency.set(row.currency, {currency: row.currency, invoiceValue: 0, creditValue: 0});
      const group = valueByCurrency.get(row.currency);
      if (Number(row.is_credit_note)) group.creditValue += Number(row.amount);
      else group.invoiceValue += Number(row.amount);
    }
    const invoiceValues = [...valueByCurrency.values()].map(group => ({...group,
      invoiceValue: round(group.invoiceValue), creditValue: round(group.creditValue),
      netInvoiceValue: round(group.invoiceValue - group.creditValue),
      orderCurrency: group.currency === order.currency}))
      .sort((a, b) => Number(b.orderCurrency) - Number(a.orderCurrency) || a.currency.localeCompare(b.currency));
    const orderedQty = Number(order.ordered_qty);
    const poUnitPrice = Number(order.unit_price);
    // One row per supplier invoice line, with the order price and currency beside it,
    // so the screen can compare price and currency without joining the two documents.
    const invoiceLines = invoices.map(row => {
      const quantity = Number(row.quantity);
      const amount = Number(row.amount);
      const creditNote = Boolean(Number(row.is_credit_note));
      const unit = quantity > 0 ? amount / quantity : null;
      const overTolerance = !creditNote && unit !== null && poUnitPrice
        ? Math.abs(unit - poUnitPrice) > Math.max(1, poUnitPrice * 0.02) : false;
      return {document: row.document, date: row.date, code: order.code,
        supplier: order.supplier_name, item: order.item_name,
        quantity: round(quantity), amount: round(amount), creditNote,
        unitPrice: creditNote || unit === null ? null : round(unit, 4),
        currency: row.currency, currencyMatches: row.currency === order.currency,
        poUnitPrice, poCurrency: order.currency,
        variancePct: creditNote || unit === null || !poUnitPrice
          ? null : round((unit - poUnitPrice) / poUnitPrice * 100, 2),
        overTolerance};
    });
    allInvoiceLines.push(...invoiceLines);
    const prices = invoiceLines.filter(row => !row.creditNote && Number(row.quantity) > 0).map(row => ({
      document: row.document, unitPrice: row.unitPrice, currency: row.currency,
      currencyMatches: row.currencyMatches, variancePct: row.variancePct,
      overTolerance: row.overTolerance}));
    const currencies = [...new Set([order.currency, ...invoices.map(row => row.currency)])];
    const flags = [];
    if (!receipts.length) flags.push("missing_receipt");
    else if (delivered + purchaseTolerance < orderedQty) flags.push("short_delivered");
    if (delivered > orderedQty + purchaseTolerance) flags.push("over_delivered");
    if (rejected > purchaseTolerance) flags.push("quality_rejection");
    if (!grossInvoices.length) flags.push("missing_invoice");
    if (invoicedQty > delivered + purchaseTolerance) flags.push("over_invoiced");
    if (grossInvoices.length && delivered - invoicedQty > purchaseTolerance) flags.push("unbilled_receipt");
    if (prices.some(row => row.overTolerance)) flags.push("price_variance");
    if (currencies.length > 1) flags.push("currency_mismatch");
    return {
      orderId: order.id, code: order.code, supplier: order.supplier_name, supplierCode: order.supplier_code,
      item: order.item_name, itemCode: order.item_code, uom: order.uom, dueDate: order.due_date,
      currency: order.currency, currencies, orderedQty, poUnitPrice,
      orderedValue: round(orderedQty * poUnitPrice), receivedQty: round(delivered),
      acceptedQty: round(accepted), rejectedQty: round(rejected), receivedAt,
      invoiceQty: round(invoicedQty), invoiceValues,
      creditQty: round(creditedQty), priceVariance: prices,
      receipts: receipts.map(row => ({document: row.document, ordered: Number(row.ordered),
        delivered: Number(row.delivered), accepted: Number(row.accepted), rejected: Number(row.rejected),
        dueDate: row.due_date, receivedAt: row.received_at})),
      invoices: invoices.map(row => ({document: row.document, date: row.date,
        quantity: Number(row.quantity), amount: Number(row.amount), currency: row.currency,
        creditNote: Boolean(Number(row.is_credit_note))})),
      state: flags.length ? flags[0] : "matched", flags,
      acceptance: {blocked: flags.length > 0, reasons: flags},
    };
  });
  const known = new Map(many(db, "SELECT code, item_id, supplier_id FROM purchase_orders")
    .map(row => [row.code, row]));
  const windowInvoices = many(db, `SELECT si.*, s.name AS supplier_name, i.name AS item_name
    FROM supplier_invoices si JOIN suppliers s ON s.id=si.supplier_id JOIN items i ON i.id=si.item_id
    WHERE si.date BETWEEN ? AND ? ORDER BY si.date, si.document`, start, end);
  const unmatchedInvoices = windowInvoices.filter(row => {
    const order = known.get(row.po_code);
    return !order || order.item_id !== row.item_id || order.supplier_id !== row.supplier_id;
  }).map(row => ({document: row.document, poCode: row.po_code, supplier: row.supplier_name,
    item: row.item_name, date: row.date, quantity: Number(row.quantity), amount: Number(row.amount),
    currency: row.currency, creditNote: Boolean(Number(row.is_credit_note)),
    reason: "فاتورة مورد بلا أمر شراء مطابق للصنف والمورد"}));
  const invoiceLines = allInvoiceLines;
  // Money is never summed across currencies: order value stays in the order currency,
  // and invoice and credit values stay in the currency printed on each invoice line.
  const buckets = new Map();
  const bucket = currency => {
    if (!buckets.has(currency)) buckets.set(currency, {currency, orders: 0, orderedValue: 0,
      invoiceValue: 0, creditValue: 0, netInvoiceValue: 0, foreignInvoiceValue: 0,
      sameCurrencyNetValue: 0, flagged: 0});
    return buckets.get(currency);
  };
  for (const line of lines) {
    const group = bucket(line.currency);
    group.orders += 1;
    group.orderedValue += line.orderedValue;
    if (line.state !== "matched") group.flagged += 1;
    for (const invoice of line.invoices) {
      const row = bucket(invoice.currency);
      // Invoice lines on an order in another currency are shown in their own bucket,
      // but marked, and they never move that bucket's order-versus-invoice difference.
      if (invoice.currency !== line.currency) row.foreignInvoiceValue += Math.abs(invoice.amount);
      if (invoice.creditNote) row.creditValue += invoice.amount;
      else row.invoiceValue += invoice.amount;
      if (invoice.currency === line.currency)
        row.sameCurrencyNetValue += invoice.creditNote ? -invoice.amount : invoice.amount;
    }
  }
  const totalsByCurrency = [...buckets.values()].map(row => {
    const sameCurrencyNetValue = round(row.sameCurrencyNetValue);
    const orderedValue = round(row.orderedValue);
    return {...row,
      orderedValue, invoiceValue: round(row.invoiceValue), creditValue: round(row.creditValue),
      netInvoiceValue: round(row.invoiceValue - row.creditValue),
      foreignInvoiceValue: round(row.foreignInvoiceValue), sameCurrencyNetValue,
      difference: row.orders ? round(sameCurrencyNetValue - orderedValue) : null};
  }).sort((a, b) => a.currency.localeCompare(b.currency));
  const totals = lines.reduce((sum, row) => ({
    orders: sum.orders + 1,
    matched: sum.matched + (row.state === "matched" ? 1 : 0),
    flagged: sum.flagged + (row.state === "matched" ? 0 : 1),
  }), {orders: 0, matched: 0, flagged: 0});
  return {from: start, to: end, lines, invoiceLines, unmatchedInvoices, totals, totalsByCurrency,
    policy: "مطابقة الشراء منفصلة عن مطابقة البيع: أمر شراء ← استلام ← فاتورة مورد، على مستوى بند الأمر. يُعبَّر عن الاستلام الجزئي بكمية مسلَّمة أقل من المطلوبة على السطر نفسه. تُقبل الفاتورة فقط إذا طابقت الصنف والمورد وأمر الشراء، ويُحجب اعتمادها عند نقص الاستلام أو الفاتورة أو اختلاف العملة أو تجاوز هامش السعر المعتمد، ويُظهر إشعار الدائن صافيًا دون أن يخفي نقص الاستلام. لا تحويل عملات: تعرض المجاميع حسب العملة، ولا تُجمع عملات مختلفة في رقم واحد." };
}

export function listSalesOrders(db, {status, customerId} = {}) {
  const clauses = [];
  const params = [];
  if (status) { clauses.push("so.status=?"); params.push(status); }
  if (customerId) { clauses.push("so.customer_id=?"); params.push(customerId); }
  const rows = many(db, `SELECT so.*, c.name AS customer_name, i.name AS item_name,
      (SELECT COALESCE(SUM(qty),0) FROM sales_order_shipments s WHERE s.order_id=so.id) AS shipped_qty
    FROM sales_orders so JOIN customers c ON c.id=so.customer_id JOIN items i ON i.id=so.item_id
    ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY so.due_date DESC LIMIT 200`, ...params);
  return rows.map(row => ({...row, qtyOrdered: Number(row.qty_ordered), unitPrice: Number(row.unit_price),
    shippedQty: Number(row.shipped_qty)}));
}
