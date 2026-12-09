import assert from "node:assert/strict";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

const factoryDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Baghdad", year: "numeric", month: "2-digit", day: "2-digit",
});
const today = () => factoryDay.format(new Date());
const addDaysIso = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const localDate = iso => factoryDay.format(new Date(iso));
const minuteOfDay = iso => {
  const local = new Date(Date.parse(iso) + 3 * 3_600_000);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
};

test("الجدولة تحترم فجوة بين ورديتين ولا توزع وقتًا في الفجوة", async t => {
  const ctx = await startTestServer("scheduling-shifts");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");
  const item = ctx.db.prepare("SELECT id FROM items WHERE code='BISC-CHOC'").get();
  const day = today();

  // Isolated site/line with two 4-hour shifts and a four-hour gap between them.
  const siteId = crypto.randomUUID();
  ctx.db.prepare(`INSERT INTO sites (id, code, name, city, zone, timezone, currency)
    VALUES (?, 'GAP-SITE', 'موقع الفجوة', 'بغداد', 'صناعي', 'Asia/Baghdad', 'IQD')`)
    .run(siteId);
  const lineId = crypto.randomUUID();
  ctx.db.prepare(`INSERT INTO lines (id, site_id, code, name, family, ideal_units_per_hour,
    labor_rate_per_hour, overhead_rate_per_hour, energy_kwh_per_1000_units, energy_rate_per_kwh, active)
    VALUES (?, ?, 'GAP-L1', 'خط الورديتين', 'بسكويت', 1000, 0, 0, 0, 0, 1)`)
    .run(lineId, siteId);
  for (const [code, start, end] of [["A", 360, 600], ["B", 840, 1080]]) {
    ctx.db.prepare("INSERT INTO shifts (id, site_id, code, name, start_min, end_min) VALUES (?, ?, ?, ?, ?, ?)")
      .run(crypto.randomUUID(), siteId, code, `وردية ${code}`, start, end);
  }
  ctx.db.prepare(`INSERT INTO work_orders (id, code, plan_id, site_id, line_id, item_id, recipe_id,
    qty_planned, due_date, erp_status, status)
    VALUES (?, 'WO-GAP-1', NULL, ?, ?, ?, NULL, 6000, ?, 'released', 'open')`)
    .run(crypto.randomUUID(), siteId, lineId, item.id, day);

  const response = await ctx.api("/api/schedule?days=1", {cookie});
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const assignments = response.data.assignments.filter(row => row.line === "GAP-L1");
  assert.equal(assignments.length, 2, "الأمر يمتد على الورديتين مع فاصل بينهما");

  const first = assignments[0];
  const second = assignments[1];
  assert.equal(minuteOfDay(first.startAt), 360, "يبدأ في 06:00");
  assert.equal(minuteOfDay(first.endAt), 600, "ينتهي عند نهاية الوردية الأولى 10:00");
  assert.equal(minuteOfDay(second.startAt), 840, "يستأنف في 14:00 بعد الفجوة");
  assert.equal(minuteOfDay(second.endAt), 975, "ينتهي في 16:15 داخل الوردية الثانية");
  assert.equal(second.startAt >= first.endAt, true);
  assert.equal(Date.parse(second.startAt) - Date.parse(first.endAt), 4 * 3_600_000,
    "الفجوة أربع ساعات كاملة غير محسوبة طاقة");

  for (const row of assignments) {
    const start = minuteOfDay(row.startAt);
    const end = minuteOfDay(row.endAt);
    assert.ok(end <= 600 || start >= 840, `التوزيع ${start}-${end} لا يدخل الفجوة 10:00–14:00`);
  }
  assert.equal(assignments.reduce((sum, row) => sum + row.qty, 0), 6000);
  const summary = response.data.orders.find(row => row.code === "WO-GAP-1");
  assert.equal(summary.status, "scheduled");
  assert.equal(summary.remainingQty, 0);

  const line = response.data.lines.find(row => row.line === "GAP-L1");
  assert.equal(line.shiftWindowCount, 2);
  assert.equal(line.shiftMinutesPerDay, 480);
  assert.equal(line.availableHours, 8);
});

test("الجدولة تحسب الوردية الليلية عبر منتصف الليل ولا تمنح طاقة في الفجوة النهارية", async t => {
  const ctx = await startTestServer("scheduling-night-shift");
  t.after(async () => { await ctx.close(); });
  const {cookie} = await ctx.login("gm");
  const item = ctx.db.prepare("SELECT id FROM items WHERE code='BISC-CHOC'").get();
  const day = today();
  const tomorrow = addDaysIso(day, 1);

  // Isolated site/line with a single 22:00–06:00 shift that ends on the next date.
  const siteId = crypto.randomUUID();
  ctx.db.prepare(`INSERT INTO sites (id, code, name, city, zone, timezone, currency)
    VALUES (?, 'NIGHT-SITE', 'موقع الوردية الليلية', 'بغداد', 'صناعي', 'Asia/Baghdad', 'IQD')`)
    .run(siteId);
  const lineId = crypto.randomUUID();
  ctx.db.prepare(`INSERT INTO lines (id, site_id, code, name, family, ideal_units_per_hour,
    labor_rate_per_hour, overhead_rate_per_hour, energy_kwh_per_1000_units, energy_rate_per_kwh, active)
    VALUES (?, ?, 'NIGHT-L1', 'خط الوردية الليلية', 'بسكويت', 1000, 0, 0, 0, 0, 1)`)
    .run(lineId, siteId);
  ctx.db.prepare("INSERT INTO shifts (id, site_id, code, name, start_min, end_min) VALUES (?, ?, 'N', 'وردية ليلية', ?, ?)")
    .run(crypto.randomUUID(), siteId, 22 * 60, 6 * 60);
  ctx.db.prepare(`INSERT INTO work_orders (id, code, plan_id, site_id, line_id, item_id, recipe_id,
    qty_planned, due_date, erp_status, status)
    VALUES (?, 'WO-NIGHT-1', NULL, ?, ?, ?, NULL, 12000, ?, 'released', 'open')`)
    .run(crypto.randomUUID(), siteId, lineId, item.id, tomorrow);

  // Two planning dates: one 8-hour night window each, 16 hours of daytime gap.
  const response = await ctx.api("/api/schedule?days=2", {cookie});
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const assignments = response.data.assignments.filter(row => row.line === "NIGHT-L1");
  assert.equal(assignments.length, 2, "أمر واحد يوزع على ليلتين");

  const [first, second] = assignments;
  // The first window opens at 22:00 on the first date and closes at 06:00 the next.
  assert.equal(localDate(first.windowStartAt), day, "بداية النافذة في اليوم الأول");
  assert.equal(localDate(first.windowEndAt), tomorrow, "نهاية النافذة في اليوم التالي");
  assert.equal(minuteOfDay(first.startAt), 22 * 60, "يبدأ في 22:00");
  assert.equal(localDate(first.endAt), tomorrow, "النافذة تعبر منتصف الليل إلى التاريخ التالي");
  assert.equal(minuteOfDay(first.endAt), 6 * 60, "النافذة تنتهي 06:00 من الغد");
  assert.equal(Date.parse(first.endAt) - Date.parse(first.startAt), 8 * 3_600_000,
    "طاقة الليلة الأولى ثماني ساعات كاملة عبر تاريخين");
  assert.equal(first.qty, 7750, "7750 وحدة بعد 15 دقيقة تجهيز داخل النافذة");

  // Daytime 06:00–22:00 is a gap, so the second run waits for the next night.
  assert.equal(minuteOfDay(second.startAt), 22 * 60, "يستأنف 22:00 من اليوم التالي");
  assert.equal(localDate(second.startAt), tomorrow);
  assert.equal(Date.parse(second.startAt) - Date.parse(first.endAt), 16 * 3_600_000,
    "الفجوة النهارية ست عشرة ساعة غير محسوبة طاقة");
  assert.equal(minuteOfDay(second.endAt), 2 * 60 + 15, "ينتهي 02:15");
  assert.equal(localDate(second.endAt), addDaysIso(day, 2));
  assert.equal(second.qty, 4250);

  for (const row of assignments) {
    const start = minuteOfDay(row.startAt);
    const end = minuteOfDay(row.endAt);
    const wraps = localDate(row.endAt) !== localDate(row.startAt);
    assert.ok(wraps || (start >= 22 * 60), `التوزيع ${start}-${end} خارج الوردية الليلية`);
    assert.equal(row.windowEndAt > row.windowStartAt, true, "النافذة معرفة بوقت مطلق");
  }
  assert.equal(assignments.reduce((sum, row) => sum + row.qty, 0), 12000);

  const line = response.data.lines.find(row => row.line === "NIGHT-L1");
  assert.equal(line.shiftWindowCount, 2, "نافذة ليلية واحدة لكل تاريخ");
  assert.equal(line.shiftMinutesPerDay, 480, "الوردية الليلية 8 ساعات لا 24");
  assert.equal(line.availableHours, 16, "ليلتان × 8 ساعات");
  assert.equal(line.shiftWindows[0].startMinute, 22 * 60);
  assert.equal(line.shiftWindows[0].endMinute, 6 * 60);
  const summary = response.data.orders.find(row => row.code === "WO-NIGHT-1");
  assert.equal(summary.status, "scheduled");
  assert.equal(summary.remainingQty, 0);
});
