import {testDay} from "./helpers.mjs";
import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {join, resolve} from "node:path";
import {startTestServer,testDay} from "./helpers.mjs";


const root = resolve(import.meta.dirname, "..");
const configured = Boolean(process.env.SUPER_BRAIN_CLIENT_KEY && process.env.SUPER_BRAIN_ACCOUNTS);
const skip = configured ? false : "يتطلب SUPER_BRAIN_URL وSUPER_BRAIN_CLIENT_KEY وSUPER_BRAIN_ACCOUNTS وخادم Super Brain عاملًا";

let ctx;
let gm;
let production;
let finance;
let caseId;

before(async () => {
  if (skip) return;
  ctx = await startTestServer("superbrain");
  gm = await ctx.login("gm");
  production = await ctx.login("production.lead");
  finance = await ctx.login("finance.lead");
});

after(async () => { if (ctx) await ctx.close(); });

test("7 · دورة Super Brain كاملة عبر HTTP: رصد ← قضية ← سيناريو ← اعتماد ← تكليف ← إثبات ← قياس ← إغلاق", {skip, timeout: 180_000}, async () => {
  const health = await ctx.api("/api/integration/status", {cookie: gm.cookie});
  assert.equal(health.data.superBrain.health.ok, true, JSON.stringify(health.data.superBrain.health));

  // Each run must open a fresh Super Brain case. The sample seed has a stable
  // subject; give this run its own subject in both the deviation and the outbox
  // payload so the real server's case-linking policy cannot attach an old case.
  const subject = `BP-SBTEST-${Date.now()}`;
  ctx.db.prepare("UPDATE deviations SET sb_subject=? WHERE code='DEV-0001'").run(subject);
  ctx.db.prepare(`UPDATE sb_outbox SET payload=json_set(payload,'$.subject',?)
    WHERE deviation_id=(SELECT id FROM deviations WHERE code='DEV-0001')`).run(subject);

  const sync = await ctx.api("/api/integration/brain/sync", {method: "POST", cookie: gm.cookie});
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
  assert.ok(sync.data.sent >= 1, "أُرسل رصد انحراف الدفعة إلى Super Brain");

  const cases = (await ctx.api("/api/cases", {cookie: gm.cookie})).data;
  const linked = cases.find(item => item.batch?.code === `B-CRO-${testDay()}-001`);
  assert.ok(linked, "القضية مرتبطة بالدفعة محليًا");
  assert.equal(linked.stage, "proposed");
  assert.ok(linked.deviation?.impactAmount > 0);
  caseId = linked.id;

  const withoutRun=await ctx.api(`/api/cases/${caseId}/command`,{
    method:"POST",cookie:gm.cookie,body:{action:"approve",version:linked.version},
  });
  assert.equal(withoutRun.status,409);
  const scenario = await ctx.api(`/api/cases/${caseId}/scenario`, {method: "POST", cookie: gm.cookie,
    body: {selectedIndex: 0}});
  assert.equal(scenario.status, 200, JSON.stringify(scenario.data));
  assert.ok(scenario.data.alternatives.length >= 5);
  assert.ok(scenario.data.alternatives.every(item => item.expectedImpact !== undefined));
  assert.equal(scenario.data.superBrainEngine.available,true);
  assert.match(scenario.data.engine,/^super-brain\//);
  assert.ok(scenario.data.runId);
  assert.equal(scenario.data.selected.id,"plan");

  const objective = await ctx.api("/api/strategy/objectives", {method: "POST", cookie: gm.cookie,
    body: {code: "OBJ-SB", title: "خفض تكلفة الكرتونة", periodStart: "2026-01-01", periodEnd: "2026-12-31"}});
  const kr = await ctx.api("/api/strategy/krs", {method: "POST", cookie: gm.cookie,
    body: {objectiveId: objective.data.id, code: "KR-SB", name: "تكلفة الكرتونة", baseline: 5200, target: 4700,
      sourceMetric: "cost_per_carton"}});
  const initiative = await ctx.api("/api/strategy/initiatives", {method: "POST", cookie: gm.cookie,
    body: {keyResultId: kr.data.id, code: "INI-SB", title: "ضبط العائد والفرن", budget: 500000}});
  const link = await ctx.api(`/api/cases/${caseId}/link`, {method: "POST", cookie: gm.cookie,
    body: {initiativeId: initiative.data.id, keyResultId: kr.data.id}});
  assert.equal(link.status, 200, JSON.stringify(link.data));

  const wrongRun=await ctx.api(`/api/cases/${caseId}/command`,{
    method:"POST",cookie:gm.cookie,body:{action:"approve",version:linked.version,runId:"different-run"},
  });
  assert.equal(wrongRun.status,409);

  const approved = await ctx.api(`/api/cases/${caseId}/command`, {method: "POST", cookie: gm.cookie,
    body: {action: "approve", version: linked.version, runId: scenario.data.runId, approvedBudget: 500000, approvedTarget: 240000,
      note: "اعتماد ضبط العائد وتقليل الهدر مع نافذة قياس 1/3/7"}});
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.stage, "approved");
  assert.ok(approved.data.link, JSON.stringify(approved.data.link));
  assert.ok(approved.data.link.decision, JSON.stringify(approved.data.link));
  assert.ok(approved.data.link.decision.approvedAt);
  assert.equal(approved.data.snapshot.approval.runId,scenario.data.runId);
  assert.equal(approved.data.snapshot.approval.result.selected.id,"plan");
  assert.equal(approved.data.link.initiative.id, initiative.data.id);
  assert.ok(approved.data.tasks.length >= 1);

  const accountJson = JSON.parse(process.env.SUPER_BRAIN_ACCOUNTS);
  const ownerFor = role => (/fin|مال/.test(String(role)) ? accountJson["proof.finance"].user : accountJson["proof.sales"].user);
  const due = new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10);
  const tasks = approved.data.tasks.map(task => ({role: task.role, owner: ownerFor(task.role), due}));
  const assigned = await ctx.api(`/api/cases/${caseId}/command`, {method: "POST", cookie: gm.cookie,
    body: {action: "assign", version: approved.data.version, tasks, note: "تكليف المبيعات والمالية بالتنفيذ"}});
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.stage, "assigned");

  const runRef = Date.now();
  const proofSales = await ctx.api(`/api/cases/${caseId}/command`, {method: "POST", cookie: production.cookie,
    body: {action: "proof", version: assigned.data.version, role: "sales",
      source: `أمر تسليم عميل CUS-CAFE ومحضر استلام الدفعة ${runRef}`}});
  assert.equal(proofSales.status, 200, JSON.stringify(proofSales.data));
  const proofFinance = await ctx.api(`/api/cases/${caseId}/command`, {method: "POST", cookie: finance.cookie,
    body: {action: "proof", version: proofSales.data.version, role: "finance",
      source: `قيد تكلفة الدفعة المعتمد ومطابقة الفاتورة ${runRef}`}});
  assert.equal(proofFinance.status, 200, JSON.stringify(proofFinance.data));
  assert.equal(proofFinance.data.stage, "impact");

  // The acceptance test must measure the 1/3/7-day windows immediately. Super Brain
  // derives elapsed days from the persisted assignment/task completion times, so the
  // test moves those timestamps back (the service and API are not stubbed).
  const {DatabaseSync} = await import("node:sqlite");
  const cyclePath = resolve(root, "..", process.env.SEZAR_CYCLE_DB ?? "runtime/cycle.sqlite");
  const cycleDb = new DatabaseSync(cyclePath);
  const daysAgo = offset => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  cycleDb.prepare("UPDATE cases SET assignedAt=? WHERE id=?").run(daysAgo(8), caseId);
  cycleDb.prepare("UPDATE case_tasks SET completedAt=? WHERE case_id=?").run(daysAgo(8), caseId);
  cycleDb.close();
  const refreshedAfterWindow = await ctx.api(`/api/cases/${caseId}/refresh`, {method: "POST", cookie: gm.cookie});
  assert.equal(refreshedAfterWindow.status, 200, JSON.stringify(refreshedAfterWindow.data));

  let view = refreshedAfterWindow.data;
  assert.ok(view.measurementStart);
  for (const offset of [1, 3, 7]) {
    const measured = await ctx.api(`/api/cases/${caseId}/command`, {method: "POST", cookie: finance.cookie,
      body: {action: "measure", version: view.version, offset, actual: 260000,
        source: `قياس مستقل من تكلفة الدفعات المقفلة بعد ${offset} يومًا · ${runRef}`}});
    assert.equal(measured.status, 200, JSON.stringify(measured.data));
    view = measured.data;
  }
  assert.equal(view.stage, "closed");
  assert.ok(view.closedAt);
  assert.equal(Number(view.link.impactValue), 260000);
  assert.ok(view.measures.length >= 3);

  const refreshed = (await ctx.api(`/api/cases/${caseId}`, {cookie: gm.cookie})).data;
  assert.equal(refreshed.stage, "closed");
  assert.equal(Number(refreshed.link.impactValue), 260000);
  const trace = (await ctx.api(`/api/cases/${caseId}/trace`, {cookie: gm.cookie})).data;
  assert.equal(trace.case.id, caseId);
  assert.equal(trace.batch.code, `B-CRO-${testDay()}-001`);
  assert.ok(trace.measurement);
  assert.equal(Number(trace.measurement.actual), 260000);

  const beforeCount = (await ctx.api("/api/cases", {cookie: gm.cookie})).data.length;
  await ctx.api("/api/integration/brain/sync", {method: "POST", cookie: gm.cookie});
  const afterCount = (await ctx.api("/api/cases", {cookie: gm.cookie})).data.length;
  assert.equal(afterCount, beforeCount, "إعادة المزامنة لا تنشئ قضية مكررة");

  const audit = (await ctx.api("/api/audit", {cookie: gm.cookie})).data;
  for (const action of ["decision.approve", "decision.assign", "decision.proof", "decision.measure"]) {
    assert.ok(audit.some(row => row.action === action && row.entity_id === caseId), action);
  }
});
