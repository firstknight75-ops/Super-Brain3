import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

test("CCP monitors approved limits, catches late/missing checks, holds on failure and gates release on verification", async () => {
  const ctx = await startTestServer("ccp");
  try {
    const batch = ctx.db.prepare(`SELECT b.*, wo.item_id FROM batches b
      JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.status='running' LIMIT 1`).get();
    assert.ok(batch, "دفعة قيد التشغيل في البذرة");
    const seededUnitGaps = ctx.db.prepare(`SELECT COUNT(*) AS n FROM ccp_checks c
      JOIN ccp_plans p ON p.id=c.plan_id WHERE c.unit IS NULL OR c.unit<>p.unit`).get().n;
    assert.equal(seededUnitGaps,0,"كل فحص محفوظ يحمل وحدة خطته");
    const startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    ctx.db.prepare("UPDATE batches SET started_at=? WHERE id=?").run(startedAt, batch.id);
    // Isolate the test plan from the seeded HACCP demo plans.
    ctx.db.prepare("UPDATE ccp_plans SET active=0 WHERE item_id=?").run(batch.item_id);
    const planId = randomUUID();
    ctx.db.prepare(`INSERT INTO ccp_plans (id,code,item_id,stage_id,hazard,parameter,unit,
      min_value,max_value,target_value,frequency_minutes,escalation_minutes,hold_scope,plan_version,
      approved_by,approved_at,effective_from,active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      planId, "CCP-TEST", batch.item_id, null, "أحيائي", "حرارة الخبز", "°C",
      90, 95, 92, 1, 5, "batch", 1, "لجنة HACCP", "2025-01-01T00:00:00.000Z", "2025-01-01", 1);

    const gm = await ctx.login("gm");
    const quality = await ctx.login("quality.lead");
    const operator = await ctx.login("operator.bisc");
    const monitor = async () => (await ctx.api(`/api/batches/${batch.id}/ccp`, {cookie: gm.cookie})).data;
    const plan = async () => (await monitor()).plans.find(item => item.planId === planId);
    const check = (body, cookie = operator.cookie) =>
      ctx.api(`/api/batches/${batch.id}/ccp-checks`, {method: "POST", cookie, body});

    const initial = await plan();
    assert.equal(initial.code, "CCP-TEST");
    assert.equal(initial.unit, "°C");
    assert.equal(initial.frequencyMinutes, 1);
    assert.equal(initial.escalationMinutes, 5);
    assert.equal(initial.approvedBy, "لجنة HACCP");
    assert.equal(initial.planVersion, 1);
    assert.equal(initial.state, "missing", "فحص غائب بعد بدء التشغيل");
    assert.equal(initial.blocksRelease, true);
    assert.equal(initial.checkCount, 0);

    const lateAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const late = await check({planId, value: 91, measuredAt: lateAt, deviceRef: "OVEN-PROBE-1",
      evidenceRef: "CCP-PHOTO-1", clientEventId: "ccp-late-1"});
    assert.equal(late.status, 200, JSON.stringify(late.data));
    assert.equal(late.data.verdict, "pass");
    assert.equal(late.data.check.unit, "°C", "وحدة الفحص من خطة CCP");
    assert.equal(late.data.late, true, "فحص وصل متأخرًا يُعلَّم");
    assert.equal((await plan()).state, "escalated", "الفحص المتأخر يتجاوز زمن التصعيد");
    assert.ok((await plan()).minutesLate >= 1);

    const replay = await check({planId, value: 91, measuredAt: lateAt, deviceRef: "OVEN-PROBE-1",
      evidenceRef: "CCP-PHOTO-1", clientEventId: "ccp-late-1"});
    assert.equal(replay.data.duplicate, true, "إعادة الإرسال لا تكرر الفحص");
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM ccp_checks WHERE client_event_id=?").get("ccp-late-1").n, 1);

    const passing = await check({planId, value: 92, evidenceRef: "CCP-PASS-1"});
    assert.equal(passing.data.verdict, "pass");
    assert.equal((await plan()).state, "ok");
    assert.equal((await monitor()).blocksRelease, false);

    const failing = await check({planId, value: 100, evidenceRef: "CCP-FAIL-1"});
    assert.equal(failing.data.verdict, "fail");
    assert.equal(failing.data.check.unit, "°C");
    assert.equal(ctx.db.prepare("SELECT unit FROM ccp_checks WHERE id=?").get(failing.data.check.id).unit, "°C",
      "الوحدة محفوظة في صف الفحص لا فارغة");
    assert.ok(failing.data.holdId, "تجاوز الحد يحجز الدفعة تلقائيًا");
    const failed = await plan();
    assert.equal(failed.state, "failed");
    assert.equal(failed.failedUnverified, 1);
    assert.equal((await monitor()).blocksRelease, true);
    const hold = ctx.db.prepare("SELECT * FROM batch_holds WHERE id=?").get(failing.data.holdId);
    assert.equal(hold.status, "held");
    assert.equal(hold.reason_code, "CCP-CCP-TEST");

    const detail = (await ctx.api(`/api/batches/${batch.id}`, {cookie: quality.cookie})).data;
    const specs = (await ctx.api(`/api/quality/specs?itemId=${batch.item_id}`, {cookie: quality.cookie})).data;
    if (!detail.checks?.some(row => row.result === "pass") && specs.length) {
      const spec = specs[0];
      const qualityPass = await ctx.api(`/api/batches/${batch.id}/quality-check`, {method: "POST",
        cookie: quality.cookie, body: {specId: spec.id,
          value: (Number(spec.min_value) + Number(spec.max_value)) / 2, evidenceRef: "QC-CCP-PASS"}});
      assert.equal(qualityPass.status, 200);
    }

    const blocked = await ctx.api(`/api/holds/${failing.data.holdId}/release`, {method: "POST",
      cookie: quality.cookie, body: {note: "محاولة إفراج قبل التحقق من معالجة CCP", evidence: "TRIAL-1"}});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, "CCP_PENDING");
    assert.equal(ctx.db.prepare("SELECT status FROM batch_holds WHERE id=?").get(failing.data.holdId).status, "held");

    const unauthorized = await ctx.api(`/api/ccp-checks/${failing.data.check.id}/verify`, {method: "POST",
      cookie: operator.cookie, body: {correctiveAction: "إعادة خبز الدفعة بالكامل", verificationRef: "BAD"}});
    assert.equal(unauthorized.status, 403);

    const verified = await ctx.api(`/api/ccp-checks/${failing.data.check.id}/verify`, {method: "POST",
      cookie: quality.cookie, body: {correctiveAction: "إعادة ضبط الفرن وإعادة خبز الدفعة والتحقق منها",
        verificationRef: "CCP-CAPA-1"}});
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.ok(verified.data.verified_at);
    assert.equal(verified.data.verified_by, quality.user.id);
    assert.equal((await plan()).state, "ok");
    assert.equal((await monitor()).blocksRelease, false);

    const released = await ctx.api(`/api/holds/${failing.data.holdId}/release`, {method: "POST",
      cookie: quality.cookie, body: {note: "إفراج بعد التحقق من معالجة تجاوز CCP", evidence: "CCP-CAPA-1"}});
    assert.equal(released.status, 200, JSON.stringify(released.data));
    assert.equal(released.data.status, "released");

    const audit = (await ctx.api("/api/audit", {cookie: gm.cookie})).data;
    assert.ok(audit.some(row => row.action === "quality.ccp.check" && row.detail?.code === "CCP-TEST"));
    assert.ok(audit.some(row => row.action === "quality.ccp.verify" && row.detail?.verificationRef === "CCP-CAPA-1"));

    const secondPlan = randomUUID();
    ctx.db.prepare(`INSERT INTO ccp_plans (id,code,item_id,stage_id,hazard,parameter,unit,
      min_value,max_value,target_value,frequency_minutes,escalation_minutes,hold_scope,plan_version,
      approved_by,approved_at,effective_from,active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      secondPlan, "CCP-METAL-TEST", batch.item_id, null, "فيزيائي", "كشف المعادن", "mm",
      0, 0.8, 0, 1, 5, "batch", 1, "لجنة HACCP", "2025-01-01T00:00:00.000Z", "2025-01-01", 1);
    const missing = (await monitor()).plans.find(item => item.planId === secondPlan);
    assert.equal(missing.state, "missing");
    assert.equal((await monitor()).blocksRelease, true, "خطة بلا فحص تمنع الإفراج");
  } finally {
    await ctx.close();
  }
});
