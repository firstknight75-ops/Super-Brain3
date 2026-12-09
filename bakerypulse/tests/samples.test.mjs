import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {startTestServer} from "./helpers.mjs";

const root = resolve(import.meta.dirname, "..");
const samples = join(root, "data", "samples");
let ctx;
let planner;

before(async () => {
  ctx = await startTestServer("samples");
  planner = await ctx.login("planner");
});
after(async () => { await ctx.close(); });

const kinds = [
  ["plan", "plan.csv"], ["recipe", "recipe.csv"], ["materials", "materials.csv"],
  ["standardCosts", "standard-costs.csv"], ["invoices", "invoices.csv"], ["deliveries", "deliveries.csv"],
];

async function importFile(kind, fileName) {
  const csvText = readFileSync(join(samples, fileName), "utf8");
  const preview = await ctx.api("/api/imports/preview", {method: "POST", cookie: planner.cookie,
    body: {kind, csvText, fileName}});
  assert.equal(preview.status, 200, `${fileName}: ${JSON.stringify(preview.data)}`);
  assert.equal(preview.data.ready, true, `${fileName}: ${JSON.stringify(preview.data.errors)}`);
  const commit = await ctx.api("/api/imports/commit", {method: "POST", cookie: planner.cookie,
    body: {kind, csvText, fileName, mapping: preview.data.mapping, token: preview.data.token}});
  assert.equal(commit.status, 200, `${fileName}: ${JSON.stringify(commit.data)}`);
  return commit.data;
}

test("ملفات العينة الستة تستورد وتعيد الاستيراد دون تكرار", async () => {
  const first = {};
  for (const [kind, file] of kinds) first[kind] = await importFile(kind, file);
  assert.equal(first.plan.reconciliation.inserted, 3);
  assert.equal(first.materials.reconciliation.inserted, 4);
  assert.equal(first.recipe.outcomes.filter(row => row.action === "inserted").length, 7);
  assert.equal(first.invoices.reconciliation.inserted, 4);
  assert.equal(first.deliveries.reconciliation.inserted, 3);

  const second = {};
  for (const [kind, file] of kinds) second[kind] = await importFile(kind, file);
  assert.equal(second.materials.reconciliation.inserted, 0, "إعادة استيراد التشغيلات لا تكرر الكمية");
  assert.ok(second.recipe.outcomes.every(row => row.action === "skipped"));
  assert.equal(second.deliveries.reconciliation.inserted, 0);
});

test("خطة العينة جاهزة للأوامر الثلاثة والمواد كافية", async () => {
  const plan = (await ctx.api("/api/plan?from=2026-12-01&to=2026-12-31", {cookie: planner.cookie})).data;
  for (const code of ["WO-SAMPLE-B1", "WO-SAMPLE-W1", "WO-SAMPLE-C1"]) {
    const order = plan.orders.find(item => item.code === code);
    assert.ok(order, code);
    const readiness = (await ctx.api(`/api/work-orders/${order.id}/readiness?qty=${order.qty_planned}`, {cookie: planner.cookie})).data;
    assert.equal(readiness.ready, true, `${code}: ${JSON.stringify(readiness.blockers)}`);
    assert.equal(readiness.recipeVersion.status, "approved");
  }
});
