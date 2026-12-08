import {createHash, createPrivateKey, createPublicKey, sign, verify} from "node:crypto";
import {mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {isAbsolute, join} from "node:path";
import type {DatabaseSync} from "node:sqlite";

export const auditGenesis = "0".repeat(64);
const checkpointPattern = /^checkpoint-(\d+)\.json$/;

type AuditRow = {id:number; seq:number|null; prev_hash:string|null; hash:string|null;
  actor:string; target:string; action:string; at:string};

function digest(seq: number, previous: string, actor: string, target: string, action: string, at: string) {
  return createHash("sha256").update(JSON.stringify([seq, previous, actor, target, action, at])).digest("hex");
}

/** Idempotent: adds chain columns and links rows written before the chain existed. */
export function ensureAuditChain(db: DatabaseSync) {
  const columns = db.prepare("PRAGMA table_info(account_audit)").all().map(row => String(row.name));
  if (!columns.includes("seq")) db.exec("ALTER TABLE account_audit ADD COLUMN seq INTEGER");
  if (!columns.includes("prev_hash")) db.exec("ALTER TABLE account_audit ADD COLUMN prev_hash TEXT");
  if (!columns.includes("hash")) db.exec("ALTER TABLE account_audit ADD COLUMN hash TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS account_audit_seq ON account_audit(seq)");
  const pending = db.prepare(`SELECT id,seq,prev_hash,hash,actor,target,action,at FROM account_audit
    WHERE seq IS NULL ORDER BY id`).all() as AuditRow[];
  if (!pending.length) return;
  const last = db.prepare(`SELECT seq,hash FROM account_audit WHERE seq IS NOT NULL
    ORDER BY seq DESC LIMIT 1`).get() as {seq:number; hash:string} | undefined;
  let seq = last?.seq ?? 0;
  let previous = last?.hash ?? auditGenesis;
  const update = db.prepare("UPDATE account_audit SET seq=?,prev_hash=?,hash=? WHERE id=?");
  for (const row of pending) {
    seq += 1;
    const hash = digest(seq, previous, row.actor, row.target, row.action, row.at);
    update.run(seq, previous, hash, row.id);
    previous = hash;
  }
}

/** Append one audit row inside the caller's transaction. */
export function appendAudit(db: DatabaseSync,
  entry: {actor:string; target:string; action:string; at:string}) {
  ensureAuditChain(db);
  const last = db.prepare(`SELECT seq,hash FROM account_audit WHERE seq IS NOT NULL
    ORDER BY seq DESC LIMIT 1`).get() as {seq:number; hash:string} | undefined;
  const seq = (last?.seq ?? 0) + 1;
  const previous = last?.hash ?? auditGenesis;
  const hash = digest(seq, previous, entry.actor, entry.target, entry.action, entry.at);
  db.prepare(`INSERT INTO account_audit(actor,target,action,at,seq,prev_hash,hash) VALUES(?,?,?,?,?,?,?)`)
    .run(entry.actor, entry.target, entry.action, entry.at, seq, previous, hash);
  return {seq, hash};
}

export function verifyAuditChain(db: DatabaseSync) {
  ensureAuditChain(db);
  const rows = db.prepare(`SELECT seq,prev_hash,hash,actor,target,action,at FROM account_audit
    ORDER BY seq`).all() as AuditRow[];
  let previous = auditGenesis;
  let expected = 1;
  for (const row of rows) {
    if (row.seq !== expected)
      return {valid:false, entries:rows.length, lastSeq:rows.at(-1)?.seq ?? 0,
        lastHash:rows.at(-1)?.hash ?? auditGenesis, brokenAt:{seq:expected, reason:"missing_entry"}};
    if (row.prev_hash !== previous)
      return {valid:false, entries:rows.length, lastSeq:rows.at(-1)?.seq ?? 0,
        lastHash:rows.at(-1)?.hash ?? auditGenesis, brokenAt:{seq:row.seq, reason:"broken_link"}};
    if (row.hash !== digest(row.seq, previous, row.actor, row.target, row.action, row.at))
      return {valid:false, entries:rows.length, lastSeq:rows.at(-1)?.seq ?? 0,
        lastHash:rows.at(-1)?.hash ?? auditGenesis, brokenAt:{seq:row.seq, reason:"hash_mismatch"}};
    previous = row.hash;
    expected += 1;
  }
  return {valid:true, entries:rows.length, lastSeq:rows.at(-1)?.seq ?? 0, lastHash:previous};
}

type Checkpoint = {kind:string; version:number; seq:number; hash:string; at:string; entries:number};
export const checkpointPayload = (value: Checkpoint) => JSON.stringify(value);

export function writeAuditCheckpoint(db: DatabaseSync, env = process.env) {
  const dir = env.SEZAR_AUDIT_CHECKPOINT_DIR;
  const keyFile = env.SEZAR_AUDIT_SIGNING_KEY_FILE;
  if (!dir || !isAbsolute(dir)) throw new Error("Set SEZAR_AUDIT_CHECKPOINT_DIR to an absolute path.");
  if (!keyFile || !isAbsolute(keyFile)) throw new Error("Set SEZAR_AUDIT_SIGNING_KEY_FILE to an absolute path.");
  const chain = verifyAuditChain(db);
  if (!chain.valid) throw new Error("The audit chain is broken; refusing to sign a checkpoint.");
  const payload: Checkpoint = {kind:"sezar-audit-checkpoint", version:1, seq:chain.lastSeq,
    hash:chain.lastHash, at:new Date().toISOString(), entries:chain.entries};
  const body = checkpointPayload(payload);
  const signature = sign(null, Buffer.from(body), createPrivateKey(readFileSync(keyFile, "utf8"))).toString("base64");
  mkdirSync(dir, {recursive:true, mode:0o700});
  const path = join(dir, `checkpoint-${String(payload.seq).padStart(12, "0")}.json`);
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify({payload, signature}) + "\n", {mode:0o600, flag:"w"});
  renameSync(temp, path);
  return {seq:payload.seq, hash:payload.hash, entries:payload.entries, at:payload.at, path};
}

function latestCheckpoint(dir: string) {
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  const files = names.filter(name => checkpointPattern.test(name))
    .sort((left, right) => Number(right.match(checkpointPattern)![1]) - Number(left.match(checkpointPattern)![1]));
  if (!files.length) return null;
  const path = join(dir, files[0]);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {payload:Checkpoint; signature:string};
  return {...parsed, path};
}

export function verifyCheckpointSignature(payload: Checkpoint, signature: string, publicKeyPem: string) {
  try {
    return verify(null, Buffer.from(checkpointPayload(payload)), createPublicKey(publicKeyPem), Buffer.from(signature, "base64"));
  } catch { return false; }
}

/** Chain report plus the latest external checkpoint, so a deleted tail is visible. */
export function auditChainReport(db: DatabaseSync, env = process.env) {
  const chain = verifyAuditChain(db);
  const dir = env.SEZAR_AUDIT_CHECKPOINT_DIR;
  const latest = dir && isAbsolute(dir) ? latestCheckpoint(dir) : null;
  if (!latest) return {...chain, checkpoint:null, truncated:false};
  const publicFile = env.SEZAR_AUDIT_PUBLIC_KEY_FILE;
  const signatureValid = publicFile && isAbsolute(publicFile)
    ? verifyCheckpointSignature(latest.payload, latest.signature, readFileSync(publicFile, "utf8")) : null;
  if (latest.payload.seq > chain.lastSeq)
    return {...chain, checkpoint:latest.payload, signatureValid, truncated:true, checkpointState:"truncated"};
  const row = db.prepare("SELECT hash FROM account_audit WHERE seq=?").get(latest.payload.seq) as {hash:string} | undefined;
  const matches = !!row && row.hash === latest.payload.hash;
  return {...chain, checkpoint:latest.payload, signatureValid, truncated:false,
    checkpointState:matches ? "matches" : "mismatch"};
}
