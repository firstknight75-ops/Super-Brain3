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

// Reject Latin digits in visible screen text, except inside identifiers and dates.
function assertArabicDigitsOnly(text, label) {
  const stripped = String(text || "")
    .replace(/\d{4}-\d{2}-\d{2}/g, "")
    .replace(/\d{2}\/\d{2}\/\d{4}/g, "")
    .replace(/[A-Za-z][A-Za-z0-9-]*\d[A-Za-z0-9-]*/g, "");
  const latin = stripped.match(/[0-9]/g);
  assert.equal(latin, null, `${label}: أرقام لاتينية خارج المعرّفات والتواريخ: ${latin ? latin.join("") : ""}`);
}

test("شاشات الجدولة والربحية وSPC والدفعة الذهبية وتنبؤ الصيانة تعمل بالعربية RTL", async t => {
  const ctx = await startTestServer("insights-ui");
  t.after(async () => { await ctx.close(); });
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

  await import(pathToFileURL(resolve(root, "public/app.js")).href + "?insights-ui=" + Date.now());
  assert.equal(document.documentElement.dir, "rtl");
  assert.equal(document.documentElement.lang, "ar");
  await waitFor(() => document.getElementById("login-form"), "نموذج الدخول");
  document.getElementById("login-username").value = "gm";
  document.getElementById("login-password").value = "BakeryPulse!1";
  submit("#login-form");
  await waitFor(() => document.querySelectorAll("#nav a").length >= 15, "لم تظهر شاشات التحليلات في التنقل");

  const navigate = async (route, selector, message) => {
    location.hash = `#/${route}`;
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    await waitFor(() => document.querySelector(selector), message);
  };

  // Scheduling: render, then change the horizon.
  await navigate("schedule", "#schedule-days", "شاشة الجدولة لم تُرسم");
  assert.match(document.body.textContent, /الجدولة محدودة الطاقة/);
  console.log("SCHED_WINDOW_TEXT:", document.body.textContent.match(/نوافذ الورديات[^\n]*/)?.[0]);
  assert.ok(document.querySelector(".table-wrap"), "جدول مهام الجدولة");
  const days = document.getElementById("schedule-days");
  days.value = "3";
  days.dispatchEvent(new window.Event("change", {bubbles: true}));
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.getElementById("schedule-days")?.value === "3" && location.hash.includes("days=3"),
    "تغيير أفق الجدولة لم يُطبق");
  assertArabicDigitsOnly(document.querySelector("main")?.textContent, "الجدولة");
  assert.doesNotMatch(document.body.textContent, /نوافذ الورديات:\s*—/, "نوافذ الورديات لا تظهر فارغة");

  // Profitability: render the three-way view and apply a date filter.
  await navigate("profitability", "#profit-from", "شاشة الربحية لم تُرسم");
  assert.match(document.body.textContent, /ربحية الطلبات والعملاء/);
  assert.match(document.body.textContent, /SO-2026-001/);
  assert.match(document.body.textContent, /فاتورة تتجاوز الشحنة/);
  document.getElementById("profit-from").value = new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Baghdad"}).format(new Date());
  document.getElementById("profit-apply").click();
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => location.hash.includes("profitability?from="), "تطبيق مدى الربحية لم يُحدّث المسار");
  assertArabicDigitsOnly(document.querySelector("main")?.textContent, "الربحية");

  // SPC: chart renders and a new sample is recorded through the modal.
  await navigate("spc", "#spc-sample", "شاشة SPC لم تُرسم");
  assert.match(document.body.textContent, /ضبط العمليات الإحصائي/);
  assert.ok(document.querySelector(".spc-chart svg"), "مخطط SPC");
  const spcSvg = document.querySelector(".spc-chart svg");
  assert.equal(spcSvg.getAttribute("preserveAspectRatio"), "xMidYMid meet", "مخطط SPC يتسع بنسبة ثابتة");
  assert.equal(spcSvg.querySelectorAll("ellipse").length, 0, "نقاط SPC دوائر لا أشكال مشوهة");
  const spcLabels = [...spcSvg.querySelectorAll(".spc-label")];
  assert.ok(spcLabels.length >= 3, "تسميات حدود SPC");
  assert.match(spcLabels[0].textContent, /[\u0600-\u06FF]/, "تسمية عربية داخل SVG");
  assert.match(spcLabels[0].textContent, /[0-9\u0660-\u0669]/, "رقم داخل تسمية SPC");
  const labelYs = spcLabels.map(node => Number(node.getAttribute("y")));
  assert.ok(labelYs.every((value, index) => index === 0 || value - labelYs[index - 1] >= 12.5),
    "تسميات SPC غير متراكبة");
  assert.ok(spcLabels.every(node => Number(node.getAttribute("x")) > 588), "تسميات SPC في هوامش المخطط");
  const before = ctx.db.prepare("SELECT COUNT(*) AS n FROM spc_samples").get().n;
  document.getElementById("spc-sample").click();
  await waitFor(() => document.getElementById("modal-form"), "نموذج عينة SPC");
  document.querySelector('#modal-form [name="value"]').value = "40.2";
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج العينة لم يُغلق");
  await waitFor(() => ctx.db.prepare("SELECT COUNT(*) AS n FROM spc_samples").get().n === before + 1,
    "عينة SPC لم تُحفظ");
  await waitFor(() => document.getElementById("toast-root").textContent.includes("سُجلت عينة SPC"),
    "تأكيد حفظ عينة SPC");
  assertArabicDigitsOnly(document.querySelector("main")?.textContent, "SPC");

  // Golden batch: view the seeded reference and switch to an item without one.
  await navigate("golden", "#golden-item", "شاشة الدفعة الذهبية لم تُرسم");
  assert.match(document.body.textContent, /الدفعة الذهبية وتوقع العائد/);
  assert.match(document.body.textContent, /٩٦|96/);
  const cro = ctx.db.prepare("SELECT id FROM items WHERE code='CRO-BUT'").get();
  const goldenSelect = document.getElementById("golden-item");
  goldenSelect.value = cro.id;
  goldenSelect.dispatchEvent(new window.Event("change", {bubbles: true}));
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.body.textContent.includes("لا دفعة ذهبية معتمدة"),
    "اختيار صنف بلا دفعة ذهبية لم يُطبق");
  assertArabicDigitsOnly(document.querySelector("main")?.textContent, "الدفعة الذهبية");

  // Predictive maintenance: ranking renders and the window filter changes.
  await navigate("forecast", "#forecast-days", "شاشة تنبؤ الصيانة لم تُرسم");
  assert.match(document.body.textContent, /الصيانة التنبؤية/);
  assert.match(document.body.textContent, /EQ-OVEN-3/);
  assert.match(document.body.textContent, /مرتفع/);
  // Numbers on the analysis screens use Arabic-Indic digits, like the rest of the UI.
  assert.match(document.body.textContent, /درجة نسبية ٠–١٠٠/);
  assert.match(document.body.textContent, /أعطال [٠-٩]+ · توقف/, "أرقام الأدلة بالأرقام العربية");
  assert.match(document.body.textContent, /خلال [٠-٩]+ يومًا/);
  const riskScores = [...document.querySelectorAll("main table tbody tr td:nth-child(4) strong")].map(node => node.textContent.trim());
  assert.ok(riskScores.length && riskScores.every(value => /^[٠-٩٫]+$/.test(value)), `درجات المخاطر عربية: ${riskScores.join("|")}`);
  const windowSelect = document.getElementById("forecast-days");
  windowSelect.value = "30";
  windowSelect.dispatchEvent(new window.Event("change", {bubbles: true}));
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.getElementById("forecast-days")?.value === "30" && location.hash.includes("days=30"),
    "تغيير نافذة التنبؤ لم يُطبق");
  assertArabicDigitsOnly(document.querySelector("main")?.textContent, "تنبؤ الصيانة");

  window.close();
});
