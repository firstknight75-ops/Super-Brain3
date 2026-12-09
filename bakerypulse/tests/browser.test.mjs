import test, {before, after} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {rmSync} from "node:fs";
import {join, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";

const root = resolve(import.meta.dirname, "..");
const marker = `BROWSER-${Date.now()}`;
const dbPath = join(root, "data", "test-browser.sqlite");
const serverLog = [];

let server;
let baseUrl;
let browser;
let context;
let page;
let batchId;
let beforeGood;
const pageErrors = [];

async function freePort() {
  const socket = createServer();
  await new Promise(resolvePromise => socket.listen(0, "127.0.0.1", resolvePromise));
  const port = socket.address().port;
  await new Promise(resolvePromise => socket.close(resolvePromise));
  return port;
}

function startServer(port) {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: root,
    env: {...process.env, PORT: String(port), HOSTNAME_BIND: "127.0.0.1",
      BP_DB_PATH: dbPath, BP_SEED_DEMO: "1", BP_AUTOSYNC: "0", BP_SECURE_COOKIES: "0",
      BP_TRUSTED_ORIGINS: `http://127.0.0.1:${port}`},
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", chunk => serverLog.push(String(chunk)));
  child.stderr.on("data", chunk => serverLog.push(String(chunk)));
  return child;
}

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
  }
  throw new Error(`الخادم لم يبدأ.\n${serverLog.join("")}`);
}

async function waitForServerDown() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try { await fetch(`${baseUrl}/api/health`, {signal: AbortSignal.timeout(500)}); }
    catch { return; }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  throw new Error("الخادم ما زال يستجيب بعد الإيقاف.");
}

function stopServer() {
  return new Promise(resolvePromise => {
    if (!server || server.exitCode !== null) return resolvePromise();
    server.once("exit", () => resolvePromise());
    server.kill("SIGTERM");
  });
}

function rows(sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(...params); }
  finally { db.close(); }
}

function scalar(sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).get(...params); }
  finally { db.close(); }
}

async function queueLength() {
  return page.evaluate(() => JSON.parse(localStorage.getItem("bp.offline.events") ?? "[]").length);
}

async function recordOutput(qty, reason) {
  await page.click("#quick-output");
  await page.waitForSelector("#modal-form");
  await page.selectOption('#modal-form select[name="kind"]', "good");
  await page.fill('#modal-form input[name="qty"]', String(qty));
  await page.fill('#modal-form input[name="reasonCode"]', reason);
  await page.click('#modal-form button[type="submit"]');
  await page.waitForSelector("#modal-form", {state: "detached", timeout: 20_000});
  await page.waitForTimeout(300);
}

async function recordDowntime(reason, minutes) {
  await page.click("#quick-downtime");
  await page.waitForSelector("#modal-form");
  await page.fill('#modal-form input[name="reasonCode"]', reason);
  const now = new Date();
  const fmt = date => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await page.fill('#modal-form input[name="startedAt"]', fmt(new Date(now.getTime() - (minutes + 5) * 60_000)));
  await page.fill('#modal-form input[name="endedAt"]', fmt(new Date(now.getTime() - 5 * 60_000)));
  await page.click('#modal-form button[type="submit"]');
  await page.waitForSelector("#modal-form", {state: "detached", timeout: 20_000});
  await page.waitForTimeout(300);
}

before(async () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, {force: true});
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = startServer(port);
  await waitForServer();

  const {chromium} = await import("playwright");
  try {
    browser = await chromium.launch({headless: true});
  } catch (error) {
    // Distroless CI images often lack glib/nss. The serverless Chromium build
    // ships those libraries, so the same test runs without root/apt.
    const {default: lambdaChromium} = await import("@sparticuz/chromium");
    browser = await chromium.launch({
      headless: true,
      executablePath: await lambdaChromium.executablePath(),
      args: lambdaChromium.args,
    });
  }
  context = await browser.newContext();
  page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.stack || String(error)));

  await page.goto(baseUrl);
  await page.fill("#login-username", "gm");
  await page.fill("#login-password", "BakeryPulse!1");
  await page.getByRole("button", {name: "دخول إلى المعمل"}).click();
  await page.waitForSelector("#nav a", {timeout: 20_000}).catch(async () => {
    throw new Error(`فشل الدخول إلى الواجهة.\n${await page.locator("body").innerText()}`);
  });
  const running = await page.evaluate(async () =>
    (await (await fetch("/api/batches?status=running")).json())[0]);
  assert.ok(running?.id, "دفعة قيد التشغيل موجودة في البذرة");
  batchId = running.id;
  beforeGood = Number(scalar("SELECT COALESCE(SUM(qty),0) AS n FROM batch_outputs WHERE batch_id=? AND kind='good'", batchId).n);
  await page.goto(`${baseUrl}/#/batches/${batchId}`);
  await page.waitForSelector("#quick-output", {timeout: 20_000});
});

after(async () => {
  if (browser) await browser.close();
  await stopServer();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, {force: true});
});

test("المتصفح: إنتاج وتوقف أونلاين، ثم انقطاع الخادم ومزامنة كل حدث مرة واحدة", {timeout: 120_000}, async () => {
  await recordOutput(11, `${marker}-ONLINE-OUT`);
  await recordDowntime(`${marker}-ONLINE-DT`, 5);

  const onlineOut = scalar("SELECT COUNT(*) AS n FROM batch_outputs WHERE reason_code=?", `${marker}-ONLINE-OUT`).n;
  const onlineDt = scalar("SELECT COUNT(*) AS n FROM batch_downtime WHERE reason_code=?", `${marker}-ONLINE-DT`).n;
  assert.equal(onlineOut, 1);
  assert.equal(onlineDt, 1);
  assert.equal(await queueLength(), 0);

  await stopServer();
  await waitForServerDown();

  await recordOutput(17, `${marker}-OFFLINE-OUT`);
  await recordDowntime(`${marker}-OFFLINE-DT`, 3);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("bp.offline.events") ?? "[]").length === 2);
  assert.equal(await queueLength(), 2);
  assert.match(await page.textContent("#sync-pill"), /حدث/);
  assert.equal(scalar("SELECT COUNT(*) AS n FROM batch_outputs WHERE reason_code=?", `${marker}-OFFLINE-OUT`).n, 0,
    "لا يصل حدث إلى القاعدة أثناء توقف الخادم");
  assert.equal(scalar("SELECT COUNT(*) AS n FROM batch_downtime WHERE reason_code=?", `${marker}-OFFLINE-DT`).n, 0);

  server = startServer(new URL(baseUrl).port);
  await waitForServer();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("bp.offline.events") ?? "[]").length === 0,
    null, {timeout: 20_000});
  await page.waitForTimeout(500);

  assert.equal(await queueLength(), 0);
  for (const reason of [`${marker}-OFFLINE-OUT`, `${marker}-ONLINE-OUT`]) {
    assert.equal(scalar("SELECT COUNT(*) AS n FROM batch_outputs WHERE reason_code=?", reason).n, 1, reason);
  }
  for (const reason of [`${marker}-OFFLINE-DT`, `${marker}-ONLINE-DT`]) {
    assert.equal(scalar("SELECT COUNT(*) AS n FROM batch_downtime WHERE reason_code=?", reason).n, 1, reason);
  }
  const events = rows("SELECT client_event_id, status, error, payload FROM device_events WHERE payload LIKE ?", `%${marker}%`);
  assert.equal(events.length, 4, "أربعة أحداث جهاز فقط");
  assert.ok(events.every(event => event.status === "accepted" && !event.error), JSON.stringify(events));
  assert.equal(new Set(events.map(event => event.client_event_id)).size, 4, "مفاتيح الأحداث فريدة");

  const good = Number(scalar("SELECT COALESCE(SUM(qty),0) AS n FROM batch_outputs WHERE batch_id=? AND kind='good'", batchId).n);
  assert.equal(good, beforeGood + 28, "لا تتكرر الكميات بعد المزامنة");
  const shown = Number((await page.textContent(".kpi.ok .value"))
    .replace(/[٠-٩]/g, digit => "٠١٢٣٤٥٦٧٨٩".indexOf(digit)).replace(/[^\d]/g, ""));
  assert.equal(shown, good, "واجهة الدفعة تعرض الإجمالي نفسه");

  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(700);
  const afterRetry = scalar("SELECT COUNT(*) AS n FROM device_events WHERE payload LIKE ?", `%${marker}%`).n;
  assert.equal(afterRetry, 4, "إعادة المزامنة لا تضيف أحداثًا");
  assert.equal(scalar("SELECT COUNT(*) AS n FROM batch_outputs WHERE reason_code=?", `${marker}-OFFLINE-OUT`).n, 1);
  assert.deepEqual(pageErrors, []);
});
