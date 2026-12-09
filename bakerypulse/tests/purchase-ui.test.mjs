import { strict as assert } from "node:assert";
import test from "node:test";
import { JSDOM } from "jsdom";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const purchasingSource = fs.readFileSync(path.join(__dirname, "../public/purchasing.js"), "utf8");

function domWithStore() {
  const dom = new JSDOM("<div id='target'></div>", {url: "http://localhost/purchasing?from=2026-10-01&to=2026-11-01"});
  const {window} = dom;
  window.store = {query: new Map([["from", "2026-10-01"], ["to", "2026-11-01"]])};
  window.api = async () => ({
    from: "2026-10-01", to: "2026-11-01",
    lines: [
      {document: "GR-1", supplier: "Acme", item: "Flour", uom: "kg", dueDate: "2026-10-10", receivedDate: "2026-10-12",
        ordered: 100, delivered: 90, accepted: 85, rejected: 5, lateDays: 2, received: true,
        flags: ["short_delivered", "quality_rejection", "late_receipt"],
        acceptance: {blocked: true, reasons: ["short_delivered", "quality_rejection", "late_receipt"]}, rejectionPct: 5.56},
      {document: "GR-2", supplier: "Beta", item: "Sugar", uom: "kg", dueDate: "2026-10-15", receivedDate: null,
        ordered: 50, delivered: 0, accepted: 0, rejected: 0, lateDays: 5, received: false,
        flags: ["not_received", "overdue"], acceptance: {blocked: true, reasons: ["not_received", "overdue"]}, rejectionPct: null},
    ],
    totals: {deliveries: 2, ordered: 150, delivered: 90, accepted: 85, rejected: 5,
      late: 2, pending: 1, flagged: 2, fillRatePct: 60, rejectionPct: 5.56},
    policy: "phase 1 policy",
  });
  window.go = () => {};
  window.toast = () => {};
  window.esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
  window.integer = value => Number(value ?? 0).toLocaleString("en-US");
  window.decimal = value => Number(value ?? 0).toFixed(2);
  window.badge = (tone, label) => `<span class="badge ${tone}">${label}</span>`;
  window.empty = value => `<div class="empty">${value}</div>`;
  window.pageHeader = (title, subtitle) => `<h1>${title}</h1><p>${subtitle}</p>`;
  window.shortDay = value => value ? String(value).slice(5) : "—";
  window.uomLabel = value => value;
  return dom;
}

test("purchase screen phase 1 renders supplier_deliveries receipt KPIs and table", async () => {
  const dom = domWithStore();
  const {window} = dom;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(purchasingSource).toString("base64")}`;
  const {renderPurchasing} = await import(moduleUrl);
  const target = window.document.getElementById("target");
  await renderPurchasing(target);
  const html = target.innerHTML;
  assert.match(html, /مطابقة الشراء — المرحلة الأولى/);
  assert.match(html, /supplier_deliveries/);
  assert.match(html, /GR-1/);
  assert.match(html, /GR-2/);
  assert.match(html, /المطلوب/);
  assert.match(html, /المستلم/);
  assert.match(html, /المقبول/);
  assert.match(html, /المرفوض/);
  assert.match(html, /نسبة الرفض/);
  assert.match(html, /التأخر/);
  assert.match(html, /5\.56%/);
});

test("purchase screen phase 1 keeps sample invoice fields out of the DOM", async () => {
  const dom = domWithStore();
  const {window} = dom;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(purchasingSource).toString("base64")}`;
  const {renderPurchasing} = await import(moduleUrl);
  const target = window.document.getElementById("target");
  await renderPurchasing(target);
  const html = target.innerHTML;
  assert.doesNotMatch(html, /purchase_orders/i);
  assert.doesNotMatch(html, /supplier_invoices/i);
  assert.doesNotMatch(html, /currency/i);
  assert.doesNotMatch(html, /unit price/i);
});
