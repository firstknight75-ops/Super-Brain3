import {many, one} from "../db.mjs";
import {today, addDays} from "../lib/time.mjs";
import {bad, number} from "../lib/errors.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const DAY_MS = 86_400_000;
const TZ_OFFSET = "+03:00"; // factory timezone (Asia/Baghdad, no DST)

/**
 * Absolute capacity windows for the whole horizon. A night shift that starts
 * on one date ends on the next, and overlapping shifts are merged so capacity
 * is never counted twice. Gaps between shifts stay as gaps.
 */
function shiftCapacity(db, siteId, dates) {
  const shifts = many(db, "SELECT * FROM shifts WHERE site_id=? ORDER BY start_min", siteId);
  const horizonStart = Date.parse(`${dates[0]}T00:00:00${TZ_OFFSET}`);
  const windows = [];
  for (const date of dates) {
    const midnight = Date.parse(`${date}T00:00:00${TZ_OFFSET}`);
    for (const shift of shifts) {
      const start = midnight + Number(shift.start_min) * 60_000;
      let end = midnight + Number(shift.end_min) * 60_000;
      if (end <= start) end += DAY_MS;
      // Keep a shift that starts inside the horizon whole, even when its
      // overnight tail ends after the last planning date.
      const from = Math.max(start, horizonStart);
      if (end > from) windows.push({start: from, end});
    }
  }
  windows.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const window of windows) {
    const last = merged.at(-1);
    if (last && window.start <= last.end) last.end = Math.max(last.end, window.end);
    else merged.push({...window});
  }
  const dailyMinutes = shifts.reduce((sum, shift) => {
    const end = shift.end_min <= shift.start_min ? shift.end_min + 1440 : shift.end_min;
    return sum + (end - shift.start_min);
  }, 0);
  return {
    windows: merged, minutes: merged.reduce((sum, window) => sum + (window.end - window.start) / 60_000, 0),
    dailyMinutes, startMin: shifts.length ? Math.min(...shifts.map(shift => shift.start_min)) : 360,
    shifts: shifts.map(shift => ({code: shift.code, startMinute: shift.start_min, endMinute: shift.end_min})),
  };
}

function cursorFor(capacity, blockMinutes) {
  const state = {index: 0, used: 0};
  let block = Math.max(0, blockMinutes);
  while (block > 0.001 && state.index < capacity.windows.length) {
    const window = capacity.windows[state.index];
    const minutes = (window.end - window.start) / 60_000;
    const available = minutes - state.used;
    if (available <= 0.001) { state.index += 1; state.used = 0; continue; }
    const consume = Math.min(block, available);
    state.used += consume;
    block -= consume;
    if (state.used >= minutes - 0.001) { state.index += 1; state.used = 0; }
  }
  return state;
}

function localDay(ms) {
  return new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Finite-capacity, due-date-first schedule over the remaining quantities of
 * open work orders. Every run is placed inside a real shift window; time in a
 * gap between shifts is never treated as capacity.
 */
export function scheduleBoard(db, {from, days = 7, user} = {}) {
  const start = from ?? today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw bad("تاريخ بداية الجدولة غير صالح.");
  const horizon = number(days, "أيام الجدولة", {min: 1, max: 31, integer: true});
  const dates = Array.from({length: horizon}, (_, index) => addDays(start, index));
  const endDate = dates.at(-1);
  let lines = many(db, `SELECT * FROM lines WHERE active=1 ORDER BY code`);
  if (user && !["executive", "admin"].includes(user.role)) {
    const scope = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
    if (scope.length) lines = lines.filter(line => scope.includes(line.id));
  }
  const capacity = new Map(lines.map(line => [line.id, shiftCapacity(db, line.site_id, dates)]));
  const openCorrective = many(db, `SELECT m.line_id, COUNT(*) AS n FROM maintenance_orders mo
    JOIN equipment e ON e.id=mo.equipment_id JOIN machines m ON m.id=e.machine_id
    WHERE mo.status='open' AND mo.kind='corrective' GROUP BY m.line_id`);
  const maintenanceHours = new Map(openCorrective.map(row => [row.line_id, Number(row.n) * 4]));
  const cursors = new Map(lines.map(line => [line.id,
    cursorFor(capacity.get(line.id), (maintenanceHours.get(line.id) ?? 0) * 60)]));

  const orders = many(db, `SELECT wo.*, i.code AS item_code, i.name AS item_name, i.uom, l.code AS line_code
    FROM work_orders wo JOIN items i ON i.id=wo.item_id JOIN lines l ON l.id=wo.line_id
    WHERE wo.status<>'closed' AND wo.due_date<=? ORDER BY wo.due_date, wo.code`, endDate)
    .filter(order => lines.some(line => line.id === order.line_id));

  const remainingFor = order => {
    const planned = Number(one(db, `SELECT COALESCE(SUM(planned_qty),0) AS qty FROM batches
      WHERE work_order_id=? AND status NOT IN ('closed','merged')`, order.id).qty);
    return Math.max(0, Number(order.qty_planned) - planned);
  };

  const assignments = [];
  const summaries = [];
  const lastItemByLine = new Map();
  for (const order of orders) {
    const line = lines.find(row => row.id === order.line_id);
    const cap = capacity.get(line.id);
    const cursor = cursors.get(line.id);
    let remaining = remainingFor(order);
    if (remaining <= 0.001) {
      summaries.push({orderId: order.id, code: order.code, item: order.item_name, line: line.code,
        dueDate: order.due_date, plannedQty: Number(order.qty_planned), remainingQty: 0,
        scheduledQty: 0, status: "already_planned", late: false, note: "لا كمية متبقية غير مجدولة."});
      continue;
    }
    const rate = Number(line.ideal_units_per_hour);
    let setup = lastItemByLine.get(line.id) && lastItemByLine.get(line.id) !== order.item_id ? 45 : 15;
    let scheduledQty = 0;
    let endAt = null;
    let late = false;
    let guard = 0;
    while (remaining > 0.001 && cursor.index < cap.windows.length && guard++ < 10_000) {
      const window = cap.windows[cursor.index];
      const windowMinutes = (window.end - window.start) / 60_000;
      const available = windowMinutes - cursor.used;
      if (available <= 0.001) { cursor.index += 1; cursor.used = 0; continue; }
      const usedBefore = cursor.used;
      const effectiveSetup = Math.min(setup, available);
      const runAvailable = available - effectiveSetup;
      const qty = runAvailable > 0.001 && rate > 0
        ? Math.min(remaining, runAvailable / 60 * rate) : 0;
      if (qty <= 0.001) {
        // The remaining window only holds setup time; consume it and move on.
        cursor.used += effectiveSetup;
        setup -= effectiveSetup;
        if (cursor.used >= windowMinutes - 0.001) { cursor.index += 1; cursor.used = 0; }
        continue;
      }
      const runMinutes = qty / rate * 60;
      const startMs = window.start + usedBefore * 60_000;
      const endMs = startMs + (effectiveSetup + runMinutes) * 60_000;
      const dueMs = Date.parse(`${order.due_date}T23:59:59${TZ_OFFSET}`);
      const segmentLate = endMs > dueMs;
      late = late || segmentLate;
      assignments.push({orderId: order.id, orderCode: order.code, item: order.item_name,
        itemCode: order.item_code, line: line.code, day: localDay(startMs),
        qty: round(qty), startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(),
        hours: round((effectiveSetup + runMinutes) / 60), minutes: round(effectiveSetup + runMinutes),
        setupMinutes: effectiveSetup, unitsPerHour: rate, late: segmentLate, dueDate: order.due_date,
        windowStartAt: new Date(window.start).toISOString(), windowEndAt: new Date(window.end).toISOString()});
      cursor.used += effectiveSetup + runMinutes;
      remaining -= qty;
      scheduledQty += qty;
      setup = 0;
      endAt = new Date(endMs).toISOString();
      if (cursor.used >= windowMinutes - 0.001) { cursor.index += 1; cursor.used = 0; }
    }
    lastItemByLine.set(line.id, order.item_id);
    summaries.push({orderId: order.id, code: order.code, item: order.item_name, line: line.code,
      dueDate: order.due_date, plannedQty: Number(order.qty_planned), remainingQty: round(remaining),
      scheduledQty: round(scheduledQty), status: remaining > 0.001 ? "partially_scheduled" : "scheduled",
      late, endAt, erpStatus: order.erp_status,
      note: remaining > 0.001 ? "نوافذ الورديات في الأفق لا تكفي؛ وسّع الأفق أو أضف وردية." : null});
  }

  const lineViews = lines.map(line => {
    const cap = capacity.get(line.id);
    const blockMinutes = Math.min((maintenanceHours.get(line.id) ?? 0) * 60, cap.minutes);
    const availableMinutes = Math.max(0, cap.minutes - blockMinutes);
    const scheduledMinutes = assignments.filter(row => row.line === line.code)
      .reduce((sum, row) => sum + (row.minutes ?? 0), 0);
    return {lineId: line.id, line: line.code, name: line.name, idealUnitsPerHour: Number(line.ideal_units_per_hour),
      shiftMinutesPerDay: cap.dailyMinutes, shiftStartMinute: cap.startMin,
      shiftWindows: cap.shifts, shiftWindowCount: cap.windows.length,
      maintenanceBlockHours: (maintenanceHours.get(line.id) ?? 0),
      availableHours: round(availableMinutes / 60), scheduledHours: round(scheduledMinutes / 60),
      utilizationPct: availableMinutes > 0 ? round(scheduledMinutes / availableMinutes * 100, 1) : null,
      scheduledUnits: round(assignments.filter(row => row.line === line.code).reduce((sum, row) => sum + row.qty, 0))};
  });
  const lateOrders = summaries.filter(row => row.late).map(row => ({code: row.code, dueDate: row.dueDate,
    line: row.line, endAt: row.endAt, note: "ينتهي بعد موعد الاستحقاق."}));
  const unscheduled = summaries.filter(row => row.remainingQty > 0.001)
    .map(row => ({code: row.code, line: row.line, remainingQty: row.remainingQty, dueDate: row.dueDate}));
  return {from: start, to: endDate, days: horizon, lines: lineViews, assignments,
    orders: summaries, lateOrders, unscheduled,
    totals: {orders: summaries.length, scheduledOrders: summaries.filter(row => row.scheduledQty > 0).length,
      scheduledUnits: round(summaries.reduce((sum, row) => sum + row.scheduledQty, 0)),
      remainingUnits: round(unscheduled.reduce((sum, row) => sum + row.remainingQty, 0)),
      lateOrders: lateOrders.length, utilizationPct: lineViews.length
        ? round(lineViews.reduce((sum, row) => sum + (row.utilizationPct ?? 0), 0) / lineViews.length, 1) : null},
    assumptions: ["التوزيع داخل نوافذ الورديات الفعلية؛ الفجوات بين الورديات لا تُحسب طاقة.",
      "الوردية الليلية تُحسب عبر منتصف الليل، والورديات المتداخلة تُدمج دون مضاعفة.",
      "زمن تغيير الصنف ٤٥ دقيقة، و١٥ دقيقة لأول أمر على الخط.",
      "أمر إصلاح مفتوح يحجب ٤ ساعات من أول نافذة متاحة.",
      "الجدولة لا تنشئ دفعات ولا تحجز مواد."],
  };
}
