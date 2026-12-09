import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {startTestServer,testDay} from "./helpers.mjs";


let ctx;
let gm;
let quality;
let finance;
let operator;
let batches;

before(async () => {
  ctx = await startTestServer("core");
  gm = await ctx.login("gm");
  quality = await ctx.login("quality.lead");
  finance = await ctx.login("finance.lead");
  operator = await ctx.login("operator.bisc");
  batches = (await ctx.api("/api/batches", {cookie: gm.cookie})).data;
});

after(async () => { await ctx.close(); });

const batchByCode = code => batches.find(batch => batch.code === code);
const idOf = code => batchByCode(code).id;

test("11 · الأرقام المنتظرة من العينةrealistic synthetic data", async () => {
  const summary = await ctx.api("/api/summary/sample", {cookie: gm.cookie});
  assert.equal(summary.status, 200);
  const row = code => summary.data.find(item => item.batch === code);
  const healthy = row(`B-BISC-${testDay(-1)}-001`);
  assert.equal(healthy.status, "closed");
  assert.equal(healthy.costStatus, "documented");
  assert.equal(healthy.cartons, 480);
  assert.equal(Math.round(healthy.costPerCarton), 4624);
  assert.equal(Math.round(healthy.variance), 15634);

  const held = row(`B-WAF-${testDay()}-001`);
  assert.equal(held.costStatus, "pending_approval");
  assert.equal(held.cartons, 0);

  const waste = row(`B-CRO-${testDay()}-001`);
  assert.equal(waste.costStatus, "estimated");
  assert.equal(Math.round(waste.costPerCarton), 4995);
  assert.equal(Math.round(waste.variance), 331381);
  assert.equal(waste.deviation.status, "open");
  assert.equal(waste.case, null);

  const detail = (await ctx.api(`/api/batches/${idOf(`B-WAF-${testDay()}-001`)}`, {cookie: gm.cookie})).data;
  assert.equal(detail.activeHoldQty, 5760);
  assert.equal(detail.totals.good, 5760);
});

test("9 · نطاق الخط والدور والصلاحيات تُطبق على الخادم", async () => {
  const forbiddenRead = await ctx.api(`/api/batches/${idOf(`B-WAF-${testDay()}-001`)}`, {cookie: operator.cookie});
  assert.equal(forbiddenRead.status, 403, "operator.bisc مقيّد بخط البسكويت");

  const release = await ctx.api("/api/holds/anything/release", {method: "POST", cookie: operator.cookie,
    body: {note: "محاولة إفراج غير مخولة", evidence: "EV-1"}});
  assert.equal(release.status, 403);

  const close = await ctx.api(`/api/batches/${idOf(`B-BISC-${testDay()}-002`)}/transition`, {method: "POST",
    cookie: operator.cookie, body: {action: "close", version: 1, note: "محاولة إقفال غير مخولة"}});
  assert.equal(close.status, 403);

  const stale = await ctx.api(`/api/batches/${idOf(`B-BISC-${testDay()}-002`)}/transition`, {method: "POST",
    cookie: gm.cookie, body: {action: "pause", version: 999}});
  assert.equal(stale.status, 409, "رفض تعارض الإصدار");
  assert.match(stale.data.error, /تغيّرت الدفعة/);
});

test("3 · الحجز يمنع الصرف، والإفراج يحتاج حسابًا مخولًا ودليلًا وسجل تدقيق", async () => {
  const batchId = idOf(`B-WAF-${testDay()}-001`);
  const items = (await ctx.api("/api/master/items", {cookie: gm.cookie})).data;
  const flour = items.find(item => item.code === "FLOUR");
  const lots = (await ctx.api(`/api/master/lots?itemId=${flour.id}`, {cookie: gm.cookie})).data;
  const blocked = await ctx.api(`/api/batches/${batchId}/materials`, {method: "POST", cookie: gm.cookie,
    body: {kind: "consume", itemId: flour.id, lotId: lots[0].id, qty: 1, uom: "kg"}});
  assert.equal(blocked.status, 423, "لا صرف على دفعة محجوزة");

  const detail = (await ctx.api(`/api/batches/${batchId}`, {cookie: quality.cookie})).data;
  const hold = detail.holds.find(item => item.status === "held");
  assert.ok(hold, "حجز نشط");

  if (!detail.checks.some(check => check.result === "pass")) {
    const specs = await ctx.api(`/api/quality/specs?itemId=${detail.item_id}`, {cookie: quality.cookie});
    const spec = specs.data[0];
    const add = await ctx.api(`/api/batches/${batchId}/quality-check`, {method: "POST", cookie: quality.cookie,
      body: {specId: spec.id, value: (Number(spec.min_value) + Number(spec.max_value)) / 2, evidenceRef: "QC-CORE-PASS"}});
    assert.equal(add.status, 200);
  }
  const noEvidence = await ctx.api(`/api/holds/${hold.id}/release`, {method: "POST", cookie: quality.cookie,
    body: {note: "إفراج بعد إعادة الفحص والوزن", evidence: ""}});
  assert.ok([400, 422].includes(noEvidence.status), "الدليل مطلوب");
  const released = await ctx.api(`/api/holds/${hold.id}/release`, {method: "POST", cookie: quality.cookie,
    body: {note: "إفراج بعد إعادة الفحص والوزن", evidence: "QC-CORE-RECHECK"}});
  assert.equal(released.status, 200, JSON.stringify(released.data));
  assert.equal(released.data.status, "released");
  assert.ok(released.data.cost, "أُعيد حساب التكلفة بعد الإفراج");

  const audit = (await ctx.api("/api/audit", {cookie: gm.cookie})).data;
  const entry = audit.find(row => row.action === "quality.release" && row.detail?.holdId === hold.id);
  assert.ok(entry, "أثر الإفراج في سجل التدقيق");
  assert.equal(entry.detail.evidence, "QC-CORE-RECHECK");
});

test("5 · تكلفة الدفعة والكرتونة وتفسير الفرق دون ازدواج", async () => {
  const batchId = idOf(`B-BISC-${testDay(-1)}-001`);
  const before = (await ctx.api(`/api/batches/${batchId}`, {cookie: finance.cookie})).data.cost;
  assert.equal(before.status, "documented");
  assert.equal(before.cartons, 480);
  assert.equal(Number(before.cost_per_carton.toFixed(1)), 4623.9);
  const varianceSum = before.variances.reduce((sum, row) => sum + Number(row.amount), 0);
  assert.ok(Math.abs(varianceSum - Number(before.variance_total)) < 1.5,
    `مجموع بنود الفرق ${varianceSum} يطابق الإجمالي ${before.variance_total}`);
  assert.ok(before.detail.materialLines.length >= 6);

  const correction = await ctx.api(`/api/batches/${batchId}/corrections`, {method: "POST", cookie: finance.cookie,
    body: {target: "output", qtyDelta: 24, reason: "تصحيح إنتاج مطابق بعد مراجعة سجل الوردية"}});
  assert.equal(correction.status, 200, JSON.stringify(correction.data));
  const afterCost = correction.data.cost;
  assert.ok(afterCost.version > before.version, "إصدار تكلفة جديد لا تعديل للقديم");
  assert.equal(afterCost.cartons, 481);
  assert.ok(afterCost.total_cost < Number(before.total_cost) * 1.2, "لا تتضاعف التكلفة بعد التصحيح");
  assert.ok(afterCost.detail.materialLines.some(line => line.actualQty === before.detail.materialLines.find(
    old => old.code === line.code)?.actualQty));

  const submission = (await ctx.api("/api/erp/submissions", {cookie: finance.cookie})).data;
  const old = submission.find(row => row.batch_code === `B-BISC-${testDay(-1)}-001` && row.status === "accepted");
  assert.ok(!old || old.status === "needs_reconciliation", "التصحيح بعد الإقفال يفتح تسوية ولا ينشئ قبولًا مكررًا");
});

test("6 · إرسال ERP: رفض أول، إعادة محاولة، ثم منع الحركة المكررة", async () => {
  const batchId = idOf(`B-BISC-${testDay(-1)}-001`);
  let cost = (await ctx.api(`/api/batches/${batchId}`, {cookie: finance.cookie})).data.cost;
  if (!cost.verified_at) {
    const verified = await ctx.api(`/api/batches/${batchId}/cost/verify`, {method: "POST", cookie: finance.cookie,
      body: {note: "اعتماد تكلفة العينة للاختبار"}});
    assert.equal(verified.status, 200);
  }
  const first = await ctx.api("/api/erp/submissions", {method: "POST", cookie: finance.cookie,
    body: {batchId, note: "إرسال الفعلي المعتمد بعد الإقفال"}});
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.submission.status, "rejected");
  assert.match(first.data.submission.last_error, /ERP-LOCK-01/);

  const retry = await ctx.api(`/api/erp/submissions/${first.data.submission.id}/retry`, {method: "POST",
    cookie: finance.cookie, body: {note: "إعادة بعد فتح قفل الوردية"}});
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(retry.data.status, "accepted");
  assert.match(retry.data.erp_doc_ref, /^ERP-ACT-/);

  const duplicate = await ctx.api("/api/erp/submissions", {method: "POST", cookie: finance.cookie,
    body: {batchId, note: "محاولة إنشاء الحركة نفسها"}});
  assert.ok([409, 200].includes(duplicate.status));
  if (duplicate.status === 200) assert.equal(duplicate.data.duplicate, true);
  else assert.match(duplicate.data.error, /مسبق|مكررة/);

  const accepted = (await ctx.api("/api/erp/submissions", {cookie: finance.cookie})).data
    .filter(row => row.batch_id === batchId && row.status === "accepted");
  assert.equal(accepted.length, 1, "حركة مقبولة واحدة فقط لنفس المفتاح");
  const reconciliation = (await ctx.api("/api/erp/reconciliation", {cookie: finance.cookie})).data;
  const match = reconciliation.accepted.find(row => row.batch_code === `B-BISC-${testDay(-1)}-001`);
  assert.equal(match.difference, 0);
});
