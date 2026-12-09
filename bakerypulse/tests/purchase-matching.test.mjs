import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

test("purchase order, receipt and supplier invoice match line by line, apart from sales", async t => {
  const ctx = await startTestServer("purchase-matching");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");
  const supplier = ctx.db.prepare("SELECT id, code FROM suppliers WHERE code='SUP-MILL'").get();
  const item = ctx.db.prepare("SELECT id, code FROM items WHERE code='FLOUR'").get();

  // ERP owns purchase orders and supplier invoices. BakeryPulse exposes no write route for
  // them, so the test seeds the local copy directly and only exercises the read-side match.
  const order = ({code, orderedQty, unitPrice, currency = "IQD"}) => ctx.db.prepare(`INSERT INTO purchase_orders
    (id, code, supplier_id, item_id, ordered_qty, unit_price, currency, due_date, po_date, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
    .run(randomUUID(), code, supplier.id, item.id, orderedQty, unitPrice, currency, day(5), day(-1), new Date().toISOString());
  const invoice = ({document, poCode, quantity, amount, currency = "IQD", creditNote = false}) =>
    ctx.db.prepare(`INSERT INTO supplier_invoices
      (id, document, po_code, supplier_id, item_id, date, quantity, amount, currency, is_credit_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), document, poCode, supplier.id, item.id, day(3), quantity, amount, currency, creditNote ? 1 : 0);
  const receive = (code, delivered, accepted, rejected = 0) => ctx.db.prepare(`INSERT INTO supplier_deliveries
    (id, supplier_id, item_id, document, due_date, received_at, ordered, delivered, accepted, rejected)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), supplier.id, item.id, code, day(4),
    `${day(4)}T09:00:00.000Z`, delivered, delivered, accepted, rejected);
  const board = async () => {
    const response = await ctx.api(`/api/commercial/purchase?from=${day(-30)}&to=${day(10)}`, {cookie});
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  const line = (data, code) => data.lines.find(row => row.code === code);

  // No write path: ERP remains the only source of purchase orders and supplier invoices.
  for (const route of ["/api/commercial/purchase-orders", "/api/commercial/supplier-invoices"]) {
    const response = await ctx.api(route, {cookie, method: "POST", body: {}});
    assert.equal(response.status, 404, `${route} يجب أن يبقى مغلقًا`);
  }

  // Ordered but never received: acceptance is blocked before any document exists.
  order({code: "PO-T-1", orderedQty: 1000, unitPrice: 500});
  let view = await board();
  assert.equal(line(view, "PO-T-1").state, "missing_receipt");
  assert.equal(line(view, "PO-T-1").acceptance.blocked, true);
  assert.ok(line(view, "PO-T-1").flags.includes("missing_receipt"));

  // Partial receipt with no supplier invoice.
  receive("PO-T-1", 600, 600);
  view = await board();
  assert.equal(line(view, "PO-T-1").receivedQty, 600);
  assert.equal(line(view, "PO-T-1").state, "short_delivered");
  assert.ok(line(view, "PO-T-1").flags.includes("missing_invoice"));

  // Invoicing only the received quantity still leaves the order short.
  invoice({document: "SINV-T-1", poCode: "PO-T-1", quantity: 600, amount: 300000});
  view = await board();
  assert.equal(line(view, "PO-T-1").invoiceQty, 600);
  assert.ok(line(view, "PO-T-1").flags.includes("short_delivered"));
  assert.equal(line(view, "PO-T-1").acceptance.blocked, true);

  // A fully matched order has no blocking flag; a credit note nets the value only.
  order({code: "PO-T-2", orderedQty: 500, unitPrice: 400});
  receive("PO-T-2", 500, 500);
  invoice({document: "SINV-T-2", poCode: "PO-T-2", quantity: 500, amount: 200000});
  invoice({document: "SINV-T-2-CN", poCode: "PO-T-2", quantity: 20, amount: 8000, creditNote: true});
  view = await board();
  const matched = line(view, "PO-T-2");
  assert.equal(matched.state, "matched");
  assert.equal(matched.acceptance.blocked, false);
  const matchedValues = matched.invoiceValues.find(row => row.currency === "IQD");
  assert.equal(matchedValues.invoiceValue, 200000);
  assert.equal(matchedValues.creditValue, 8000);
  assert.equal(matchedValues.netInvoiceValue, 192000);
  assert.equal(matchedValues.orderCurrency, true);
  assert.ok(!("netInvoiceValue" in matched), "order must not carry one mixed net value");
  assert.equal(matched.creditQty, 20);

  // Over-invoiced, price variance and currency mismatch each stay blocked.
  order({code: "PO-T-3", orderedQty: 100, unitPrice: 1000});
  receive("PO-T-3", 100, 100);
  invoice({document: "SINV-T-3", poCode: "PO-T-3", quantity: 120, amount: 120000});
  order({code: "PO-T-4", orderedQty: 100, unitPrice: 1000});
  receive("PO-T-4", 100, 100);
  invoice({document: "SINV-T-4", poCode: "PO-T-4", quantity: 100, amount: 110000});
  order({code: "PO-T-5", orderedQty: 100, unitPrice: 1000});
  receive("PO-T-5", 100, 100);
  invoice({document: "SINV-T-5", poCode: "PO-T-5", quantity: 100, amount: 100000, currency: "USD"});
  view = await board();
  assert.equal(line(view, "PO-T-3").state, "over_invoiced");
  assert.equal(line(view, "PO-T-4").state, "price_variance");
  assert.equal(line(view, "PO-T-4").priceVariance[0].variancePct, 10);
  assert.equal(line(view, "PO-T-5").state, "currency_mismatch");
  assert.ok(line(view, "PO-T-5").currencies.includes("USD"));
  for (const code of ["PO-T-3", "PO-T-4", "PO-T-5"])
    assert.equal(line(view, code).acceptance.blocked, true, `${code} must stay blocked`);

  // Each invoice line carries the order price and currency beside its own price and currency.
  const usdLine = view.invoiceLines.find(row => row.document === "SINV-T-5");
  assert.ok(usdLine, "invoice line missing from the flat list");
  assert.equal(usdLine.currency, "USD");
  assert.equal(usdLine.poCurrency, "IQD");
  assert.equal(usdLine.currencyMatches, false);
  assert.equal(usdLine.poUnitPrice, 1000);
  assert.equal(usdLine.unitPrice, 1000);
  assert.equal(line(view, "PO-T-5").priceVariance[0].currency, "USD");
  // An invoice in another currency stays in its own currency on the order line.
  const mixed = line(view, "PO-T-5");
  assert.equal(mixed.invoiceValues.length, 1);
  assert.equal(mixed.invoiceValues[0].currency, "USD");
  assert.equal(mixed.invoiceValues[0].netInvoiceValue, 100000);
  assert.equal(mixed.invoiceValues[0].orderCurrency, false);

  // Money totals are grouped by currency; there is no mixed grand total.
  const bucket = currency => view.totalsByCurrency.find(row => row.currency === currency);
  const invoiceTotal = currency => view.invoiceLines
    .filter(row => row.currency === currency && !row.creditNote)
    .reduce((sum, row) => sum + row.amount, 0);
  assert.equal(bucket("USD").invoiceValue, invoiceTotal("USD"));
  assert.equal(bucket("IQD").invoiceValue, invoiceTotal("IQD"));
  assert.ok(bucket("USD").invoiceValue > 0);
  assert.ok(!view.totals.invoiceValue, "mixed invoice total must not exist");
  // A bucket keeps its own order-versus-invoice difference, so an invoice in another
  // currency is counted once, in its own bucket, and marked as foreign there.
  const foreignInvoiceTotal = currency => view.invoiceLines
    .filter(row => row.currency === currency && row.poCurrency !== currency)
    .reduce((sum, row) => sum + Math.abs(row.amount), 0);
  const sameCurrencyNet = currency => view.invoiceLines
    .filter(row => row.currency === currency && row.poCurrency === currency)
    .reduce((sum, row) => sum + (row.creditNote ? -row.amount : row.amount), 0);
  for (const currency of ["IQD", "USD"]) {
    const row = bucket(currency);
    assert.equal(row.foreignInvoiceValue, foreignInvoiceTotal(currency), `${currency} foreign invoice value`);
    assert.equal(row.sameCurrencyNetValue, sameCurrencyNet(currency), `${currency} same-currency net`);
    assert.equal(row.difference, row.orders ? row.sameCurrencyNetValue - row.orderedValue : null,
      `${currency} difference must compare one currency only`);
  }
  assert.ok(bucket("USD").foreignInvoiceValue >= 100000, "USD invoice on the IQD order must be marked foreign");
  assert.equal(bucket("IQD").foreignInvoiceValue, 0);

  // A supplier invoice with no matching purchase order is surfaced, never matched.
  ctx.db.prepare(`INSERT INTO supplier_invoices
    (id, document, po_code, supplier_id, item_id, date, quantity, amount, currency, is_credit_note)
    VALUES (?, 'SINV-ORPHAN', 'PO-NONE', ?, ?, ?, 10, 5000, 'IQD', 0)`)
    .run(randomUUID(), supplier.id, item.id, day(0));
  view = await board();
  assert.ok(view.unmatchedInvoices.some(row => row.document === "SINV-ORPHAN"));

  // The buy-side board is separate from the sales three-way match.
  const sales = await ctx.api("/api/commercial/profitability", {cookie});
  assert.equal(sales.status, 200);
  assert.ok(sales.data.orders.some(row => row.orderCode.startsWith("SO-")));
  assert.ok(!view.lines.some(row => row.code.startsWith("SO-")));
  assert.ok(!view.totals.orders || view.totals.orders === view.lines.length);
});
