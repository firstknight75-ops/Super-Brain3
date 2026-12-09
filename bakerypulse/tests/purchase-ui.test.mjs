import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {startTestServer} from "./helpers.mjs";

const root = resolve(import.meta.dirname, "..");

async function waitFor(check, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error(`${message}\n${globalThis.document?.body?.textContent?.slice(0, 1200) ?? ""}`);
}

function submit(selector) {
  const form = globalThis.document.querySelector(selector);
  assert.ok(form, `النموذج غير موجود: ${selector}`);
  form.dispatchEvent(new globalThis.window.Event("submit", {bubbles: true, cancelable: true}));
}

function day(offset) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

test("purchase screen phase 1 reads supplier_deliveries and shows requested/received/accepted/rejected/lateness/rejection rate", async t => {
  const ctx = await startTestServer("purchase-ui");
  t.after(async () => { await ctx.close(); });

  const supplier = ctx.db.prepare("SELECT * FROM suppliers WHERE code='SUP-MILL'").get();
  const item = ctx.db.prepare("SELECT * FROM items WHERE code='FLOUR'").get();
  const insert = (document, ordered, delivered, accepted, rejected, due, received) => ctx.db.prepare(`INSERT INTO supplier_deliveries
    (id, supplier_id, item_id, document, due_date, received_at, ordered, delivered, accepted, rejected)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(), supplier.id, item.id, document,
    day(due), received === null ? null : `${day(received)}T09:00:00.000Z`,
    ordered, delivered, accepted, rejected);
  insert("DEL-UI-OK", 100, 100, 100, 0, -2, -2);
  insert("DEL-UI-LATE", 100, 100, 80, 20, -10, -7);
  insert("DEL-UI-SHORT", 100, 60, 60, 0, -5, -5);
  insert("DEL-UI-QUALITY", 100, 100, 90, 10, -6, -6);
  insert("DEL-UI-PENDING", 50, 0, 0, 0, -3, null);

  const dom = new JSDOM(await readFile(resolve(root, "public/index.html"), "utf8"), {
    url: ctx.base + "/", pretendToBeVisual: true,
  });
  const {window} = dom;
  window.scrollTo = () => {};
  const realFetch = globalThis.fetch;
  let cookie = "";
  const fetchWithCookies = async (input, init = {}) => {
    const url = typeof input === "string" && input.startsWith("/") ? ctx.base + input : input;
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    const response = await realFetch(url, {...init, headers});
    const set = response.headers.getSetCookie?.() ?? [];
    if (set.length) cookie = set[0].split(";")[0];
    return response;
  };
  Object.assign(globalThis, {
    window, document: window.document, location: window.location, localStorage: window.localStorage,
    CustomEvent: window.CustomEvent, HashChangeEvent: window.HashChangeEvent, Event: window.Event,
    FormData: window.FormData, HTMLElement: window.HTMLElement, Node: window.Node, fetch: fetchWithCookies,
  });
  window.fetch = fetchWithCookies;

  await import(pathToFileURL(resolve(root, "public/app.js")).href + "?ui-test=" + Date.now());
  await waitFor(() => document.getElementById("login-form"), "نموذج الدخول لم يُرسم");
  document.getElementById("login-username").value = "gm";
  document.getElementById("login-password").value = "BakeryPulse!1";
  submit("#login-form");
  await waitFor(() => document.querySelectorAll("#nav a").length > 0, "الدخول لم يكتمل");

  location.hash = "#/purchasing?from=2000-01-01&to=2099-12-31";
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.body.textContent.includes("المرحلة الأولى"), "صفحة مطابقة الشراء لم تُرسم", 20000);

  const text = () => document.body.textContent;
  assert.match(text(), /المرحلة الأولى/);
  assert.match(text(), /supplier_deliveries/);
  assert.match(text(), /نسبة الرفض/);
  assert.match(text(), /التأخر/);

  const followup = document.querySelector("#purchase-followup-hint");
  assert.ok(followup, "follow-up hint missing");
  // The hint splits the flagged rows into non-overlapping reasons, and the parts add up
  // to the flagged total: 7 seeded rows plus the 4 rows inserted above.
  assert.match(followup.textContent, /متأخر/);
  assert.match(followup.textContent, /رفض جودة/);
  assert.match(followup.textContent, /نقص استلام/);
  assert.match(followup.textContent, /غير مستلم/);
  const hintCounts = [...followup.textContent.matchAll(/[٠-٩]+/g)].map(match =>
    Number(match[0].replace(/[٠-٩]/g, digit => "٠١٢٣٤٥٦٧٨٩".indexOf(digit))));
  assert.equal(hintCounts.length, 4);
  assert.equal(hintCounts.reduce((sum, value) => sum + value, 0), 11);

  assert.ok(document.querySelector("th.purchase-doc"));
  assert.ok(document.querySelector("td.purchase-doc"));
  assert.ok(document.querySelector("th.purchase-late"));
  assert.ok(document.querySelector("td.purchase-late"));

  const rowFor = doc => [...document.querySelectorAll("main table tbody tr")].find(r => r.textContent.includes(doc));
  const lateRow = rowFor("DEL-UI-LATE");
  assert.ok(lateRow, "late row missing");
  assert.match(lateRow.textContent, /رفض جودة/);
  assert.match(lateRow.textContent, /٢٠/);
  assert.match(lateRow.textContent, /وصل متأخر/);

  const pendingRow = rowFor("DEL-UI-PENDING");
  assert.ok(pendingRow, "pending row missing");
  assert.match(pendingRow.textContent, /لم يُستلم بعد/);
  assert.match(pendingRow.textContent, /متأخر/);

  const shortRow = rowFor("DEL-UI-SHORT");
  assert.ok(shortRow, "short row missing");
  assert.match(shortRow.textContent, /نقص استلام/);

  const qualityRow = rowFor("DEL-UI-QUALITY");
  assert.ok(qualityRow, "quality row missing");
  assert.match(qualityRow.textContent, /رفض جودة/);

  const cleanRow = rowFor("DEL-UI-OK");
  assert.ok(cleanRow, "clean row missing");
  assert.match(cleanRow.textContent, /سليم/);

  assert.doesNotMatch(text(), /فاتورة/);
  assert.doesNotMatch(text(), /فرق سعر/);

  // filter by due-date window
  const fromInput = document.querySelector("#purchase-from");
  const toInput = document.querySelector("#purchase-to");
  assert.equal(fromInput.type, "text");
  assert.match(fromInput.value, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(fromInput.getAttribute("placeholder"), /YYYY-MM-DD/);
  assert.match(fromInput.getAttribute("aria-label"), /YYYY-MM-DD/);
  assert.match(document.body.textContent, /ISO \(YYYY-MM-DD\)/);
  fromInput.value = day(10);
  toInput.value = day(20);
  document.querySelector("#purchase-apply").click();
  await new Promise(resolve => setTimeout(resolve, 500));
  await waitFor(() => document.body.textContent.includes("المرحلة الأولى"), "صفحة مطابقة الشراء لم تُرسم", 20000);
  assert.equal(location.hash, `#/purchasing?from=${day(10)}&to=${day(20)}`);
  assert.doesNotMatch(document.body.textContent, /DEL-UI-OK/);
});
