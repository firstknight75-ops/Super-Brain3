import assert from "node:assert/strict";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

test("تقسيم/دمج التشغيلات يحافظ على الكميات، والجواز العام لا يصدر قبل قبول تمرين الاستدعاء", async t => {
  const ctx = await startTestServer("batch-lifecycle");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");

  const plan = await ctx.api("/api/plan", {cookie});
  assert.equal(plan.status, 200);
  const order = plan.data.orders.find(row => row.item_code === "BISC-CHOC");
  assert.ok(order, "أمر بسكويت في خطة الاختبار");
  const created = await ctx.api("/api/batches", {cookie, method: "POST", body: {
    workOrderId: order.id, plannedQty: 1000, overrideReason: "اختبار تقسيم ودمج قبل بدء التشغيل",
  }});
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const batch = created.data;

  const mismatch = await ctx.api(`/api/batches/${batch.id}/split`, {cookie, method: "POST",
    body: {quantities: [300, 300], reason: "مجموع خاطئ"}});
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.data.code, "SPLIT_TOTAL_MISMATCH");

  const split = await ctx.api(`/api/batches/${batch.id}/split`, {cookie, method: "POST",
    body: {quantities: [400, 300, 300], reason: "تقسيم وردية الاختبار"}});
  assert.equal(split.status, 200, JSON.stringify(split.data));
  assert.equal(split.data.parent.planned_qty, 400);
  assert.equal(split.data.children.length, 2);
  assert.equal(split.data.total, 1000);

  const lineage = await ctx.api(`/api/batches/${batch.id}/lineage`, {cookie});
  assert.equal(lineage.status, 200);
  assert.equal(lineage.data.nodes.length, 3);
  assert.equal(lineage.data.balanced, true);
  assert.equal(lineage.data.totalEffectiveQty, 1000);

  const [first, second] = split.data.children;
  const merge = await ctx.api("/api/batches/merge", {cookie, method: "POST",
    body: {batchIds: [first.id, second.id], targetId: first.id, reason: "توحيد الدفعتين قبل البدء"}});
  assert.equal(merge.status, 200, JSON.stringify(merge.data));
  assert.equal(merge.data.target.planned_qty, 600);
  assert.equal(merge.data.merged.length, 1);
  assert.equal(merge.data.merged[0].status, "merged");
  const mergedLineage = await ctx.api(`/api/batches/${first.id}/lineage`, {cookie});
  assert.equal(mergedLineage.data.mergeGroups.length, 1);
  assert.equal(mergedLineage.data.mergeGroups[0].total, 600);

  const batches = await ctx.api("/api/batches?status=closed", {cookie});
  const cro = batches.data.find(row => row.item_code === "CRO-BUT");
  assert.ok(cro, "دفعة كرواسون مقفلة للجواز");

  const gateBefore = await ctx.api("/api/passport/gate", {cookie});
  assert.equal(gateBefore.data.accepted, false);
  const blocked = await ctx.api(`/api/batches/${cro.id}/passport`, {cookie, method: "POST"});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "PASSPORT_RECALL_GATE");

  const recall = await ctx.api("/api/recalls", {cookie, method: "POST", body: {
    code: "REC-ACCEPT-1", title: "تمرين استدعاء لقبول الجواز", batchIds: [cro.id]}});
  assert.equal(recall.status, 200, JSON.stringify(recall.data));
  const early = await ctx.api("/api/acceptances/recall", {cookie, method: "POST", body: {
    exerciseId: recall.data.id, evidence: "محضر قبول مبكر"}});
  assert.equal(early.status, 409, "لا يُقبل تمرين غير مغلق");
  const closed = await ctx.api(`/api/recalls/${recall.data.id}/close`, {cookie, method: "POST",
    body: {note: "أُغلق التمرين بعد استرجاع الكميات المعلنة"}});
  assert.equal(closed.status, 200);
  const accepted = await ctx.api("/api/acceptances/recall", {cookie, method: "POST", body: {
    exerciseId: recall.data.id, evidence: "محضر القبول الميداني REC-ACCEPT-1"}});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.gate.accepted, true);

  const issued = await ctx.api(`/api/batches/${cro.id}/passport`, {cookie, method: "POST"});
  assert.equal(issued.status, 200, JSON.stringify(issued.data));
  const passport = issued.data;
  assert.ok(passport.token);
  assert.equal(passport.snapshot.batch.code, cro.code);
  assert.equal(passport.snapshot.recallGate.exercise, "REC-ACCEPT-1");
  assert.equal("cost" in passport.snapshot, false, "الجواز العام لا يكشف التكلفة");

  const publicView = await ctx.api(`/api/public/passports/${passport.token}`);
  assert.equal(publicView.status, 200);
  assert.equal(publicView.data.snapshot.batch.code, cro.code);
  assert.equal(publicView.data.snapshot.ccp.state, "ok");

  const revoked = await ctx.api(`/api/passports/${passport.id}/revoke`, {cookie, method: "POST",
    body: {reason: "سحب الشهادة لمراجعة دليل الفحص"}});
  assert.equal(revoked.status, 200);
  const gone = await ctx.api(`/api/public/passports/${passport.token}`);
  assert.equal(gone.status, 410);
  assert.equal(gone.data.code, "PASSPORT_REVOKED");
});
