import {rmSync} from "node:fs";
import {join, resolve} from "node:path";

const root = resolve(import.meta.dirname, "..");

export async function startTestServer(name) {
  const dbPath = join(root, "data", `test-${name}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, {force: true});
  process.env.BP_DB_PATH = dbPath;
  process.env.BP_SEED_DEMO = "0";
  process.env.ERP_ADAPTER = "mock"; // Local simulator, never an ERP connection.
  process.env.BP_AUTOSYNC = "0";
  const {startServer} = await import("../src/server.mjs");
  const {seed} = await import("../src/seed.mjs");
  const instance = await startServer({port: 0, quiet: true});
  seed(instance.db, {});
  const base = `http://127.0.0.1:${instance.port}`;

  async function login(username, password = "BakeryPulse!1") {
    const response = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: {"content-type": "application/json"},
      body: JSON.stringify({username, password}),
    });
    if (!response.ok) throw new Error(`login ${username} failed: ${response.status} ${await response.text()}`);
    const cookie = response.headers.getSetCookie()[0].split(";")[0];
    const {user} = await response.json();
    return {cookie, user};
  }

  async function api(path, {method = "GET", body, cookie} = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {...(body ? {"content-type": "application/json"} : {}), ...(cookie ? {cookie} : {})},
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return {status: response.status, ok: response.ok, data, headers: response.headers};
  }

  return {
    db: instance.db, dbPath, port: instance.port, base, login, api,
    close: async () => { await instance.close(); },
  };
}


export function testDay(offset = 0) {
  const date = new Date(new Date().getTime() + offset * 86400000);
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Baghdad"}).format(date).replaceAll("-","");
}
