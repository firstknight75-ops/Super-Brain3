import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {startTestServer} from "./helpers.mjs";

let ctx;
let gm;
let planner;
let quality;

before(async () => {
  ctx = await startTestServer("integration");
  gm = await ctx.login("gm");
  planner = await ctx.login("planner");
  quality = await ctx.login("quality.lead");
});

after(async () => { await ctx.close(); });

const planCsv = (item, order, qty) => [
  "planCode,planDate,itemCode,lineCode,qty,dueDate,workOrder,recipeCode,recipeVersion",
  `PLAN-INT-1,2026-12-08,${item},BISC-L1,${qty},2026-12-20,${order},R-BISC-01,2`,
].join("\n");

test("استيراد: معاينة لا تكتب، وخطأ صف يمنع التأكيد، والملف المتغيّر يُرفض", async () => {
  const bad = planCsv("UNKNOWN-ITEM", "WO-INT-BAD", 100);
  const preview = await ctx.api("/api/imports/preview", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: bad, fileName: "bad.csv"}});
  assert.equal(preview.status, 200);
  assert.equal(preview.data.ready, false);
  assert.match(preview.data.errors[0].message, /صنف غير موجود/);
  const afterPreview = (await ctx.api("/api/batches", {cookie: gm.cookie})).data.length;
  assert.equal(afterPreview, 4, "المعاينة لا تنشئ دفعات أو أوامر");

  const commit = await ctx.api("/api/imports/commit", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: bad, fileName: "bad.csv", mapping: preview.data.mapping, token: preview.data.token}});
  assert.equal(commit.status, 422);

  const good = planCsv("BISC-CHOC", "WO-INT-OK", 300);
  const first = await ctx.api("/api/imports/preview", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: good, fileName: "good.csv"}});
  assert.equal(first.data.ready, true);
  const stale = await ctx.api("/api/imports/commit", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: good.replace("300", "301"), fileName: "good.csv",
      mapping: first.data.mapping, token: first.data.token}});
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "PREVIEW_STALE");
  const fresh = await ctx.api("/api/imports/preview", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: good, fileName: "good.csv"}});
  const committed = await ctx.api("/api/imports/commit", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: good, fileName: "good.csv", mapping: fresh.data.mapping, token: fresh.data.token}});
  assert.equal(committed.status, 200);
  assert.equal(committed.data.reconciliation.inserted, 1);
});

test("الجاهزية تمنع البدء عند نقص المواد ويمكن تجاوزها بسبب موثق", async () => {
  const huge = planCsv("BISC-CHOC", "WO-INT-SHORT", 500000);
  const preview = await ctx.api("/api/imports/preview", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: huge, fileName: "huge.csv"}});
  const commit = await ctx.api("/api/imports/commit", {method: "POST", cookie: planner.cookie,
    body: {kind: "plan", csvText: huge, fileName: "huge.csv", mapping: preview.data.mapping, token: preview.data.token}});
  assert.equal(commit.status, 200);
  const order = (await ctx.api("/api/plan?from=2026-12-01&to=2026-12-31", {cookie: planner.cookie})).data.orders.find(item => item.code === "WO-INT-SHORT");
  const readiness = (await ctx.api(`/api/work-orders/${order.id}/readiness?qty=500000`, {cookie: planner.cookie})).data;
  assert.equal(readiness.ready, false);
  assert.ok(readiness.blockers.some(item => item.code === "MATERIAL_SHORTAGE"));
  const refused = await ctx.api("/api/batches", {method: "POST", cookie: planner.cookie,
    body: {workOrderId: order.id, plannedQty: 500000}});
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "NOT_READY");
  const overridden = await ctx.api("/api/batches", {method: "POST", cookie: planner.cookie,
    body: {workOrderId: order.id, plannedQty: 500000,
      overrideReason: "تجاوز موثق لأمر تجريبي بعد تأكيد موعد توريد الطحين"}});
  assert.equal(overridden.status, 200, JSON.stringify(overridden.data));
  assert.equal(overridden.data.status, "prepared");
});

test("حجز/إفراج ERP: الحركة تُسجل مرة وتُرفض إعادة الإفراج", async () => {
  const running = (await ctx.api("/api/batches?status=running", {cookie: gm.cookie})).data[0];
  const checks = (await ctx.api(`/api/batches/${running.id}`, {cookie: quality.cookie})).data.checks;
  assert.ok(checks.some(check => check.result === "pass"));
  const hold = await ctx.api(`/api/batches/${running.id}/holds`, {method: "POST", cookie: quality.cookie,
    body: {qty: 120, reasonCode: "LABEL-CHECK", note: "حجز مؤقت لمراجعة ملصق الدفعة"}});
  assert.equal(hold.status, 200, JSON.stringify(hold.data));
  assert.equal(hold.data.status, "held");
  assert.equal(hold.data.erp.status, "rejected", "محوّل ERP يرفض المحاولة الأولى");

  const released = await ctx.api(`/api/holds/${hold.data.id}/release`, {method: "POST", cookie: quality.cookie,
    body: {note: "أُفرج بعد مطابقة الملصق وإعادة الفحص", evidence: "QC-LABEL-02"}});
  assert.equal(released.status, 200, JSON.stringify(released.data));
  assert.equal(released.data.status, "released");
  const again = await ctx.api(`/api/holds/${hold.data.id}/release`, {method: "POST", cookie: quality.cookie,
    body: {note: "محاولة إفراج مكررة لنفس الحجز", evidence: "QC-LABEL-02"}});
  assert.equal(again.status, 409);

  const submissions = (await ctx.api("/api/erp/submissions", {cookie: gm.cookie})).data
    .filter(row => row.batch_id === running.id && String(row.kind).startsWith("quality_"));
  assert.equal(submissions.filter(row => row.kind === "quality_hold").length, 1);
  assert.equal(submissions.filter(row => row.kind === "quality_release").length, 1);
});

test("4 · تتبع تشغيلة عبر دفعة وتاريخ ERP، ثم تتبع عكسي إلى المادة والفحص", async () => {
  const forward = await ctx.api("/api/trace/forward?lot=LOT-BT-2612", {cookie: gm.cookie});
  assert.equal(forward.status, 200);
  assert.ok(forward.data.batches.some(row => row.batch_code === "B-CRO-20261208-001"));
  assert.ok(forward.data.deliveries.length >= 1, "حركة الفعلي في ERP مرتبطة بالدفعة");
  assert.ok(forward.data.checks.length >= 1);
  const backward = await ctx.api("/api/trace/backward?code=B-CRO-20261208-001", {cookie: gm.cookie});
  assert.equal(backward.status, 200);
  assert.ok(backward.data.materials.some(row => row.lot_code === "LOT-BT-2612"));
  assert.ok(backward.data.checks.some(row => row.parameter === "الوزن"));
  assert.equal(backward.data.batch.code, "B-CRO-20261208-001");
});

test("كشف الانحراف idempotent: لا قضية/رصد مكرر لنفس الدفعة", async () => {
  const cro = (await ctx.api("/api/batches", {cookie: gm.cookie})).data.find(item => item.code === "B-CRO-20261208-001");
  const first = await ctx.api(`/api/batches/${cro.id}/deviations/detect`, {method: "POST", cookie: gm.cookie});
  assert.equal(first.status, 200);
  const firstCount = first.data.deviations.length;
  const second = await ctx.api(`/api/batches/${cro.id}/deviations/detect`, {method: "POST", cookie: gm.cookie});
  assert.equal(second.data.deviations.length, firstCount);
  const list = (await ctx.api("/api/deviations", {cookie: gm.cookie})).data;
  assert.equal(list.filter(row => row.batch_id === cro.id).length, firstCount);
  const status = (await ctx.api("/api/sync/status", {cookie: gm.cookie})).data;
  assert.ok(status.pendingSuperBrain.some(row => row.deviation_id));
});

test("10 · قراءة القاعدة بعد إعادة تحميل معالج جديد من الملف نفسه", async () => {
  const {createHandler} = await import("../src/server.mjs");
  const {openDb} = await import("../src/db.mjs");
  const db = openDb(ctx.dbPath);
  const server = createServer(createHandler(db));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({username: "gm", password: "BakeryPulse!1"})});
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    const batches = await fetch(`http://127.0.0.1:${port}/api/batches`, {headers: {cookie}});
    assert.equal(batches.status, 200);
    const rows = await batches.json();
    assert.ok(rows.length >= 5, "الدفعات المقفلة والمحجوزة موجودة بعد إعادة القراءة");
    const audit = await fetch(`http://127.0.0.1:${port}/api/audit`, {headers: {cookie}});
    const log = await audit.json();
    assert.ok(log.length > 5, "سجل التدقيق محفوظ بعد إعادة القراءة");
    assert.ok(log.some(row => row.action === "quality.release"));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
