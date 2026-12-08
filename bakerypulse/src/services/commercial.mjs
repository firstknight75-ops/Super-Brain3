import {randomUUID} from "node:crypto";
import {insert, many, one, tx} from "../db.mjs";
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
 * Order and customer profitability with an explicit PO (order) / shipment
 * receipt / invoice three-way match. Unbilled quantity is never valued as if
 * it were collected revenue.
 */
export function commercialProfitability(db, {from, to} = {}) {
  const start = from ?? addDays(today(), -30);
  const end = to ?? addDays(today(), 7);
  const orders = many(db, `SELECT so.*, c.name AS customer_name, c.code AS customer_code,
      i.name AS item_name, i.code AS item_code FROM sales_orders so
    JOIN customers c ON c.id=so.customer_id JOIN items i ON i.id=so.item_id
    WHERE so.due_date BETWEEN ? AND ? ORDER BY so.due_date, so.code`, start, end);
  const rows = orders.map(order => {
    const shipments = many(db, "SELECT * FROM sales_order_shipments WHERE order_id=? ORDER BY shipped_at", order.id);
    const shippedQty = shipments.reduce((sum, row) => sum + Number(row.qty), 0);
    const invoiceDocs = [...new Set(shipments.map(row => row.invoice_document).filter(Boolean))];
    const invoices = invoiceDocs.flatMap(document => many(db, `SELECT * FROM sales_invoices
      WHERE document=? AND item_id=? AND customer_id=? AND is_return=0`, document, order.item_id, order.customer_id));
    const invoicedQty = invoices.reduce((sum, row) => sum + Number(row.quantity), 0);
    const revenue = invoices.reduce((sum, row) => sum + Number(row.revenue), 0);
    const economy = unitEconomy(db, order.item_id, order.due_date);
    const cogs = economy.netUnitCost === null ? null : economy.netUnitCost * invoicedQty;
    const margin = cogs === null ? null : revenue - cogs;
    const expectedRevenue = Number(order.unit_price) * invoicedQty;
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
      shippedQty: round(shippedQty), invoicedQty: round(invoicedQty), revenue: round(revenue),
      unitCost: economy.unitCost, unitCostSource: economy.unitCostSource,
      byproductCreditUnit: economy.byproductCredit, netUnitCost: economy.netUnitCost,
      cogs: cogs === null ? null : round(cogs), margin: margin === null ? null : round(margin),
      marginPct: margin === null || revenue === 0 ? null : round(margin / revenue * 100, 1),
      match, complete, valuation: complete ? "final" : "provisional_unbilled",
      note: complete ? "مطابقة ثلاثية مكتملة." : "الهامش مؤقت حتى اكتمال الشحن والفوترة."};
  });
  const customers = new Map();
  for (const row of rows) {
    const current = customers.get(row.customerId) ?? {customerId: row.customerId, customer: row.customer,
      customerCode: row.customerCode, orders: 0, orderedValue: 0, revenue: 0, cogs: 0, margin: 0,
      invoiceValue: 0, matchedOrders: 0, flaggedOrders: 0, missingCost: 0};
    current.orders += 1;
    current.orderedValue += row.orderedValue;
    current.revenue += row.revenue;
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
    cogs: sum.cogs + (row.cogs ?? 0), margin: sum.margin + (row.margin ?? 0),
    orderedValue: sum.orderedValue + row.orderedValue,
  }), {orders: 0, revenue: 0, cogs: 0, margin: 0, orderedValue: 0});
  return {from: start, to: end, orders: rows,
    customers: [...customers.values()].map(row => ({...row,
      orderedValue: round(row.orderedValue), revenue: round(row.revenue), cogs: round(row.cogs),
      margin: round(row.margin), marginPct: row.revenue ? round(row.margin / row.revenue * 100, 1) : null}))
      .sort((a, b) => b.margin - a.margin),
    totals: {...totals, revenue: round(totals.revenue), cogs: round(totals.cogs),
      margin: round(totals.margin), orderedValue: round(totals.orderedValue),
      marginPct: totals.revenue ? round(totals.margin / totals.revenue * 100, 1) : null},
    unmatchedInvoices,
    policy: "الهامش = إيراد الفواتير المطابقة − تكلفة الوحدة (آخر تكلفة معتمدة أو الأحدث) × الكمية المفوترة − ائتمان النواتج الثانوية. الكمية غير المفوترة لا تُقيَّم كإيراد.",
  };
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
