// Operational seed data — moved out of lib/dcb/data.ts (C8 Phase 1).
// Source of truth for labels and bootstrap accounts. DEMO-only dcb screens
// keep their own copies in lib/dcb/data.ts (not deleted in this phase).

import type { AppUser } from "@/lib/dcb/types";
import type { PermissionKey } from "@/lib/dcb/types";
import type { Role } from "@/lib/dcb/types";

export const permissionLabels: Record<PermissionKey, string> = {
  pulse: "نبض الشركة",
  approvals: "سلة الموافقات",
  alerts: "الإنذارات المصعّدة",
  dashboard: "لوحة القيادة",
  deviations: "الانحرافات",
  reps: "المندوبون والزيارات",
  customers: "العملاء",
  pricing: "الأسعار والعروض",
  inventory: "المخزون والصلاحية",
  collection: "التحصيل والائتمان",
  tasks: "مركز المهام والقرار",
  ask: "اسألني",
  weekly: "التقرير الأسبوعي",
  reliability: "موثوقية البيانات",
  group: "العميل الموحد — الأقسام",
  core: "مختبر العقل",
  rules_admin: "قواعد الانحرافات",
  users_admin: "فتح إدارة الحسابات",
  accounts_create: "إنشاء حسابات الفريق",
  accounts_status: "تفعيل وتعطيل حسابات الفريق",
  accounts_password: "إعادة تعيين كلمات مرور الفريق",
  accounts_delete: "حذف حسابات الفريق",
  accounts_permissions: "تعديل صلاحيات الفريق ونطاق المدن",
  accounts_visibility: "إدارة ظهور الصفحات للحسابات",
  sources_admin: "مصادر البيانات والتحميل",
};

export const accountOperations={
  create:"accounts_create",active:"accounts_status",password:"accounts_password",
  remove:"accounts_delete",permission:"accounts_permissions",visibility:"accounts_visibility",
} as const;

export const initialPermissions:Record<Exclude<Role,"gm">,PermissionKey[]>={
  admin:["users_admin","accounts_create"],
  commercial:["dashboard","tasks"],
  finance:["dashboard","tasks"],
  sales:["tasks"],
};

export const permissionGroups:{title:string;keys:PermissionKey[]}[]=[
  {title:"الحسابات والصلاحيات",keys:["users_admin",...Object.values(accountOperations)]},
  {title:"القيادة والقرارات",keys:["pulse","dashboard","approvals","alerts","deviations","tasks","core"]},
  {title:"المبيعات والتوزيع والمالية",keys:["customers","reps","pricing","inventory","collection","group"]},
  {title:"التقارير والبيانات",keys:["ask","weekly","reliability","sources_admin","rules_admin"]},
];

export const permissionPresets: Record<Role, PermissionKey[]> = {
  sales: ["tasks", "deviations", "ask", "weekly"],
  gm: ["core", "pulse", "approvals", "alerts", "deviations", "pricing", "collection", "tasks", "ask", "weekly", "reliability", "group", "rules_admin"],
  commercial: ["core", "approvals", "alerts", "dashboard", "deviations", "reps", "customers", "pricing", "inventory", "collection", "tasks", "ask", "weekly", "reliability", "group"],
  finance: ["core", "approvals", "alerts", "dashboard", "deviations", "customers", "pricing", "inventory", "collection", "tasks", "ask", "weekly", "reliability", "group"],
  admin: ["core", "users_admin", "sources_admin", "rules_admin", "reliability", ...Object.values(accountOperations)],
};

export const roleLabels: Record<Role, string> = {
  sales: "إدارة المبيعات",
  gm: "المدير العام / المالك",
  commercial: "المدير التجاري",
  finance: "المدير المالي",
  admin: "مدير التطبيق",
};

// 5 active accounts only (hussein.rep inactive excluded — C8 Phase 1).
export const seedUsers: AppUser[] = [
  { id: "U-SALES", name: "إدارة المبيعات", username: "sales.lead", role: "sales", active: true, lastLogin: "", permissions: permissionPresets.sales, createdAt: "2026-12-04" },
  {
    id: "U-001",
    name: "سيزار (المالك)",
    username: "ceasar",
    role: "gm",
    active: true,
    lastLogin: "اليوم 7:02 ص",
    permissions: permissionPresets.gm,
    isCore: true,
    createdAt: "2024-01-15",
  },
  {
    id: "U-002",
    name: "عمر الحسن",
    username: "omar.sales",
    role: "commercial",
    active: true,
    lastLogin: "اليوم 6:40 ص",
    permissions: permissionPresets.commercial,
    isCore: true,
    createdAt: "2024-01-15",
  },
  {
    id: "U-003",
    name: "ليث الجبوري",
    username: "laith.fin",
    role: "finance",
    active: true,
    lastLogin: "اليوم 6:55 ص",
    permissions: permissionPresets.finance,
    isCore: true,
    createdAt: "2024-01-15",
  },
  {
    id: "U-004",
    name: "مروة السعدي",
    username: "marwa.admin",
    role: "admin",
    active: true,
    lastLogin: "اليوم 5:58 ص",
    permissions: permissionPresets.admin,
    isCore: true,
    createdAt: "2024-02-01",
  },
];
