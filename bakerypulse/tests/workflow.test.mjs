import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {rmSync} from "node:fs";
import {join, resolve} from "node:path";
import {startTestServer} from "./helpers.mjs";

const root = resolve(import.meta.dirname, "..");
let ctx;
let gm;
let planner;
let operator;
let bootstrap;

before(async () => {
  ctx = await startTestServer("workflow");
  gm = await ctx.login("gm");
  planner = await ctx.login("planner");
  operator = await ctx.login("operator.bisc");
  bootstrap = (await ctx.api("/api/bootstrap", {cookie: gm.cookie})).data;
});

after(async () => { await ctx.close(); });

async function importCsv(kind, csv, cookie = planner.cookie) {
  const preview = await ctx.api("/api/imports/preview", {method: "POST", cookie,
    body: {kind, csvText: csv, fileName: `${kind}.csv`}});
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.ready, true, JSON.stringify(preview.data.errors ?? preview.data.missing));
  const commit = await ctx.api("/api/imports/commit", {method: "POST", cookie,
    body: {kind, csvText: csv, fileName: `${kind}.csv`, mapping: preview.data.mapping, token: preview.data.token}});
  assert.equal(commit.status, 200, JSON.stringify(commit.data));
  return commit.data;
}

const recipeRows = version => [
  ["recipeCode", "recipeVersion", "itemCode", "yieldQty", "unitsPerCarton", "componentCode", "componentQty", "uom", "wastePct", "status"],
  ...([["FLOUR", 23], ["SUGAR", 7.5], ["COCOA", 2.8], ["BUTTER", 5.5], ["OIL", 0.9], ["WRAP", 0.58], ["CARTON", 41.6667]]
    .map(row => ["R-BISC-01", version, "BISC-CHOC", 1000, 24, row[0], row[1], row[0] === "CARTON" ? "piece" : "kg", 2, "approved"]))
].map(row => row.join(",")).join("\n");

const planRows = (plan, order, qty, version) => [
  "planCode,planDate,itemCode,lineCode,qty,dueDate,workOrder,recipeCode,recipeVersion,customerCode",
  `${plan},2026-12-08,BISC-CHOC,BISC-L1,${qty},2026-12-20,${order},R-BISC-01,${version},CUS-GRP`,
].join("\n");

test("1 · استيراد خطة ووصفة ومواد وتكلفة، ثم دفعة على النسخة الصحيحة", async () => {
  const recipe = await importCsv("recipe", recipeRows(3));
  assert.ok(recipe.outcomes.every(row => row.action === "inserted"));
  await importCsv("materials", [
    "itemCode,itemName,category,uom,standardCost,supplierCode,lotCode,receivedAt,expiry,qty,poRef",
    "FLOUR,طحين فاخر,material,kg,1250,SUP-MILL,LOT-FL-2700,2026-12-08,2027-06-01,3000,PO-2700",
  ].join("\n"));
  await importCsv("standardCosts", [
    "itemCode,standardCost,effectiveFrom", "FLOUR,1275,2026-12-08",
  ].join("\n"));
  await importCsv("plan", planRows("PLAN-2026-12-20", "WO-BISC-120", 1200, 3));

  const plan = (await ctx.api("/api/plan?from=2026-12-01&to=2026-12-31", {cookie: planner.cookie})).data;
  const order = plan.orders.find(item => item.code === "WO-BISC-120");
  assert.ok(order);
  assert.equal(Number(order.qty_planned), 1200);
  const readiness = (await ctx.api(`/api/work-orders/${order.id}/readiness?qty=1200`, {cookie: planner.cookie})).data;
  assert.equal(readiness.recipeVersion.version, 3);

  const created = await ctx.api("/api/batches", {method: "POST", cookie: planner.cookie,
    body: {workOrderId: order.id, plannedQty: 1200}});
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.recipe_version, 3);
  assert.equal(created.data.recipe_approved_at !== null, true);
  const batchId = created.data.id;

  await importCsv("recipe", recipeRows(4));
  const later = (await ctx.api(`/api/batches/${batchId}`, {cookie: planner.cookie})).data;
  assert.equal(later.recipe_version, 3, "الدفعة تحتفظ بنسخة الوصفة السارية عند بدئها");
  const versions = (await ctx.api("/api/bootstrap", {cookie: planner.cookie})).data.recipes
    .filter(item => item.code === "R-BISC-01").map(item => item.version);
  assert.ok(versions.includes(4), "الإصدار الأحدث معتمد لكنه لا يغيّر تاريخ الدفعة");
});

test("2 · مواد وإنتاج وهدر وتوقف وإعادة تشغيل، ثم الإقفال والتكلفة", async () => {
  const list = (await ctx.api("/api/batches", {cookie: gm.cookie})).data;
  const batchA = list.find(item => item.work_order_code === "WO-BISC-120");
  assert.ok(batchA);
  const started = await ctx.api(`/api/batches/${batchA.id}/transition`, {method: "POST", cookie: gm.cookie,
    body: {action: "start", version: batchA.version}});
  assert.equal(started.status, 200, JSON.stringify(started.data));

  await importCsv("plan", planRows("PLAN-2026-12-21", "WO-BISC-121", 600, 4));
  const orderB = (await ctx.api("/api/plan?from=2026-12-01&to=2026-12-31", {cookie: planner.cookie})).data.orders.find(item => item.code === "WO-BISC-121");
  const createdB = await ctx.api("/api/batches", {method: "POST", cookie: planner.cookie,
    body: {workOrderId: orderB.id, plannedQty: 600}});
  assert.equal(createdB.status, 200, JSON.stringify(createdB.data));
  const batchB = createdB.data;
  await ctx.api(`/api/batches/${batchB.id}/transition`, {method: "POST", cookie: gm.cookie,
    body: {action: "start", version: batchB.version}});

  const items = (await ctx.api("/api/master/items", {cookie: gm.cookie})).data;
  const flour = items.find(item => item.code === "FLOUR");
  const lots = (await ctx.api(`/api/master/lots?itemId=${flour.id}`, {cookie: gm.cookie})).data;
  const lot = lots.find(item => item.lot_code === "LOT-FL-2700") ?? lots[0];
  const issue = await ctx.api(`/api/batches/${batchA.id}/materials`, {method: "POST", cookie: gm.cookie,
    body: {kind: "issue", itemId: flour.id, lotId: lot.id, qty: 60, uom: "kg", scannedCode: `QR-${lot.lot_code}`}});
  assert.equal(issue.status, 200, JSON.stringify(issue.data));
  const consume = await ctx.api(`/api/batches/${batchA.id}/materials`, {method: "POST", cookie: gm.cookie,
    body: {kind: "consume", itemId: flour.id, lotId: lot.id, qty: 50, uom: "kg"}});
  assert.equal(consume.status, 200, JSON.stringify(consume.data));

  const good = await ctx.api(`/api/batches/${batchA.id}/outputs`, {method: "POST", cookie: gm.cookie,
    body: {kind: "good", qty: 1200, traceLevel: "lot"}});
  assert.equal(good.status, 200);
  await ctx.api(`/api/batches/${batchA.id}/outputs`, {method: "POST", cookie: gm.cookie,
    body: {kind: "waste", qty: 30, reasonCode: "STARTUP-SCRAP"}});
  await ctx.api(`/api/batches/${batchA.id}/outputs`, {method: "POST", cookie: gm.cookie,
    body: {kind: "rework", qty: 100, reasonCode: "WEIGHT-LOW"}});

  const machine = bootstrap.machines.find(item => item.line_id === batchA.line_id);
  const start = new Date(Date.now() - 25 * 60_000).toISOString();
  const downtime = await ctx.api(`/api/batches/${batchA.id}/downtime`, {method: "POST", cookie: gm.cookie,
    body: {machineId: machine.id, reasonCode: "OVEN-TEMP-DRIFT", startedAt: start, endedAt: new Date().toISOString()}});
  assert.equal(downtime.status, 200);

  const specs = (await ctx.api(`/api/quality/specs?itemId=${batchB.item_id}`, {cookie: gm.cookie})).data;
  const weight = specs.find(spec => spec.parameter === "الوزن");
  const check = await ctx.api(`/api/batches/${batchA.id}/quality-check`, {method: "POST", cookie: gm.cookie,
    body: {specId: weight.id, value: (Number(weight.min_value) + Number(weight.max_value)) / 2, evidenceRef: "QC-WF-01"}});
  assert.equal(check.status, 200);
  assert.equal(check.data.result, "pass");

  const reprocess = await ctx.api(`/api/batches/${batchA.id}/reprocess`, {method: "POST", cookie: gm.cookie,
    body: {toBatchId: batchB.id, qty: 100}});
  assert.equal(reprocess.status, 200, JSON.stringify(reprocess.data));
  assert.equal(reprocess.data.qty, 100);
  const bCost = (await ctx.api(`/api/batches/${batchB.id}`, {cookie: gm.cookie})).data.cost;
  assert.ok(Number(bCost.carried_cost) > 0, "تكلفة إعادة المعالجة محمولة إلى الدفعة المستقبلة");
  assert.equal(bCost.detail.materialLines.length > 0, true);
  assert.ok(Number(bCost.material_cost) < Number(bCost.carried_cost) * 100, "التكلفة المحمولة لا تُضاف كبند مواد");

  const finish = await ctx.api(`/api/batches/${batchA.id}/transition`, {method: "POST", cookie: gm.cookie,
    body: {action: "finish", version: (await ctx.api(`/api/batches/${batchA.id}`, {cookie: gm.cookie})).data.version}});
  assert.equal(finish.status, 200, JSON.stringify(finish.data));
  await ctx.api(`/api/batches/${batchA.id}/transition`, {method: "POST", cookie: gm.cookie,
    body: {action: "review", version: finish.data.version}});
  const closed = await ctx.api(`/api/batches/${batchA.id}/transition`, {method: "POST", cookie: gm.cookie,
    body: {action: "close", version: finish.data.version + 1,
      note: "إقفال تجريبي بعد استكمال المواد والإنتاج والفحص وتفسير فرق التكلفة"}});
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(closed.data.status, "closed");
  assert.ok(closed.data.cost.cost_per_carton > 0);
  assert.equal(closed.data.totals.good, 1200);
  assert.equal(closed.data.totals.waste, 30);
  assert.equal(closed.data.totals.rework, 100);
  assert.ok(closed.data.downtime[0].minutes >= 24);
});

test("4 · التتبع الأمامي والعكسي يصل المادة بالدفعة والفحص", async () => {
  const forward = await ctx.api("/api/trace/forward?lot=LOT-FL-2700", {cookie: gm.cookie});
  assert.equal(forward.status, 200);
  assert.ok(forward.data.batches.some(row => row.batch_code.startsWith("B-BISC")));
  assert.ok(forward.data.checks.length >= 1);
  const backward = await ctx.api(`/api/trace/backward?code=${forward.data.batches[0].batch_code}`, {cookie: gm.cookie});
  assert.equal(backward.status, 200);
  assert.ok(backward.data.materials.some(row => row.lot_code === "LOT-FL-2700"));
  assert.ok(backward.data.materials.every(row => row.material));
});

test("8 · ربط المبادرات والنتائج وحصص الإسناد لا تتجاوز 100%", async () => {
  const objective = await ctx.api("/api/strategy/objectives", {method: "POST", cookie: gm.cookie,
    body: {code: "OBJ-TEST", title: "خفض الفاقد", periodStart: "2026-01-01", periodEnd: "2026-12-31"}});
  assert.equal(objective.status, 200);
  const kr = await ctx.api("/api/strategy/krs", {method: "POST", cookie: gm.cookie,
    body: {objectiveId: objective.data.id, code: "KR-TEST", name: "خفض الهدر", baseline: 0.12, target: 0.06,
      sourceMetric: "waste_pct"}});
  assert.equal(kr.status, 200, JSON.stringify(kr.data));
  const initiative = await ctx.api("/api/strategy/initiatives", {method: "POST", cookie: gm.cookie,
    body: {keyResultId: kr.data.id, code: "INI-TEST", title: "ضبط الفرن", budget: 500000}});
  assert.equal(initiative.status, 200);
  const over = await ctx.api("/api/strategy/attribution", {method: "POST", cookie: gm.cookie,
    body: {keyResultId: kr.data.id, shares: [{initiativeId: initiative.data.id, sharePct: 80},
      {initiativeId: initiative.data.id, sharePct: 30}]}});
  assert.equal(over.status, 409);
  const ok = await ctx.api("/api/strategy/attribution", {method: "POST", cookie: gm.cookie,
    body: {keyResultId: kr.data.id, shares: [{initiativeId: initiative.data.id, sharePct: 100}]}});
  assert.equal(ok.status, 200);
  assert.equal(ok.data.total, 100);
  const view = (await ctx.api("/api/strategy", {cookie: gm.cookie})).data;
  const read = view.objectives.flatMap(item => item.keyResults).find(item => item.code === "KR-TEST");
  assert.equal(read.attributionTotal, 100);
  assert.equal(read.initiatives[0].currentShare, 100);
});

test("10 · استمرارية التسجيل: أحداث الجهاز دون تكرار، ونسخ واستعادة القاعدة", async () => {
  const running = (await ctx.api("/api/batches?status=running", {cookie: gm.cookie})).data
    .find(item => item.line_code === "BISC-L1");
  assert.ok(running);
  const before = (await ctx.api(`/api/batches/${running.id}`, {cookie: gm.cookie})).data.outputs
    .filter(row => row.kind === "good").reduce((sum, row) => sum + Number(row.qty), 0);
  const event = {deviceId: "tablet-bisc-01", events: [{clientEventId: `evt-${Date.now()}`, kind: "output.record",
    occurredAt: new Date(Date.now() - 60_000).toISOString(), payload: {batchId: running.id, kind: "good", qty: 10}}]};
  const first = await ctx.api("/api/sync/events", {method: "POST", cookie: operator.cookie, body: event});
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.accepted, 1);
  const retry = await ctx.api("/api/sync/events", {method: "POST", cookie: operator.cookie, body: event});
  assert.equal(retry.data.duplicates, 1, "الحدث نفسه لا يتكرر");
  assert.equal(retry.data.accepted, 0);
  const after = (await ctx.api(`/api/batches/${running.id}`, {cookie: gm.cookie})).data.outputs
    .filter(row => row.kind === "good").reduce((sum, row) => sum + Number(row.qty), 0);
  assert.equal(after, before + 10);

  const backup = join(root, "data", "test-workflow-backup.sqlite");
  rmSync(backup, {force: true});
  ctx.db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  const {openDb, one, count} = await import("../src/db.mjs");
  const restored = openDb(backup);
  assert.equal(Number(one(restored, "SELECT COUNT(*) AS n FROM batches").n), 6);
  assert.equal(Number(count(restored, "SELECT COUNT(*) AS n FROM device_events WHERE status='accepted'")), 1);
  restored.close();

  const syncStatus = (await ctx.api("/api/sync/status", {cookie: gm.cookie})).data;
  assert.ok(syncStatus.recent.length >= 1);
  assert.equal(syncStatus.counts.accepted, 1);
  assert.ok(syncStatus.pendingSuperBrain.length >= 1, "الرصد بانتظار Super Brain محفوظ محليًا");
});
