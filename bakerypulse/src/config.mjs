import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;

function json(name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  try { return JSON.parse(raw); }
  catch { throw new Error(`${name} ليس JSON صالحًا.`); }
}

export const config = {
  root,
  port: Number(env.PORT ?? 7090),
  host: env.HOSTNAME_BIND ?? "0.0.0.0",
  dbPath: resolve(root, env.BP_DB_PATH ?? "./data/bakerypulse.sqlite"),
  sessionHours: Number(env.BP_SESSION_HOURS ?? 12),
  trustedOrigins: String(env.BP_TRUSTED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  secureCookies: env.BP_SECURE_COOKIES === "1",
  seedDemo: env.BP_SEED_DEMO !== "0",
  timezone: "Asia/Baghdad",
  currency: "IQD",
  erp: {
    adapter: env.ERP_ADAPTER ?? "mock",
    baseUrl: env.ERP_BASE_URL ?? "",
    apiKey: env.ERP_API_KEY ?? "",
    clientId: env.ERP_CLIENT_ID ?? "bakerypulse",
    timeoutMs: Number(env.ERP_TIMEOUT_MS ?? 8000),
  },
  brain: {
    url: (env.SUPER_BRAIN_URL ?? "http://127.0.0.1:7070").replace(/\/+$/, ""),
    clientId: env.SUPER_BRAIN_CLIENT_ID ?? "bakerypulse",
    clientKey: env.SUPER_BRAIN_CLIENT_KEY ?? "",
    timeoutMs: Number(env.SUPER_BRAIN_TIMEOUT_MS ?? 8000),
    accounts: json("SUPER_BRAIN_ACCOUNTS", {}),
    roleMap: json("SUPER_BRAIN_ROLE_MAP", {
      executive: "approve",
      finance: "proof.finance",
      production: "proof.sales",
      operator: "proof.sales",
    }),
  },
  backupDir: resolve(root, env.BP_BACKUP_DIR ?? "./data/backups"),
};

export function assertProductionConfig() {
  const problems = [];
  if (config.erp.adapter === "http" && !config.erp.baseUrl) problems.push("ERP_BASE_URL مطلوب لمحوّل http.");
  if (config.brain.url && !config.brain.clientKey) problems.push("SUPER_BRAIN_CLIENT_KEY مطلوب لاتصال Super Brain.");
  return problems;
}
