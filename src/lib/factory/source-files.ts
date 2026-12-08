import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {db} from "../cycle/repository";

export const maxSourceBytes = 256 * 1024;
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const field = z.string().min(1).max(80);
const comparisonField = z.object({
  field, referenceField:field.optional(),
  type:z.enum(["text","number","boolean"]),
  tolerance:z.number().nonnegative().optional(),
}).refine(rule => rule.type === "number" || rule.tolerance === undefined,
  "Tolerance requires a numeric field.");
const expectation = z.object({
  source: key, period: key, dueAt: z.iso.datetime({offset:true}),
  owner: z.string().min(1).max(100),
  keyField: field, requiredFields: z.array(field).min(1).max(50),
  expectedKeys: z.array(z.string().min(1).max(150)).min(1).max(5000)
    .refine(values => new Set(values).size === values.length),
  reconciliation:z.object({referenceSource:key,fields:z.array(comparisonField).min(1).max(30)}).optional(),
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
  for (const profile of profiles) {
    const reconciliation = profile.reconciliation;
    if (!reconciliation) continue;
    const reference = profiles.find(item => item.source === reconciliation.referenceSource && item.period === profile.period);
    if (!reference || reference === profile || reference.reconciliation)
      throw new Error("Factory reconciliation requires a separate reference source in the same period.");
    if (new Set(reconciliation.fields.map(rule => rule.field)).size !== reconciliation.fields.length)
      throw new Error("Duplicate factory reconciliation field.");
  }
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

function rowsOf(revision: ReturnType<typeof latest>): Snapshot["rows"] {
  return revision ? (JSON.parse(revision.payload) as Snapshot).rows : [];
}

function withinTolerance(actual: number, expected: number, tolerance: number) {
  // Compare decimal representations so a difference exactly at the limit passes.
  const values = [actual,expected,tolerance].map(value => {
    const [mantissa,exponent = "0"] = String(value).split("e");
    const fraction = mantissa.split(".")[1] ?? "";
    return {digits:BigInt(mantissa.replace(".","")), power:Number(exponent)-fraction.length};
  });
  const power = Math.min(...values.map(value => value.power));
  const [actualUnits,expectedUnits,limit] = values.map(value => value.digits * 10n ** BigInt(value.power-power));
  const difference = actualUnits-expectedUnits;
  return difference >= -limit && difference <= limit;
}

function compare(profile: Expectation, profiles: Expectation[], rows: Snapshot["rows"], complete: boolean) {
  const config = profile.reconciliation;
  if (!config) return null;
  const reference = profiles.find(item => item.source === config.referenceSource && item.period === profile.period)!;
  const revision = latest(reference.source,reference.period);
  const referenceRows = rowsOf(revision);
  const result = {referenceSource:reference.source,referenceRevision:revision?.revision ?? null,
    differenceCount:0,differences:[] as {key:string; field:string; reason:string;
      actual?: Snapshot["rows"][number][string]; expected?: Snapshot["rows"][number][string]}[]};
  const issues = inspect(reference,referenceRows);
  if (!revision || revision.channel !== "folder" || issues.invalidRows.length || issues.missingKeys.length)
    return {...result,state:"reference_unavailable"};
  if (!complete) return {...result,state:"input_incomplete"};

  const actualByKey = new Map(rows.map(row => [row[profile.keyField],row]));
  const referenceByKey = new Map(referenceRows.map(row => [row[reference.keyField],row]));
  const add = (difference: typeof result.differences[number]) => {
    result.differenceCount++;
    if (result.differences.length < 100) result.differences.push(difference);
  };
  for (const id of new Set([...profile.expectedKeys,...reference.expectedKeys])) {
    const row = actualByKey.get(id);
    const expectedRow = referenceByKey.get(id);
    if (!row || !expectedRow) {
      add({key:id,field:profile.keyField,reason:row ? "missing_reference_key" : "missing_input_key"});
      continue;
    }
    for (const rule of config.fields) {
      const referenceField = rule.referenceField ?? rule.field;
      const actual = Object.hasOwn(row,rule.field) ? row[rule.field] : null;
      const expected = Object.hasOwn(expectedRow,referenceField) ? expectedRow[referenceField] : null;
      const valueType = rule.type === "text" ? "string" : rule.type;
      const valid = typeof actual === valueType && typeof expected === valueType &&
        (rule.type !== "text" || (String(actual).trim() && String(expected).trim()));
      if (!valid) {
        add({key:id,field:rule.field,reason:"invalid_value",actual,expected});
      } else if (typeof actual === "number" && typeof expected === "number"
        ? !withinTolerance(actual,expected,rule.tolerance ?? 0)
        : actual !== expected) {
        add({key:id,field:rule.field,reason:"value_mismatch",actual,expected});
      }
    }
  }
  return {...result,state:result.differenceCount ? "mismatch" : "matched"};
}

function folderOnly(profile: Expectation, profiles: Expectation[]) {
  return profiles.some(item => item.period === profile.period && item.reconciliation?.referenceSource === profile.source);
}

export function statusFor(profile: Expectation, profiles: Expectation[], now = Date.now()) {
  const current = latest(profile.source,profile.period);
  const rows = rowsOf(current);
  const issues = inspect(profile,rows);
  const state = current ? (issues.invalidRows.length || issues.missingKeys.length ? "incomplete" : "complete") :
    now >= Date.parse(profile.dueAt) ? "missing" : "awaiting";
  const reconciliation = compare(profile,profiles,rows,state === "complete");
  const alertKind = state === "missing" || state === "incomplete" ? state :
    state === "complete" && reconciliation && reconciliation.state !== "matched" ? reconciliation.state : null;
  return {source:profile.source,period:profile.period,owner:profile.owner,dueAt:profile.dueAt,
    state,...issues,reconciliation,revision:current?.revision ?? null, receivedAt:current?.received_at ?? null,
    channel:current?.channel ?? null,folderOnly:folderOnly(profile,profiles),alertKind,
    alertId:alertKind ? JSON.stringify([profile.source,profile.period]) : null};
}

export function receive(profile: Expectation, profiles: Expectation[], content: string, channel: "folder"|"upload", actor: string) {
  if (channel === "upload" && folderOnly(profile,profiles))
    return {error:"ملف المرجع يُقرأ من مجلد ERP فقط."};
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
  return {duplicate:inserted.changes === 0, expectation:statusFor(profile,profiles)};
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
      const result = receive(profile, profiles, buffer.subarray(0,bytesRead).toString("utf8"), "folder", "folder-reader");
      if (result.error) console.warn("factory_source_file_rejected", profile.source, profile.period);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("factory_source_file_unavailable", profile.source, profile.period);
    } finally {
      await handle?.close();
    }
  }
}

/** Read only fields whose exact match was required against the independent ERP reference. */
export function reconciledFactoryRows(source: string, fields: string[]) {
  const profiles = configureFactorySources();
  return profiles.flatMap(profile => {
    if (profile.source !== source || !fields.every(name => profile.reconciliation?.fields.some(rule =>
      rule.field === name && rule.type === "text"))) return [];
    const status = statusFor(profile,profiles);
    if (status.reconciliation?.state !== "matched") return [];
    return rowsOf(latest(profile.source,profile.period)).map(row =>
      Object.fromEntries(fields.map(name => [name,String(row[name])])));
  });
}
