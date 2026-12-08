import {config} from "../config.mjs";

export const nowIso = () => new Date().toISOString();

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit",
});
const timeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: config.timezone, hour: "2-digit", minute: "2-digit", hour12: false,
});

export function dayOf(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return dayFormatter.format(date);
}

export const today = () => dayOf(new Date());

export function timeOf(value = new Date()) {
  return timeFormatter.format(value instanceof Date ? value : new Date(value));
}

export function addDays(day, count) {
  const date = new Date(`${String(day).slice(0, 10)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function isDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && addDays(value, 0) === value;
}

export function minutesBetween(startIso, endIso) {
  const minutes = (new Date(endIso).getTime() - new Date(startIso).getTime()) / 60_000;
  return Number.isFinite(minutes) ? Math.max(0, Math.round(minutes * 100) / 100) : 0;
}

/** Start minute of the factory day for an ISO timestamp, in factory time. */
export function minuteOfDay(iso) {
  const [hour, minute] = timeOf(iso).split(":").map(Number);
  return hour * 60 + minute;
}

/** Shift covering a timestamp, including overnight shifts. */
export function shiftAt(shifts, iso) {
  const minute = minuteOfDay(iso);
  for (const shift of shifts) {
    if (shift.start_min <= shift.end_min) {
      if (minute >= shift.start_min && minute < shift.end_min) return shift;
    } else if (minute >= shift.start_min || minute < shift.end_min) return shift;
  }
  return undefined;
}

/** Factory wall clock (Asia/Baghdad, UTC+03:00, no daylight saving) to a UTC instant. */
export function isoAt(day, minutes) {
  const base = new Date(`${day}T00:00:00+03:00`);
  return new Date(base.getTime() + minutes * 60_000).toISOString();
}

export function rangeDays(from, to) {
  const days = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}
