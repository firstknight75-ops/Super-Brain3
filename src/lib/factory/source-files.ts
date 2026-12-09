import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";
import {db} from "../cycle/repository";

export const maxSourceBytes = 256 * 1024;
export const maxManifestBytes = 16 * 1024;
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
  // A factory export can be delivered as JSON (legacy) or as CSV with a manifest.
  format: z.enum(["json","csv"]).default("json"),
  csv: z.object({
    delimiter: z.string().length(1).optional(),
    numericFields: z.array(field).max(50).optional(),
    booleanFields: z.array(field).max(50).optional(),
  }).optional(),
  // When a unit is approved for the source, every row must carry that exact unit.
  unitField: field.optional(),
  unit: z.string().min(1).max(20).optional(),
  reconciliation:z.object({referenceSource:key,fields:z.array(comparisonField).min(1).max(30)}).optional(),
}).refine(profile => profile.format === "csv" || profile.csv === undefined,
  "CSV parsing options require format csv.")
  .refine(profile => (profile.unitField === undefined) === (profile.unit === undefined),
    "Unit validation requires both unitField and unit.");
const snapshot = z.object({
  source: key, period: key,
  rows: z.array(z.record(field, z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(5000),
});
const manifest = z.object({
  source: z.string().min(1).max(64).optional(),
  period: z.string().min(1).max(64).optional(),
  kind: z.string().max(64).optional(),
  rows: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  asOf: z.iso.datetime({offset:true}).optional(),
  generatedAt: z.iso.datetime({offset:true}).optional(),
  erpVersion: z.string().max(80).optional(),
  currency: z.string().max(16).optional(),
  generator: z.string().max(80).optional(),
}).passthrough();
type Expectation = z.infer<typeof expectation>;
type Snapshot = z.infer<typeof snapshot>;
type Manifest = z.infer<typeof manifest>;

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
    as_of TEXT, manifest TEXT,
    UNIQUE(source,period,digest)
  );
  CREATE TABLE IF NOT EXISTS factory_source_rejections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL, period TEXT NOT NULL, channel TEXT NOT NULL,
    actor TEXT NOT NULL, digest TEXT, reason TEXT NOT NULL, detail TEXT,
    rejected_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS factory_source_rejections_period
    ON factory_source_rejections(source,period,id DESC)`);
  const columns = database.prepare("PRAGMA table_info(factory_source_revisions)").all().map(row => String(row.name));
  if (!columns.includes("as_of")) database.exec("ALTER TABLE factory_source_revisions ADD COLUMN as_of TEXT");
  if (!columns.includes("manifest")) database.exec("ALTER TABLE factory_source_revisions ADD COLUMN manifest TEXT");
  return database;
}

function latest(source: string, period: string) {
  return store().prepare(`SELECT revision, payload, received_at, channel, as_of FROM factory_source_revisions
    WHERE source=? AND period=? ORDER BY revision DESC LIMIT 1`).get(source,period) as
    {revision:number; payload:string; received_at:string; channel:string; as_of?:string|null} | undefined;
}

function inspect(profile: Expectation, rows: Snapshot["rows"]) {
  const expected = new Set(profile.expectedKeys);
  const seen = new Set<string>();
  const invalidRows: number[] = [];
  rows.forEach((row, index) => {
    const value = Object.hasOwn(row,profile.keyField) ? row[profile.keyField] : undefined;
    const validKey = typeof value === "string" && expected.has(value) && !seen.has(value);
    if (typeof value === "string" && expected.has(value)) seen.add(value);
    const requiredMissing = profile.requiredFields.some(name => !Object.hasOwn(row,name) ||
      row[name] === null || (typeof row[name] === "string" && !row[name].trim()));
    const unitMismatch = profile.unit !== undefined && profile.unitField !== undefined &&
      row[profile.unitField] !== profile.unit;
    if (!validKey || requiredMissing || unitMismatch) invalidRows.push(index+1);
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

function lastRejection(source: string, period: string) {
  return store().prepare(`SELECT reason, detail, actor, channel, digest, rejected_at FROM factory_source_rejections
    WHERE source=? AND period=? ORDER BY id DESC LIMIT 1`).get(source,period) as
    {reason:string; detail:string|null; actor:string; channel:string; digest:string|null; rejected_at:string} | undefined;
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
  const rejection = lastRejection(profile.source,profile.period);
  return {source:profile.source,period:profile.period,owner:profile.owner,dueAt:profile.dueAt,
    format:profile.format,state,...issues,reconciliation,revision:current?.revision ?? null,
    receivedAt:current?.received_at ?? null,asOf:current?.as_of ?? null,
    channel:current?.channel ?? null,folderOnly:folderOnly(profile,profiles),alertKind,
    alertId:alertKind ? JSON.stringify([profile.source,profile.period]) : null,
    lastRejection:rejection ? {reason:rejection.reason,detail:rejection.detail ? JSON.parse(rejection.detail) : null,
      actor:rejection.actor,channel:rejection.channel,digest:rejection.digest,at:rejection.rejected_at} : null};
}

/** Parse RFC 4180 CSV into a header list and string records. */
export function parseCsv(text: string, delimiter = ",") {
  const rows: string[][] = [];
  let row: string[] = [], value = "", quoted = false, fieldStart = true;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === "\"") {
        if (text[index+1] === "\"") { value += "\""; index++; }
        else quoted = false;
      } else value += character;
      continue;
    }
    if (character === "\"" && fieldStart) { quoted = true; fieldStart = false; continue; }
    if (character === delimiter) { row.push(value); value = ""; fieldStart = true; continue; }
    if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index+1] === "\n") index++;
      row.push(value); value = ""; fieldStart = true;
      if (row.some(cell => cell !== "")) rows.push(row);
      row = [];
      continue;
    }
    value += character;
    fieldStart = false;
  }
  if (quoted) return {error:"CSV_UNTERMINATED_QUOTE" as const};
  row.push(value);
  if (row.some(cell => cell !== "")) rows.push(row);
  if (!rows.length) return {error:"CSV_EMPTY" as const};
  const header = rows[0].map(name => name.trim());
  if (header.some(name => !name) || new Set(header).size !== header.length) return {error:"CSV_BAD_HEADER" as const};
  return {header,records:rows.slice(1)};
}

function csvSnapshot(profile: Expectation, text: string): {rows:Snapshot["rows"]} | {error:string;detail?:unknown} {
  const parsed = parseCsv(text, profile.csv?.delimiter ?? ",");
  if ("error" in parsed) return {error:parsed.error};
  for (const name of [profile.keyField,...profile.requiredFields,
    ...(profile.unitField ? [profile.unitField] : [])])
    if (!parsed.header.includes(name)) return {error:"CSV_MISSING_COLUMN",detail:{column:name}};
  const numeric = new Set(profile.csv?.numericFields ?? []);
  const boolean = new Set(profile.csv?.booleanFields ?? []);
  const rows: Snapshot["rows"] = [];
  for (const [offset,record] of parsed.records.entries()) {
    if (record.length !== parsed.header.length)
      return {error:"CSV_ROW_LENGTH",detail:{row:offset+2,expected:parsed.header.length,actual:record.length}};
    const row: Record<string,string|number|boolean|null> = {};
    for (const [index,name] of parsed.header.entries()) {
      const raw = record[index];
      if (numeric.has(name)) {
        if (raw.trim() === "") row[name] = null;
        else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim())) row[name] = Number(raw);
        else return {error:"CSV_BAD_NUMBER",detail:{row:offset+2,column:name,value:raw.slice(0,40)}};
      } else if (boolean.has(name)) {
        if (raw === "" ) row[name] = null;
        else if (["true","1"].includes(raw.trim().toLowerCase())) row[name] = true;
        else if (["false","0"].includes(raw.trim().toLowerCase())) row[name] = false;
        else return {error:"CSV_BAD_BOOLEAN",detail:{row:offset+2,column:name,value:raw.slice(0,40)}};
      } else row[name] = raw;
    }
    rows.push(row);
  }
  return {rows};
}

function reject(profile: Expectation, channel: "folder"|"upload", actor: string, digest: string | null,
  code: string, detail?: unknown) {
  store().prepare(`INSERT INTO factory_source_rejections
    (source,period,channel,actor,digest,reason,detail,rejected_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(profile.source,profile.period,channel,actor,digest,code,detail === undefined ? null : JSON.stringify(detail),
      new Date().toISOString());
  return {error:rejectionMessage(code),code};
}

const rejectionMessages: Record<string,string> = {
  SOURCE_TOO_LARGE:"حجم الملف يتجاوز 256 كيلوبايت.",
  MANIFEST_REQUIRED:"ملف CSV يتطلب بيان manifest بالبصمة وعدد الصفوف.",
  MANIFEST_INVALID:"بيان الملف غير صالح.",
  MANIFEST_MISMATCH:"بيان الملف لا يطابق محتواه (البصمة أو عدد الصفوف أو المصدر أو الفترة).",
  NOT_JSON:"الملف ليس JSON صالحًا.",
  NOT_CSV:"الملف ليس CSV صالحًا.",
  CSV_EMPTY:"ملف CSV فارغ.",
  CSV_BAD_HEADER:"عناوين CSV فارغة أو مكررة.",
  CSV_UNTERMINATED_QUOTE:"CSV يحتوي حقلًا نصيًا غير مغلق.",
  CSV_MISSING_COLUMN:"CSV ينقصه عمود مطلوب.",
  CSV_ROW_LENGTH:"صف CSV لا يطابق عدد الأعمدة.",
  CSV_BAD_NUMBER:"قيمة رقمية غير صالحة في CSV.",
  CSV_BAD_BOOLEAN:"قيمة منطقية غير صالحة في CSV.",
  CONTRACT_MISMATCH:"عقد الملف أو المصدر أو الفترة غير مطابق.",
  STALE_AFTER_CORRECTION:"وصل ملف أقدم من الإصدار المحفوظ بعد التصحيح؛ رُفض ولم يتراجع الإصدار.",
};
function rejectionMessage(code: string) { return rejectionMessages[code] ?? "رُفض ملف المصدر."; }

/** Folder-only reference sources can never be supplied through the manual upload. */
export function receive(profile: Expectation, profiles: Expectation[], content: string, channel: "folder"|"upload",
  actor: string, manifestText?: string) {
  if (channel === "upload" && folderOnly(profile,profiles))
    return {error:"ملف المرجع يُقرأ من مجلد ERP فقط.",code:"REFERENCE_FOLDER_ONLY" as const};
  if (Buffer.byteLength(content) > maxSourceBytes)
    return reject(profile,channel,actor,null,"SOURCE_TOO_LARGE");
  let declared: Manifest | undefined;
  if (manifestText !== undefined) {
    if (Buffer.byteLength(manifestText) > maxManifestBytes)
      return reject(profile,channel,actor,null,"MANIFEST_INVALID",{reason:"too_large"});
    let raw: unknown;
    try { raw = JSON.parse(manifestText); }
    catch { return reject(profile,channel,actor,null,"MANIFEST_INVALID",{reason:"not_json"}); }
    const result = manifest.safeParse(raw);
    if (!result.success) return reject(profile,channel,actor,null,"MANIFEST_INVALID",
      {reason:"schema",issues:result.error.issues.map(issue => issue.path.join(".")).slice(0,10)});
    declared = result.data;
  }
  const digest = createHash("sha256").update(Buffer.from(content,"utf8")).digest("hex");
  let rows: Snapshot["rows"];
  if (profile.format === "csv") {
    if (!declared) return reject(profile,channel,actor,digest,"MANIFEST_REQUIRED");
    const parsed = csvSnapshot(profile,content);
    if ("error" in parsed) return reject(profile,channel,actor,digest,parsed.error,parsed.detail);
    rows = parsed.rows;
  } else {
    let parsed: unknown;
    try { parsed = JSON.parse(content); }
    catch { return reject(profile,channel,actor,digest,"NOT_JSON"); }
    const result = snapshot.safeParse(parsed);
    if (!result.success || result.data.source !== profile.source || result.data.period !== profile.period)
      return reject(profile,channel,actor,digest,"CONTRACT_MISMATCH");
    rows = result.data.rows;
  }
  if (declared && (declared.sha256.toLowerCase() !== digest || declared.rows !== rows.length ||
      (declared.source !== undefined && declared.source !== profile.source) ||
      (declared.period !== undefined && declared.period !== profile.period)))
    return reject(profile,channel,actor,digest,"MANIFEST_MISMATCH",{declaredRows:declared.rows,actualRows:rows.length,
      declaredSha256:declared.sha256.toLowerCase(),actualSha256:digest});
  const asOf = declared?.asOf ?? declared?.generatedAt;
  // A late delivery of an older export must never roll back a newer correction.
  const current = latest(profile.source,profile.period);
  if (asOf && current?.as_of && Date.parse(asOf) < Date.parse(current.as_of))
    return reject(profile,channel,actor,digest,"STALE_AFTER_CORRECTION",{incomingAsOf:asOf,storedAsOf:current.as_of});
  const payload = JSON.stringify({source:profile.source,period:profile.period,rows});
  const inserted = store().prepare(`INSERT INTO factory_source_revisions
    (source,period,digest,payload,channel,actor,received_at,as_of,manifest) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source,period,digest) DO NOTHING`)
    .run(profile.source,profile.period,digest,payload,channel,actor,new Date().toISOString(),
      asOf ?? null,declared ? JSON.stringify(declared) : null);
  return {duplicate:inserted.changes === 0,expectation:statusFor(profile,profiles)};
}

export async function scanFactoryFolder(profiles: Expectation[], folder: string) {
  for (const profile of profiles) {
    const extension = profile.format === "csv" ? "csv" : "json";
    const path = join(folder, `${profile.source}.${profile.period}.${extension}`);
    let handle;
    try {
      // The manifest is written before the export, so its absence means the file is incomplete.
      let manifestText: string | undefined;
      if (profile.format === "csv") {
        const manifestPath = path + ".manifest.json";
        let manifestHandle;
        try {
          manifestHandle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const info = await manifestHandle.stat();
          if (!info.isFile() || info.size > maxManifestBytes) {
            console.warn("factory_source_file_rejected", profile.source, profile.period);
            continue;
          }
          const buffer = Buffer.alloc(info.size + 1);
          const {bytesRead} = await manifestHandle.read(buffer,0,buffer.length,0);
          if (bytesRead !== info.size) continue;
          manifestText = buffer.subarray(0,bytesRead).toString("utf8");
        } finally { await manifestHandle?.close(); }
      }
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = await handle.stat();
      if (!before.isFile() || before.size > maxSourceBytes) {
        console.warn("factory_source_file_rejected", profile.source, profile.period);
        continue;
      }
      const buffer = Buffer.alloc(before.size + 1);
      const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
      const after = await handle.stat();
      // Skip while the exporter is still writing: the size must be stable across the read.
      if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        console.warn("factory_source_file_unavailable", profile.source, profile.period);
        continue;
      }
      const result = receive(profile, profiles, buffer.subarray(0,bytesRead).toString("utf8"), "folder", "folder-reader", manifestText);
      if (result.error) console.warn("factory_source_file_rejected", profile.source, profile.period, result.code);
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
