import assert from "node:assert/strict";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

test("الربحية ثلاثية المطابقة وSPC والدفعة الذهبية والجدولة والصيانة التنبؤية", async t => {
  const ctx = await startTestServer("commercial-intel");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");
  const item = ctx.db.prepare("SELECT id FROM items WHERE code='BISC-CHOC'").get();
  const spec = ctx.db.prepare("SELECT id FROM quality_specs WHERE item_id=? AND parameter='الوزن'").get(item.id);

  // SPC reads and appends an out-of-control sample.
  const chart = await ctx.api(`/api/spc?specId=${spec.id}`, {cookie});
  assert.equal(chart.status, 200, JSON.stringify(chart.data));
  assert.equal(chart.data.samples, 12);
  assert.equal(chart.data.stats.usl, 42.5);
  assert.equal(chart.data.findings.some(row => row.index === 12), true);
  assert.equal(chart.data.capability.status, "marginal");
  const sample = await ctx.api("/api/spc/samples", {cookie, method: "POST", body: {
    specId: spec.id, value: 46, measuredAt: new Date().toISOString(), clientEventId: "spc-test-1"}});
  assert.equal(sample.status, 200, JSON.stringify(sample.data));
  const replay = await ctx.api("/api/spc/samples", {cookie, method: "POST", body: {
    specId: spec.id, value: 46, measuredAt: new Date().toISOString(), clientEventId: "spc-test-1"}});
  assert.equal(replay.data.duplicate, true);
  const after = await ctx.api(`/api/spc?specId=${spec.id}`, {cookie});
  assert.equal(after.data.samples, 13);
  assert.equal(after.data.findings.some(row => row.value === 46), true);

  // Golden batch and a yield forecast.
  const golden = await ctx.api("/api/golden", {cookie});
  const biscuitGolden = golden.data.find(row => row.itemCode === "BISC-CHOC");
  assert.equal(biscuitGolden.status, "configured");
  assert.equal(biscuitGolden.golden.yieldPct, 96);
  const prediction = await ctx.api(`/api/golden/predict?itemId=${item.id}&qty=9000`, {cookie});
  assert.equal(prediction.data.status, "estimated");
  assert.ok(prediction.data.expectedYieldPct > 90 && prediction.data.expectedYieldPct <= 100);

  // Three-way order / shipment / invoice profitability.
  const before = await ctx.api("/api/commercial/profitability", {cookie});
  assert.equal(before.status, 200, JSON.stringify(before.data));
  const matched = before.data.orders.find(row => row.orderCode === "SO-2026-001");
  assert.equal(matched.match.status, "matched");
  assert.equal(matched.complete, true);
  const overInvoiced = before.data.orders.find(row => row.orderCode === "SO-2026-003");
  assert.equal(overInvoiced.match.status, "over_invoiced");
  assert.ok(overInvoiced.match.flags.includes("over_invoiced"));
  assert.equal(before.data.unmatchedInvoices.length, 3);
  assert.equal(before.data.customers.length, 3);
  const croOrder = overInvoiced;
  assert.equal(croOrder.byproductCreditUnit, 10);
  assert.ok(croOrder.netUnitCost < croOrder.unitCost, "ائتمان الناتج الثانوي يخفض تكلفة الوحدة");

  const created = await ctx.api("/api/commercial/orders", {cookie, method: "POST", body: {
    customerId: ctx.db.prepare("SELECT id FROM customers WHERE code='CUS-GRP'").get().id,
    itemId: item.id, qtyOrdered: 1000, unitPrice: 300, dueDate: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    poRef: "PO-TEST-900"}});
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const orderId = created.data.id;
  const partial = await ctx.api(`/api/commercial/orders/${orderId}/shipments`, {cookie, method: "POST", body: {
    document: "SHP-TEST-1", qty: 600, invoiceDocument: "INV-TEST-1"}});
  assert.equal(partial.status, 200, JSON.stringify(partial.data));
  const invoiceInsert = (document, qty, revenue) => ctx.db.prepare(`INSERT INTO sales_invoices
    (id, document, item_id, customer_id, date, quantity, revenue, channel, is_return)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'جملة', 0)`).run(crypto.randomUUID(), document, item.id,
    ctx.db.prepare("SELECT id FROM customers WHERE code='CUS-GRP'").get().id,
    new Date().toISOString().slice(0, 10), qty, revenue);
  invoiceInsert("INV-TEST-1", 600, 180000);
  await ctx.api(`/api/commercial/orders/${orderId}/shipments`, {cookie, method: "POST", body: {
    document: "SHP-TEST-2", qty: 400, invoiceDocument: "INV-TEST-2"}});
  invoiceInsert("INV-TEST-2", 400, 120000);
  const afterOrders = await ctx.api("/api/commercial/profitability", {cookie});
  const newOrder = afterOrders.data.orders.find(row => row.id === orderId || row.orderId === orderId);
  assert.ok(newOrder, "الطلب الجديد يظهر في الربحية");
  assert.equal(newOrder.match.status, "matched");
  assert.equal(newOrder.invoicedQty, 1000);
  assert.ok(newOrder.margin > 0);

  // Capacity schedule must not overlap assignments on a line.
  const schedule = await ctx.api("/api/schedule?days=3", {cookie});
  assert.equal(schedule.status, 200, JSON.stringify(schedule.data));
  assert.ok(schedule.data.assignments.length > 0);
  for (const line of new Set(schedule.data.assignments.map(row => row.line))) {
    const slots = schedule.data.assignments.filter(row => row.line === line)
      .map(row => [Date.parse(row.startAt), Date.parse(row.endAt)]).sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < slots.length; index++) {
      assert.ok(slots[index][0] >= slots[index - 1][1], `تداخل في جدولة الخط ${line}`);
    }
  }
  const line = ctx.db.prepare("SELECT id, site_id FROM lines WHERE code='BISC-L1'").get();
  ctx.db.prepare(`INSERT INTO work_orders (id, code, plan_id, site_id, line_id, item_id, recipe_id,
    qty_planned, due_date, erp_status, status) VALUES (?, 'WO-CAP-1', NULL, ?, ?, ?, NULL, 1000000, ?, 'released', 'open')`)
    .run(crypto.randomUUID(), line.site_id, line.id, item.id, new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
  const stressed = await ctx.api("/api/schedule?days=2", {cookie});
  assert.equal(stressed.status, 200);
  assert.ok(stressed.data.totals.remainingUnits > 0 || stressed.data.lateOrders.length > 0,
    "الطلب الكبير يظهر نقص طاقة أو تأخرًا");

  // Predictive maintenance ranks observed risk and declares missing data.
  const forecast = await ctx.api("/api/maintenance/forecast", {cookie});
  assert.equal(forecast.status, 200, JSON.stringify(forecast.data));
  assert.equal(forecast.data.summary.total, 3);
  const oven3 = forecast.data.equipment.find(row => row.equipment === "EQ-OVEN-3");
  assert.equal(oven3.riskLevel, "high");
  assert.equal(oven3.evidence.openCorrective.code, "CM-0002");
  assert.ok(forecast.data.equipment.some(row => row.confidence === "low"));
});
