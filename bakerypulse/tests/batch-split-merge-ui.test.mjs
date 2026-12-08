import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {startTestServer} from "./helpers.mjs";

const root = resolve(import.meta.dirname, "..");

async function waitFor(check, message, timeout = 20_000) {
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

const field = name => globalThis.document.querySelector(`#modal-form [name="${name}"]`);

test("واجهة تقسيم ودمج الدفعات من صفحة الدفعة تعمل بالعربية RTL عبر /split و/merge", async t => {
  const ctx = await startTestServer("batch-split-merge-ui");
  t.after(async () => { await ctx.close(); });

  // Seed a prepared batch straight through the API, then drive the UI.
  const {cookie: apiCookie} = await ctx.login("gm");
  const plan = await ctx.api("/api/plan", {cookie: apiCookie});
  const order = plan.data.orders.find(row => row.item_code === "BISC-CHOC");
  assert.ok(order, "أمر بسكويت في خطة الاختبار");
  const created = await ctx.api("/api/batches", {cookie: apiCookie, method: "POST", body: {
    workOrderId: order.id, plannedQty: 1000, overrideReason: "اختبار واجهة التقسيم والدمج",
  }});
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const batch = created.data;

  // A prepared batch on the same work order but a different shift is not an
  // eligible merge candidate; the server rejects it with 409.
  const bootstrap = await ctx.api("/api/bootstrap", {cookie: apiCookie});
  assert.equal(bootstrap.status, 200);
  const otherShift = bootstrap.data.shifts.find(shift => shift.id !== batch.shift_id);
  assert.ok(otherShift, "وردية مختلفة لاختبار عدم الأهلية");
  const ineligible = await ctx.api("/api/batches", {cookie: apiCookie, method: "POST", body: {
    workOrderId: order.id, plannedQty: 100, shiftId: otherShift.id,
    overrideReason: "اختبار استبعاد دفعة غير مؤهلة للدمج",
  }});
  assert.equal(ineligible.status, 200, JSON.stringify(ineligible.data));

  const dom = new JSDOM(await readFile(resolve(root, "public/index.html"), "utf8"), {
    url: ctx.base + "/", pretendToBeVisual: true,
  });
  const {window} = dom;
  window.scrollTo = () => {};
  Object.assign(globalThis, {
    window, document: window.document, location: window.location, localStorage: window.localStorage,
    CustomEvent: window.CustomEvent, HashChangeEvent: window.HashChangeEvent, Event: window.Event,
    FormData: window.FormData, HTMLElement: window.HTMLElement, Node: window.Node,
  });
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
  globalThis.fetch = fetchWithCookies;
  window.fetch = fetchWithCookies;

  await import(pathToFileURL(resolve(root, "public/app.js")).href + "?split-merge-ui=" + Date.now());
  assert.equal(document.documentElement.dir, "rtl");
  assert.equal(document.documentElement.lang, "ar");
  await waitFor(() => document.getElementById("login-form"), "نموذج الدخول");
  document.getElementById("login-username").value = "gm";
  document.getElementById("login-password").value = "BakeryPulse!1";
  submit("#login-form");
  await waitFor(() => document.querySelectorAll("#nav a").length >= 15, "لم يظهر التنقل بعد الدخول");

  location.hash = `#/batches/${batch.id}`;
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.getElementById("split-batch"), "بطاقة تقسيم ودمج الدفعات لم تُرسم");
  assert.match(document.body.textContent, /تقسيم ودمج الدفعات/);

  // Split into 400 + 300 + 300 through the Arabic modal.
  document.getElementById("split-batch").click();
  await waitFor(() => field("qty1"), "نموذج التقسيم لم يُفتح");
  assert.equal(field("qty1").value, "1000", "الجزء الأول يبدأ بالكمية المخططة كاملة");
  field("qty1").value = "400";
  document.getElementById("split-add").click();
  assert.ok(field("qty3"), "إضافة جزء ثالث في نموذج التقسيم");
  field("qty2").value = "300";
  field("qty3").value = "300";
  field("qty2").dispatchEvent(new window.Event("input", {bubbles: true}));
  assert.match(document.getElementById("split-sum").textContent, /مطابق/, "مؤشر مجموع الأجزاء");
  field("reason").value = "توزيع على ثلاث دفعات قبل التشغيل";
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج التقسيم لم يُغلق");
  await waitFor(() => document.body.textContent.includes("-S1"), "الأجزاء الجديدة لم تظهر في صفحة الدفعة");
  await waitFor(() => document.body.textContent.includes("الكميات متوازنة"), "توازن الكميات لم يُعرض");

  const lineage = await ctx.api(`/api/batches/${batch.id}/lineage`, {cookie: apiCookie});
  assert.equal(lineage.status, 200);
  assert.equal(lineage.data.nodes.length, 3);
  assert.equal(lineage.data.balanced, true);
  const child = lineage.data.nodes.find(node => node.id !== batch.id);
  assert.ok(child, "جزء جديد من التقسيم");

  const rejectedMerge = await ctx.api("/api/batches/merge", {cookie: apiCookie, method: "POST", body: {
    batchIds: [batch.id, ineligible.data.id], targetId: batch.id, reason: "محاولة دمج غير مؤهل",
  }});
  assert.equal(rejectedMerge.status, 409, "الخادم يرفض دمج دفعة على وردية مختلفة");

  // Merge that child back into the current batch through the second modal.
  document.getElementById("merge-batch").click();
  await waitFor(() => document.querySelector('#modal-form input[type="checkbox"]'), "نموذج الدمج لم يُفتح");
  const pick = document.querySelector(`#modal-form input[type="checkbox"][value="${child.id}"]`);
  assert.ok(pick, "الجزء المتاح للدمج معروض في النموذج");
  const ineligiblePick = document.querySelector(`#modal-form input[type="checkbox"][value="${ineligible.data.id}"]`);
  assert.equal(ineligiblePick, null, "الدفعة غير المؤهلة غير معروضة في نموذج الدمج");
  pick.click();
  assert.equal(field("targetId").value, batch.id, "الدفعة الحالية هدف الدمج افتراضيًا");
  field("reason").value = "توحيد الجزء قبل بدء التشغيل";
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج الدمج لم يُغلق");
  await waitFor(() => document.getElementById("toast-root").textContent.includes("دُمجت"),
    "تأكيد تنفيذ الدمج");

  const merged = await ctx.api(`/api/batches/${batch.id}`, {cookie: apiCookie});
  assert.equal(Number(merged.data.planned_qty), 700, "الكمية الهدف بعد الدمج");
  const source = ctx.db.prepare("SELECT status FROM batches WHERE id=?").get(child.id);
  assert.equal(source.status, "merged");
  await waitFor(() => document.body.textContent.includes("مدموجة"), "حالة الدفعة المدموجة لم تظهر");
  assert.match(document.body.textContent, /الكمية المخططة/);
});
