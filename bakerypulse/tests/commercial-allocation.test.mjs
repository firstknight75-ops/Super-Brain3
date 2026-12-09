import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

test("a shared invoice document is valued once and credit notes net order revenue", async t => {
  const ctx = await startTestServer("commercial-allocation");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");
  const item = ctx.db.prepare("SELECT id, code FROM items WHERE code='BISC-CHOC'").get();
  const customerId = randomUUID();
  ctx.db.prepare("INSERT INTO customers (id, code, name, channel) VALUES (?, 'CUS-ALLOC', 'عميل اختبار التوزيع', 'جملة')")
    .run(customerId);

  const createOrder = async (qty, unitPrice, dueDate) => {
    const response = await ctx.api("/api/commercial/orders", {cookie, method: "POST", body: {
      customerId, itemId: item.id, qtyOrdered: qty, unitPrice, dueDate}});
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data.id;
  };
  const ship = async (orderId, document, qty, invoiceDocument) => {
    const response = await ctx.api(`/api/commercial/orders/${orderId}/shipments`, {cookie, method: "POST",
      body: {document, qty, invoiceDocument}});
    assert.equal(response.status, 200, JSON.stringify(response.data));
  };
  const invoice = (document, quantity, revenue, isReturn = 0) => ctx.db.prepare(`INSERT INTO sales_invoices
    (id, document, item_id, customer_id, date, quantity, revenue, channel, is_return)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'جملة', ?)`).run(randomUUID(), document, item.id, customerId,
      day(0), quantity, revenue, isReturn);

  // One customer invoice document covers two orders of the same item.
  const first = await createOrder(600, 300, day(2));
  const second = await createOrder(400, 300, day(3));
  await ship(first, "SHP-ALLOC-A", 600, "INV-ALLOC-1");
  await ship(second, "SHP-ALLOC-B", 400, "INV-ALLOC-1");
  invoice("INV-ALLOC-1", 1000, 300000);

  // A third order ships 1000 while its invoice bills 1400.
  const third = await createOrder(1000, 300, day(3));
  await ship(third, "SHP-ALLOC-C", 1000, "INV-ALLOC-2");
  invoice("INV-ALLOC-2", 1400, 420000);

  // A credit note for the same customer and item inside the reporting window.
  invoice("RET-ALLOC-1", 100, 30000, 1);

  const view = await ctx.api("/api/commercial/profitability", {cookie});
  assert.equal(view.status, 200, JSON.stringify(view.data));
  const rows = view.data.orders.filter(row => row.customerId === customerId);
  assert.equal(rows.length, 3);
  const byId = new Map(rows.map(row => [row.orderId, row]));
  const a = byId.get(first), b = byId.get(second), c = byId.get(third);
  assert.ok(a && b && c);

  // The shared document is consumed in due-date order, once in total.
  assert.equal(a.attributedQty, 600);
  assert.equal(b.attributedQty, 400);
  assert.equal(a.invoicedQty, 600);
  assert.equal(b.invoicedQty, 400);
  assert.equal(a.revenue, 180000);
  assert.equal(b.revenue, 120000);
  assert.equal(a.match.status, "matched");
  assert.equal(b.match.status, "matched");
  const shared = Math.round((a.revenue + b.revenue) * 100) / 100;
  assert.equal(shared, 300000, "the shared invoice must not be counted twice");

  // Quantity the invoice billed but no shipment covered is never valued as revenue.
  assert.equal(c.attributedQty, 1000);
  assert.equal(c.invoicedQty, 1400);
  assert.equal(c.revenue, 300000);
  assert.equal(c.match.status, "over_invoiced");
  assert.ok(c.match.flags.includes("over_invoiced"));

  // The credit note reduces revenue once across the group without hiding the mismatch.
  const credited = Math.round(rows.reduce((sum, row) => sum + row.creditRevenue, 0) * 100) / 100;
  assert.equal(credited, 30000);
  const net = Math.round(rows.reduce((sum, row) => sum + row.netRevenue, 0) * 100) / 100;
  assert.equal(net, 570000);
  assert.ok(rows.every(row => row.netRevenue < row.revenue));
  assert.ok(rows.every(row => row.netInvoicedQty === row.invoicedQty - row.creditQty));
});
