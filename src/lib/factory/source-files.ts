import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {db} from "../cycle/repository";

export const maxSourceBytes = 256 * 1024;
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const field = z.string().min(1).max(80);
const expectation = z.object({
  source: key, period: key, dueAt: z.iso.datetime({offset:true}),
  owner: z.string().min(1).max(100),
  keyField: field, requiredFields: z.array(field).min(1).max(50),
  expectedKeys: z.array(z.string().min(1).max(150)).min(1).max(5000)
    .refine(values => new Set(values).size === values.length),
});
const snapshot = z.object({
  source: key, period: key,
  rows: z.array(z.record(field, z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(5000),
});
type Expectation = z.infer<typeof expectation>;
type Snapshot = z.infer<typeof snapshot>;

export function configureFactorySources() {
  const profiles = z.array(expectation).max(500).parse(JSON.parse(process.env.SUPER_BRAIN_FACTORY_EXPECTATIONS ?? "[]"));
  const ids = profiles.map(profile => JSON.stringify([profile.source,profile.period]));
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate factory source/period expectation.");
  return profiles;
}

function store() {
  const database = db();
  database.exec(`CREATE TABLE IF NOT EXISTS factory_source_revisions (
    revision INTEGER PRIMARY KEY,
    source TEXT NOT NULL, period TEXT NOT NULL, digest TEXT NOT NULL,
    payload TEXT NOT NULL, channel TEXT NOT NULL, actor TEXT NOT NULL, received_at TEXT NOT NULL,
    UNIQUE(source,period,digest)
  )`);
  return database;
}

function latest(source: string, period: string) {
  return store().prepare(`SELECT revision, payload, received_at, channel FROM factory_source_revisions
    WHERE source=? AND period=? ORDER BY revision DESC LIMIT 1`).get(source,period) as
    {revision:number; payload:string; received_at:string; channel:string} | undefined;
}

function inspect(profile: Expectation, rows: Snapshot["rows"]) {
  const expected = new Set(profile.expectedKeys);
  const seen = new Set<string>();
  const invalidRows: number[] = [];
  rows.forEach((row, index) => {
    const value = Object.hasOwn(row,profile.keyField) ? row[profile.keyField] : undefined;
    const validKey = typeof value === "string" && expected.has(value) && !seen.has(value);
    if (typeof value === "string" && expected.has(value)) seen.add(value);
    if (!validKey || profile.requiredFields.some(name => !Object.hasOwn(row,name) ||
        row[name] === null || (typeof row[name] === "string" && !row[name].trim()))) invalidRows.push(index+1);
  });
  return {invalidRows, missingKeys:profile.expectedKeys.filter(value => !seen.has(value))};
}

export function statusFor(profile: Expectation, now = Date.now()) {
  const current = latest(profile.source,profile.period);
  const issues = inspect(profile,current ? (JSON.parse(current.payload) as Snapshot).rows : []);
  const state = current ? (issues.invalidRows.length || issues.missingKeys.length ? "incomplete" : "complete") :
    now >= Date.parse(profile.dueAt) ? "missing" : "awaiting";
  return {source:profile.source,period:profile.period,owner:profile.owner,dueAt:profile.dueAt,
    state,...issues,revision:current?.revision ?? null, receivedAt:current?.received_at ?? null,
    channel:current?.channel ?? null,
    alertId:state === "missing" || state === "incomplete" ? JSON.stringify([profile.source,profile.period]) : null};
}

export function receive(profile: Expectation, content: string, channel: "folder"|"upload", actor: string) {
  if (Buffer.byteLength(content) > maxSourceBytes) return {error:"حجم الملف يتجاوز 256 كيلوبايت."};
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { return {error:"الملف ليس JSON صالحًا."}; }
  const result = snapshot.safeParse(parsed);
  if (!result.success || result.data.source !== profile.source || result.data.period !== profile.period)
    return {error:"عقد الملف أو المصدر أو الفترة غير مطابق."};
  const payload = JSON.stringify(result.data);
  const digest = createHash("sha256").update(payload).digest("hex");
  // A replay of a prior revision must never roll back a subsequent correction.
  const inserted = store().prepare(`INSERT INTO factory_source_revisions
    (source,period,digest,payload,channel,actor,received_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(source,period,digest) DO NOTHING`)
    .run(profile.source,profile.period,digest,payload,channel,actor,new Date().toISOString());
  return {duplicate:inserted.changes === 0, expectation:statusFor(profile)};
}

export async function scanFactoryFolder(profiles: Expectation[], folder: string) {
  for (const profile of profiles) {
    let handle;
    try {
      handle = await open(join(folder, `${profile.source}.${profile.period}.json`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxSourceBytes) {
        console.warn("factory_source_file_rejected", profile.source, profile.period);
        continue;
      }
      const buffer = Buffer.alloc(info.size + 1);
      const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
      if (bytesRead !== info.size) continue;
      const result = receive(profile, buffer.subarray(0,bytesRead).toString("utf8"), "folder", "folder-reader");
      if (result.error) console.warn("factory_source_file_rejected", profile.source, profile.period);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("factory_source_file_unavailable", profile.source, profile.period);
    } finally {
      await handle?.close();
    }
  }
}
