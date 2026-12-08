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

function fill(name, value) {
  const input = globalThis.document.querySelector(`#modal-form [name="${name}"]`);
  assert.ok(input, `الحقل غير موجود: ${name}`);
  input.value = value;
}

test("واجهة CCP العربية RTL: إدخال فحص، حالات غائب/متجاوز، تحقق، ومسح باركود", async t => {
  const ctx = await startTestServer("ccp-ui");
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

  // Same-origin fetch with a cookie jar, because Node's fetch does not keep cookies.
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

  const batch = ctx.db.prepare(`SELECT b.* FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
    WHERE b.status='running' AND wo.item_id=(SELECT id FROM items WHERE code='BISC-CHOC') LIMIT 1`).get();
  assert.ok(batch);
  ctx.db.prepare("UPDATE batches SET started_at=? WHERE id=?")
    .run(new Date(Date.now() - 2 * 3_600_000).toISOString(), batch.id);
  // Remove the seeded demo reading so the UI starts from the missing-check state.
  ctx.db.prepare("DELETE FROM ccp_checks WHERE batch_id=?").run(batch.id);
  const itemId = ctx.db.prepare("SELECT item_id FROM work_orders WHERE id=?").get(batch.work_order_id).item_id;
  const plan = ctx.db.prepare("SELECT * FROM ccp_plans WHERE item_id=? AND active=1").get(itemId);
  assert.ok(plan, "خطة CCP مفعّلة");

  await import(pathToFileURL(resolve(root, "public/app.js")).href + "?ui-test=" + Date.now());
  assert.equal(document.documentElement.dir, "rtl");
  assert.equal(document.documentElement.lang, "ar");

  await waitFor(() => document.getElementById("login-form"), "نموذج الدخول لم يُرسم");
  document.getElementById("login-username").value = "quality.lead";
  document.getElementById("login-password").value = "BakeryPulse!1";
  submit("#login-form");
  await waitFor(() => document.querySelectorAll("#nav a").length > 0, "الدخول لم يكتمل");

  location.hash = `#/batches/${batch.id}`;
  window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  await waitFor(() => document.getElementById("batch-panel"), "صفحة الدفعة لم تُرسم");
  const probe = await fetchWithCookies(`/api/batches/${batch.id}/ccp`);
  assert.equal(probe.status, 200, await probe.clone().text());
  document.querySelector('button[data-tab="quality"]').click();
  await waitFor(() => document.getElementById("add-ccp"), "لوحة CCP لم تُرسم");

  const cardText = () => {
    const card = [...document.querySelectorAll(".card")].find(node => node.textContent.includes("مراقبة CCP"));
    return card?.textContent ?? "";
  };
  const scanInput = document.getElementById("scan-code");
  assert.ok(scanInput, "حقل المسح موجود في الشريط العلوي");
  assert.match(scanInput.getAttribute("placeholder"), /باركود/);

  await waitFor(() => cardText().includes("فحص غائب"), "حالة الفحص الغائب غير معروضة");
  assert.match(cardText(), /الإفراج موقوف/);

  document.getElementById("add-ccp").click();
  await waitFor(() => document.getElementById("modal-form"), "نموذج فحص CCP لم يُفتح");
  fill("value", "170");
  fill("evidenceRef", "CCP-UI-PASS");
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج الفحص لم يُغلق");
  await waitFor(() => ctx.db.prepare("SELECT 1 AS ok FROM ccp_checks WHERE batch_id=? AND verdict='pass'").get(batch.id),
    "فحص CCP الناجح لم يُحفظ");
  const saved = ctx.db.prepare("SELECT unit FROM ccp_checks WHERE batch_id=? AND verdict='pass'").get(batch.id);
  assert.equal(saved.unit, plan.unit, "الوحدة من الخطة محفوظة");
  await waitFor(() => cardText().includes("منتظم"), "الحالة المنتظمة لم تُعرض");

  document.querySelector("[data-ccp-check]").click();
  await waitFor(() => document.getElementById("modal-form"), "نموذج الفحص الثاني لم يُفتح");
  fill("value", "200");
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج التجاوز لم يُغلق");
  await waitFor(() => ctx.db.prepare("SELECT 1 AS ok FROM ccp_checks WHERE batch_id=? AND verdict='fail'").get(batch.id),
    "فحص التجاوز لم يُحفظ");
  await waitFor(() => cardText().includes("تجاوز غير معالج"), "حالة التجاوز غير معروضة");
  assert.ok(ctx.db.prepare("SELECT COUNT(*) AS n FROM batch_holds WHERE batch_id=? AND status='held'")
    .get(batch.id).n >= 1, "التجاوز حجز الدفعة تلقائيًا");

  document.querySelector("[data-ccp-verify]").click();
  await waitFor(() => document.getElementById("modal-form"), "نموذج التحقق لم يُفتح");
  fill("correctiveAction", "إعادة ضبط الفرن وإعادة خبز الكمية والتحقق منها");
  fill("verificationRef", "CCP-UI-CAPA");
  submit("#modal-form");
  await waitFor(() => !document.getElementById("modal-form"), "نموذج التحقق لم يُغلق");
  await waitFor(() => ctx.db.prepare("SELECT 1 AS ok FROM ccp_checks WHERE batch_id=? AND verified_at IS NOT NULL").get(batch.id),
    "التحقق لم يُحفظ");
  await waitFor(() => cardText().includes("منتظم"), "الحالة لم تعد منتظمة بعد التحقق");

  const cartonResponse = await fetchWithCookies(`/api/batches/${batch.id}/cartons`, {
    method: "POST", headers: {"content-type": "application/json", "x-bp-request": "1"},
    body: JSON.stringify({qty: 5, clientEventId: crypto.randomUUID()}),
  });
  const carton = await cartonResponse.json();
  assert.ok(carton.carton?.code, JSON.stringify(carton));
  scanInput.value = carton.carton.code;
  submit("#scan-form");
  await waitFor(() => document.getElementById("toast-root").textContent.includes("كرتونة"),
    "المسح لم يفتح الكرتونة");

  scanInput.value = "NO-SUCH-CODE";
  submit("#scan-form");
  await waitFor(() => document.getElementById("toast-root").textContent.includes("لا يوجد سجل"),
    "رسالة رفض المسح غير ظاهرة");

  window.close();
});
