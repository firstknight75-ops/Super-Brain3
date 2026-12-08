import {createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual} from "node:crypto";
import {config} from "../config.mjs";
import {insert, many, one, json} from "../db.mjs";
import {nowIso} from "./time.mjs";
import {forbidden, HttpError} from "./errors.mjs";

export const ROLE_LABELS = {
  executive: "الإدارة",
  planning: "التخطيط",
  production: "الإنتاج",
  operator: "المشغّل",
  quality: "الجودة",
  warehouse: "المخزن والمشتريات",
  maintenance: "الصيانة",
  finance: "المالية",
  admin: "الإدارة التقنية",
};

export const PERMISSION_LABELS = {
  "plan.read": "عرض الخطة والأوامر",
  "plan.write": "تعديل الخطة والأوامر",
  "import.data": "استيراد بيانات ERP",
  "batch.read": "عرض الدفعات",
  "batch.create": "إنشاء دفعة تشغيل",
  "batch.execute": "بدء وإيقاف واستئناف الدفعة",
  "batch.finish": "إنهاء ومراجعة الدفعة",
  "batch.close": "الإقفال التشغيلي",
  "output.record": "تسجيل الإنتاج والهدر",
  "material.issue": "صرف المواد",
  "material.consume": "تسجيل الاستهلاك والإرجاع",
  "material.return": "إرجاع المواد",
  "downtime.record": "تسجيل التوقفات",
  "quality.check": "تسجيل فحوص الجودة",
  "quality.hold": "حجز الدفعات",
  "quality.release": "الإفراج عن الدفعات",
  "trace.read": "التتبع الاتجاهين",
  "inventory.read": "عرض المخزون",
  "inventory.write": "حركة المخزون والجرد",
  "supplier.read": "تقييم الموردين",
  "maintenance.read": "عرض الصيانة",
  "maintenance.write": "إدارة الصيانة",
  "cost.read": "عرض التكلفة",
  "commercial.write": "إدارة الطلبات والشحنات التجارية",
  "cost.verify": "اعتماد التكلفة",
  "erp.submit": "إرسال الفعلي إلى ERP",
  "erp.retry": "إعادة محاولة ERP",
  "decision.read": "عرض قضايا القرار",
  "decision.approve": "اعتماد القرارات",
  "decision.execute": "إثبات تنفيذ القرار",
  "decision.measure": "قياس أثر القرار",
  "strategy.read": "عرض الاستراتيجية",
  "strategy.write": "تعديل الاستراتيجية",
  "recall.manage": "تمارين الاستدعاء",
  "users.manage": "إدارة الحسابات والصلاحيات",
  "audit.read": "سجل التدقيق",
  "integration.manage": "إدارة التكامل والمزامنة",
  "sync.read": "حالة المزامنة",
};

const ALL = Object.freeze(Object.keys(PERMISSION_LABELS));
const BASE = ["batch.read", "plan.read", "decision.read", "sync.read"];

export const ROLE_PERMISSIONS = {
  executive: ALL,
  planning: [...BASE, "plan.write", "import.data", "batch.create", "batch.finish", "cost.read", "strategy.read", "inventory.read", "commercial.write"],
  production: [...BASE, "batch.create", "batch.execute", "batch.finish", "batch.close", "output.record", "material.consume",
    "downtime.record", "cost.read", "decision.execute", "quality.check", "trace.read", "inventory.read",
    "maintenance.read", "sync.read"],
  operator: ["batch.read", "plan.read", "batch.execute", "output.record", "material.issue", "material.consume",
    "downtime.record", "quality.check", "sync.read"],
  quality: [...BASE, "quality.check", "quality.hold", "quality.release", "trace.read", "recall.manage",
    "inventory.read", "batch.finish", "output.record"],
  warehouse: [...BASE, "inventory.read", "inventory.write", "material.issue", "material.return", "trace.read", "supplier.read"],
  maintenance: [...BASE, "maintenance.read", "maintenance.write", "downtime.record"],
  finance: [...BASE, "cost.read", "cost.verify", "erp.submit", "erp.retry", "decision.execute", "decision.measure",
    "strategy.read", "inventory.read", "trace.read", "commercial.write"],
  admin: [...ALL.filter(permission => !["decision.approve", "strategy.write", "quality.release", "erp.submit", "batch.close"].includes(permission))],
};

export function permissionsFor(role) {
  return new Set(ROLE_PERMISSIONS[role] ?? []);
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split("$");
    if (scheme !== "scrypt") return false;
    const expected = Buffer.from(hashHex, "hex");
    const actual = scryptSync(String(password), Buffer.from(saltHex, "hex"), expected.length);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function createUser(db, {username, name, password, role, siteId = null, lineIds = []}) {
  if (!ROLE_LABELS[role]) throw new HttpError(422, "VALIDATION", "دور غير معروف.");
  const id = randomUUID();
  insert(db, "users", {
    id, username: String(username).trim().toLowerCase(), name, password_hash: hashPassword(password),
    role, site_id: siteId, active: 1, created_at: nowIso(),
  });
  for (const lineId of lineIds) insert(db, "user_line_scopes", {user_id: id, line_id: lineId});
  return id;
}

export function findUser(db, username) {
  return one(db, "SELECT * FROM users WHERE username=? AND active=1", String(username).trim().toLowerCase());
}

export function userView(db, user) {
  if (!user) return null;
  const lines = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
  return {
    id: user.id, username: user.username, name: user.name, role: user.role,
    roleLabel: ROLE_LABELS[user.role] ?? user.role, siteId: user.site_id, lineIds: lines,
    permissions: [...permissionsFor(user.role)],
    superBrainLink: Boolean(config.brain.roleMap[user.role] && config.brain.accounts[config.brain.roleMap[user.role]]),
  };
}

export function login(db, {username, password, ip}) {
  const user = findUser(db, username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new HttpError(401, "UNAUTHENTICATED", "اسم المستخدم أو كلمة المرور غير صحيحة.");
  }
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const now = new Date();
  const expires = new Date(now.getTime() + config.sessionHours * 3_600_000);
  insert(db, "sessions", {
    token_hash: tokenHash, user_id: user.id, created_at: now.toISOString(),
    expires_at: expires.toISOString(), ip: ip ?? "",
  });
  return {token, user: userView(db, user)};
}

export function logout(db, token) {
  if (!token) return;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  db.prepare("DELETE FROM sessions WHERE token_hash=?").run(tokenHash);
}

export function authenticate(db, token) {
  if (!token) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const row = one(db, `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND u.active=1`, tokenHash);
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash=?").run(tokenHash);
    return null;
  }
  return userView(db, row);
}

export function can(user, permission) {
  return Boolean(user && permissionsFor(user.role).has(permission));
}

export function requirePermission(user, permission) {
  if (!can(user, permission)) {
    throw forbidden(`صلاحية «${PERMISSION_LABELS[permission] ?? permission}» غير متاحة لحسابك.`);
  }
  return true;
}

export function lineScope(db, user) {
  return many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
}

export function assertLineScope(db, user, lineId, {siteId} = {}) {
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "الجلسة غير صالحة.");
  if (user.role === "executive" || user.role === "admin") {
    return true;
  }
  if (siteId && user.siteId && user.siteId !== siteId) {
    throw forbidden("السجل خارج نطاق معملك.");
  }
  const lines = lineScope(db, user);
  if (lines.length && !lines.includes(lineId)) throw forbidden("السجل خارج نطاق خطوطك.");
  return true;
}

export function assertSiteScope(user, siteId) {
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "الجلسة غير صالحة.");
  if (user.role === "executive" || user.role === "admin") return true;
  if (user.siteId && user.siteId !== siteId) throw forbidden("السجل خارج نطاق معملك.");
  return true;
}

export function audit(db, {user, action, entity, entityId, detail, ip, requestId}) {
  insert(db, "audit_log", {
    id: randomUUID(), at: nowIso(), user_id: user?.id ?? null, username: user?.username ?? "system",
    role: user?.role ?? "system", action, entity, entity_id: entityId ?? null,
    detail: detail === undefined ? null : typeof detail === "string" ? detail : json(detail),
    ip: ip ?? null, request_id: requestId ?? null,
  });
}

export function listUsers(db) {
  return many(db, "SELECT id, username, name, role, site_id, active, created_at FROM users ORDER BY role, username")
    .map(user => ({
      ...user, active: Boolean(user.active), roleLabel: ROLE_LABELS[user.role],
      lineIds: lineScope(db, user),
    }));
}
