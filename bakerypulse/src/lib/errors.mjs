export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const bad = (message, details) => new HttpError(422, "VALIDATION", message, details);
export const forbidden = message => new HttpError(403, "FORBIDDEN", message ?? "هذا الإجراء خارج صلاحيات حسابك.");
export const notFound = message => new HttpError(404, "NOT_FOUND", message ?? "السجل غير موجود.");
export const conflict = (message, details) => new HttpError(409, "CONFLICT", message, details);
export const upstream = (message, details) => new HttpError(502, "UPSTREAM", message, details);

export function text(value, field, {max = 250, required = true, trim = true} = {}) {
  const result = typeof value === "string" ? (trim ? value.trim() : value) : "";
  if (!result) {
    if (!required) return "";
    throw bad(`الحقل مطلوب: ${field}`);
  }
  if (result.length > max) throw bad(`الحقل ${field} يتجاوز ${max} محرفًا.`);
  return result;
}

export function number(value, field, {min = -1e12, max = 1e12, required = true, integer = false} = {}) {
  if (value === null || value === undefined || value === "") {
    if (!required) return null;
    throw bad(`القيمة مطلوبة: ${field}`);
  }
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
    throw bad(`قيمة غير صالحة في ${field}.`);
  }
  return parsed;
}

export function oneOf(value, field, options) {
  if (!options.includes(value)) throw bad(`${field} يجب أن يكون أحد: ${options.join(", ")}`);
  return value;
}

export function isoDay(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))) {
    throw bad(`تاريخ غير صالح في ${field} (YYYY-MM-DD).`);
  }
  return value;
}

export function isoStamp(value, field, {required = true} = {}) {
  if (value === undefined || value === null || value === "") {
    if (!required) return null;
    throw bad(`الوقت مطلوب: ${field}`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw bad(`وقت غير صالح في ${field}.`);
  return date.toISOString();
}

export function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad(`${field} يجب أن يكون كائنًا.`);
  return value;
}

export function array(value, field, {min = 0, max = 500} = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw bad(`${field} يجب أن يحوي بين ${min} و${max} عنصرًا.`);
  }
  return value;
}

export function auditReason(value, field = "السبب") {
  const reason = text(value, field, {max: 400});
  if (reason.length < 12) throw bad(`${field} يجب أن يكون 12 محرفًا على الأقل لتوثيق الاستثناء.`);
  return reason;
}
