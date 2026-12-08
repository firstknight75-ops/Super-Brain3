import {many, one} from "../db.mjs";
import {today, addDays} from "../lib/time.mjs";
import {bad, number} from "../lib/errors.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const DAY_MS = 86_400_000;
const TZ_OFFSET = "+03:00"; // factory timezone (Asia/Baghdad, no DST)

function shiftCapacity(db, siteId) {
  const shifts = many(db, "SELECT * FROM shifts WHERE site_id=? ORDER BY start_min", siteId);
  const durations = shifts.map(shift => {
    const end = shift.end_min <= shift.start_min ? shift.end_min + 1440 : shift.end_min;
    return end - shift.start_min;
  });
  const startMin = shifts.length ? Math.min(...shifts.map(shift => shift.start_min)) : 360;
  return {minutes: durations.reduce((sum, value) => sum + value, 0), startMin, shifts};
}

function dayStart(date, startMin) {
  return Date.parse(`${date}T00:00:00${TZ_OFFSET}`) + startMin * 60_000;
}

/**
 * Finite-capacity, due-date-first schedule over the remaining quantities of
 * open work orders. It is a planning view: it does not create or move batches.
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
  const capacity = new Map(lines.map(line => [line.id, shiftCapacity(db, line.site_id)]));
  const openCorrective = many(db, `SELECT m.line_id, COUNT(*) AS n FROM maintenance_orders mo
    JOIN equipment e ON e.id=mo.equipment_id JOIN machines m ON m.id=e.machine_id
    WHERE mo.status='open' AND mo.kind='corrective' GROUP BY m.line_id`);
  const maintenanceHours = new Map(openCorrective.map(row => [row.line_id, Number(row.n) * 4]));
  const busy = new Map(lines.map(line => [line.id, new Map()]));
  for (const line of lines) {
    const block = (maintenanceHours.get(line.id) ?? 0) * 60;
    if (block > 0) busy.get(line.id).set(dates[0], block);
  }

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
  let lastItemByLine = new Map();
  for (const order of orders) {
    const line = lines.find(row => row.id === order.line_id);
    const cap = capacity.get(line.id);
    let remaining = remainingFor(order);
    if (remaining <= 0.001) {
      summaries.push({orderId: order.id, code: order.code, item: order.item_name, line: line.code,
        dueDate: order.due_date, plannedQty: Number(order.qty_planned), remainingQty: 0,
        scheduledQty: 0, status: "already_planned", late: false, note: "لا كمية متبقية غير مجدولة."});
      continue;
    }
    const rate = Number(line.ideal_units_per_hour);
    const setupMinutes = lastItemByLine.get(line.id) && lastItemByLine.get(line.id) !== order.item_id ? 45 : 15;
    let setup = setupMinutes;
    let scheduledQty = 0;
    let endAt = null;
    let late = false;
    for (const date of dates) {
      if (remaining <= 0.001) break;
      const base = dayStart(date, cap.startMin);
      const usedMinutes = busy.get(line.id).get(date) ?? 0;
      const availableMinutes = cap.minutes - usedMinutes;
      if (availableMinutes <= 0) continue;
      const effectiveSetup = Math.min(setup, availableMinutes);
      const runAvailable = availableMinutes - effectiveSetup;
      if (runAvailable <= 0) continue;
      const qty = Math.min(remaining, runAvailable / 60 * rate);
      if (qty <= 0.001) continue;
      const runMinutes = qty / rate * 60;
      const startMs = base + usedMinutes * 60_000;
      const endMs = startMs + (effectiveSetup + runMinutes) * 60_000;
      const dueMs = Date.parse(`${order.due_date}T23:59:59${TZ_OFFSET}`);
      const segmentLate = endMs > dueMs;
      late = late || segmentLate;
      assignments.push({orderId: order.id, orderCode: order.code, item: order.item_name,
        itemCode: order.item_code, line: line.code, day: date,
        qty: round(qty), startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(),
        hours: round((effectiveSetup + runMinutes) / 60), setupMinutes: effectiveSetup,
        unitsPerHour: rate, late: segmentLate, dueDate: order.due_date});
      busy.get(line.id).set(date, usedMinutes + effectiveSetup + runMinutes);
      remaining -= qty;
      scheduledQty += qty;
      setup = 0;
      endAt = new Date(endMs).toISOString();
    }
    lastItemByLine.set(line.id, order.item_id);
    summaries.push({orderId: order.id, code: order.code, item: order.item_name, line: line.code,
      dueDate: order.due_date, plannedQty: Number(order.qty_planned), remainingQty: round(remaining),
      scheduledQty: round(scheduledQty), status: remaining > 0.001 ? "partially_scheduled" : "scheduled",
      late, endAt, erpStatus: order.erp_status,
      note: remaining > 0.001 ? "الطاقة المتاحة في الأفق لا تكفي؛ وسّع الأفق أو أضف وردية." : null});
  }

  const lineViews = lines.map(line => {
    const cap = capacity.get(line.id);
    const totalMinutes = cap.minutes * horizon;
    const used = [...busy.get(line.id).values()].reduce((sum, value) => sum + value, 0);
    return {lineId: line.id, line: line.code, name: line.name, idealUnitsPerHour: Number(line.ideal_units_per_hour),
      shiftMinutesPerDay: cap.minutes, shiftStartMinute: cap.startMin,
      maintenanceBlockHours: (maintenanceHours.get(line.id) ?? 0),
      availableHours: round(totalMinutes / 60), scheduledHours: round(used / 60),
      utilizationPct: totalMinutes > 0 ? round(used / totalMinutes * 100, 1) : null,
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
    assumptions: ["الطاقة من ساعات الورديات المعتمدة لكل معمل.", "زمن تغيير الصنف 45 دقيقة، و15 دقيقة لأول أمر على الخط.",
      "أمر إصلاح مفتوح يحجب 4 ساعات في أول يوم.", "الجدولة لا تنشئ دفعات ولا تحجز مواد."],
  };
}
