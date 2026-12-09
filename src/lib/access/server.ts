import {licenseStatus} from "../licensing/server.mjs";
import {defaultPreferences,languages,type Language} from "./preferences";
import {permittedPages,visibilityTarget} from "../cycle/navigation";
import { createHash, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isIP } from "node:net";
import {decryptSecret,encryptSecret,generateRecoveryCodes,mfaKey,newSecret,recoveryDigest,totpStep} from "./mfa";
import {appendAudit,auditChainReport,ensureAuditChain,writeAuditCheckpoint} from "./audit-chain";
import { DatabaseSync } from "node:sqlite";
import { accountOperations, initialPermissions, permissionLabels, permissionPresets, seedUsers } from "@/lib/access/seed";
import { CycleError } from "@/lib/cycle/actions";
import { TransitionRejection } from "@/lib/cycle/transitions";
import type { AppUser, PermissionKey, Role } from "@/lib/dcb/types";
import { allowed, canCreateAccount, canGrantPermissions, canManage, canManagePageVisibility, isGrantable, mayOpenAccountManagement, mayRevoke, mayScopeCities } from "./policy";

export class AccessError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const sessionName = process.env.SEZAR_BOOTSTRAP_LOCAL_OWNER==="1"?"sezar_company_session":"sezar_session";
const lifetime = 8 * 60 * 60;
const scryptCost={N:131_072,r:8,p:1,maxmem:160*1024*1024};
const passwordVersion="scrypt-v2";
const dummyHash = passwordVersion+":"+"0".repeat(32)+":"+"0".repeat(128);
const badLogin="اسم الدخول أو كلمة المرور غير صحيحة، أو أن الحساب معطّل.";
const commercial=()=>process.env.SEZAR_COMMERCIAL==="1";
const needsMfa=(role:unknown)=>commercial()&&(role==="gm"||role==="admin");
const seconds=600;

const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;
let connection: DatabaseSync | undefined;

// One structured line per response, emitted from respond(). The route and start
// time are captured when a request first reaches the access helper, so the 503/
// 500 paths from failed() are logged too, with the same requestId as the
// X-Request-ID header. Never logs bodies or query strings.
type RequestTrace = { requestId: string; route: string; startedAt: number };
const traces = new AsyncLocalStorage<RequestTrace>();
function beginRequest(request: Request) {
  if (traces.getStore()) return;
  traces.enterWith({ requestId: randomUUID(), route: new URL(request.url).pathname, startedAt: performance.now() });
}
function logRequest(status: number, requestId: string) {
  const trace = traces.getStore();
  if (!trace || (trace.route==="/api/access/session"&&status===200)) return;
  console.log(JSON.stringify({
    requestId,
    route: trace.route,
    status,
    ...(status===401||status===403||status===429?{event:trace.route==="/api/access/login"?"login-denied":"access-denied"}:{}),
    statusClass: `${Math.floor(status / 100)}xx`,
    latencyMs: Math.round(performance.now() - trace.startedAt),
  }));
}

function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return passwordVersion+":"+salt+":"+scryptSync(password,salt,64,scryptCost).toString("hex");
}
function hashParts(stored:string):{salt:string;hash:string;cost:typeof scryptCost|Record<string,never>}{
  const current=stored.startsWith(passwordVersion+":");
  const [salt,hash]=(current?stored.slice(passwordVersion.length+1):stored).split(":");
  return {salt,hash,cost:current?scryptCost:{}};
}
function matches(password: string, stored: string) {
  const {salt,hash,cost}=hashParts(stored);
  return timingSafeEqual(scryptSync(password,salt,64,cost),Buffer.from(hash,"hex"));
}
function derive(password:string,salt:string,options:typeof scryptCost|Record<string,never>){
  return new Promise<Buffer>((resolve,reject)=>
    scrypt(password,salt,64,options,(error,key)=>error?reject(error):resolve(key)));
}
async function matchesLogin(password:string,stored:string){
  const {salt,hash,cost}=hashParts(stored);
  const key=await derive(password,salt,cost);
  const valid=timingSafeEqual(key,Buffer.from(hash,"hex"));
  if(!valid&&cost!==scryptCost)await derive(password,"0".repeat(32),scryptCost);
  return valid;
}
function tokenHash(token: string) { return createHash("sha256").update(token).digest("hex"); }
function storagePath() {
  const cwd = process.cwd();
  const root = basename(cwd) === "standalone" && basename(dirname(cwd)) === ".next" ? resolve(cwd, "../..") : cwd;
  return resolve(/* turbopackIgnore: true */ process.env.SEZAR_ACCOUNTS_DB || join(root, "runtime", "accounts.sqlite"));
}
function database() {
  if (connection) return connection;
  const path = storagePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('gm','commercial','finance','sales','admin')), active INTEGER NOT NULL,
        lastLogin TEXT NOT NULL, isCore INTEGER NOT NULL, createdAt TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expiry INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account_audit(id INTEGER PRIMARY KEY, actor TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS login_attempts(user TEXT PRIMARY KEY, failures INTEGER NOT NULL, expires INTEGER NOT NULL);
      PRAGMA foreign_keys=ON;`);
    db.exec("BEGIN IMMEDIATE");
    try {
      const legacy=db.prepare("PRAGMA table_info(accounts)").all().some(c=>c.name==="data");
      if(legacy){
        db.exec("ALTER TABLE sessions RENAME TO former_sessions; ALTER TABLE accounts RENAME TO former_accounts;");
        db.exec(`CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('gm','commercial','finance','sales','admin')), active INTEGER NOT NULL,
        lastLogin TEXT NOT NULL, isCore INTEGER NOT NULL, createdAt TEXT NOT NULL, hash TEXT NOT NULL);
          CREATE TABLE sessions(token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expiry INTEGER NOT NULL);`);
      }
      db.exec("CREATE TABLE IF NOT EXISTS account_permissions(account TEXT REFERENCES accounts(id) ON DELETE CASCADE, permission TEXT NOT NULL, PRIMARY KEY(account,permission))");
      db.exec("CREATE TABLE IF NOT EXISTS account_cities(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,city TEXT NOT NULL,PRIMARY KEY(account,city))");
      db.exec("CREATE TABLE IF NOT EXISTS account_hidden_pages(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,page TEXT NOT NULL,PRIMARY KEY(account,page))");
      db.exec("CREATE TABLE IF NOT EXISTS account_preferences(account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,language TEXT NOT NULL,reduce_motion INTEGER NOT NULL)");
      if(legacy){
        for(const row of db.prepare("SELECT data,hash FROM former_accounts").all())upsert(db,JSON.parse(String(row.data)),String(row.hash));
        db.exec("INSERT INTO sessions SELECT * FROM former_sessions; DROP TABLE former_sessions; DROP TABLE former_accounts;");
      }
      if(!db.prepare("PRAGMA table_info(sessions)").all().some(column=>column.name==="mfa")){
        db.exec("ALTER TABLE sessions ADD COLUMN mfa INTEGER NOT NULL DEFAULT 0");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS account_mfa (
        account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, secret TEXT NOT NULL, last_step INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS mfa_enrollment (
          challenge TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          secret TEXT NOT NULL, expiry INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS mfa_enrollment_expiry ON mfa_enrollment(expiry);
        CREATE TABLE IF NOT EXISTS mfa_recovery (
          account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, digest TEXT NOT NULL, PRIMARY KEY(account,digest));
        CREATE TABLE IF NOT EXISTS auth_rates (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expiry INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS auth_rates_expiry ON auth_rates(expiry);`);
      // Translate existing implicit account-management rights once, preserving later revocations.
      db.exec("CREATE TABLE IF NOT EXISTS account_schema_changes (id TEXT PRIMARY KEY)");
      if(db.prepare("INSERT OR IGNORE INTO account_schema_changes(id) VALUES ('account-operations-v1')").run().changes){
        const backfill=db.prepare(`INSERT OR IGNORE INTO account_permissions(account,permission)
          SELECT a.id,? FROM accounts a JOIN account_permissions p ON p.account=a.id
          WHERE a.role='admin' AND p.permission='users_admin'`);
        for(const key of Object.values(accountOperations))backfill.run(key);
      }
      const localOwnerSetup=process.env.SEZAR_BOOTSTRAP_LOCAL_OWNER==="1"&&
        process.env.SEZAR_COMMERCIAL==="1"&&process.env.SEZAR_HOST==="127.0.0.1";
      if (!db.prepare("SELECT 1 FROM accounts LIMIT 1").get() &&
          (localOwnerSetup||process.env.SEZAR_BOOTSTRAP==="1")) {
        if(!localOwnerSetup)console.warn("[sezar] Seeding bootstrap accounts (SEZAR_BOOTSTRAP=1). Disable SEZAR_BOOTSTRAP after first login.");
        const users=localOwnerSetup?seedUsers.filter(user=>user.role==="gm"&&user.active):seedUsers;
        const welcome: {username:string;role:AppUser["role"];password:string}[]=[];
        for (const user of users) {
          const password=randomBytes(18).toString("base64url");
          upsert(db, { ...user, lastLogin: "لم يسجّل بعد" }, hashPassword(password));
          if(user.active)welcome.push({username:user.username,role:user.role,password});
        }
        const setup = join(dirname(path), basename(path) + ".initial-logins.json");
        const temp = setup + "." + randomUUID();
        writeFileSync(temp, JSON.stringify(welcome, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        renameSync(temp, setup);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } catch (error) { db.close(); throw error; }
  ensureAuditChain(db);
  connection = db;
  return db;
}
function upsert(db: DatabaseSync, user: AppUser, hash?: string) {
  const values=[user.name,user.role,Number(user.active),user.lastLogin,Number(!!user.isCore),user.createdAt];
  if(hash){
    db.prepare(`INSERT INTO accounts(name,role,active,lastLogin,isCore,createdAt,id,username,hash)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash`).run(...values,user.id,user.username,hash);
  }
  db.prepare("UPDATE accounts SET name=?,role=?,active=?,lastLogin=?,isCore=?,createdAt=? WHERE id=?").run(...values,user.id);
  db.prepare("DELETE FROM account_permissions WHERE account=?").run(user.id);
  const grant=db.prepare("INSERT INTO account_permissions VALUES(?,?)");
  for(const key of new Set(user.permissions))grant.run(user.id,key);
}
function parse(row:Record<string,unknown>): AppUser {
  const permissions=database().prepare("SELECT permission FROM account_permissions WHERE account=? ORDER BY rowid").all(String(row.id)).map(k=>k.permission as PermissionKey);
  const cities=database().prepare("SELECT city FROM account_cities WHERE account=? ORDER BY city").all(String(row.id)).map(r=>String(r.city));
  const hiddenPages=database().prepare("SELECT page FROM account_hidden_pages WHERE account=? ORDER BY page").all(String(row.id)).map(r=>String(r.page));
  const prefs=database().prepare("SELECT language,reduce_motion FROM account_preferences WHERE account=?").get(String(row.id));
  const preferences=prefs?{language:prefs.language as Language,reduceMotion:!!prefs.reduce_motion}:defaultPreferences;
  return {cities,hiddenPages,preferences,id:String(row.id),name:String(row.name),username:String(row.username),role:row.role as Role,active:!!row.active,isCore:!!row.isCore,lastLogin:String(row.lastLogin),createdAt:String(row.createdAt),permissions};
}
export function sessionUser(user:AppUser|null){
  if(!user)return null;
  const license=licenseStatus();
  return license.required?{...user,licenseFeatures:license.features}:user;
}
function readToken(request: Request) {
  return request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${sessionName}=([0-9a-f]{64})(?:;|$)`))?.[1];
}
export function principal(request: Request) {
  const token = readToken(request);
  if (!token) return null;
  const row = database().prepare(`SELECT a.*,s.mfa AS verified_mfa FROM sessions s JOIN accounts a ON a.id=s.account
    WHERE s.token=? AND s.expiry>?`).get(tokenHash(token), Date.now());
  if(!row||(needsMfa(row.role)&&row.verified_mfa!==1))return null;
  const user=parse(row);
  return user.active?user:null;
}
const writeRates=new Map<string,{since:number;count:number}>();
function throttle(user:AppUser,route:string){
  const now=Date.now(),key=user.id+"|"+(route.includes("scenario")?"scenario":route);
  const previous=writeRates.get(key);
  if(!previous||now-previous.since>=60_000){
    for(const [k,v] of writeRates)if(now-v.since>=60_000)writeRates.delete(k);
    writeRates.set(key,{since:now,count:1});
  }else if(++previous.count>(route.includes("core")||route.includes("scenario")?30:240))throw new AccessError(429,"تجاوز الحساب حد الطلبات خلال دقيقة. انتظر قليلاً قبل المحاولة.");
}
// Mutations must come from this origin. Reject cross-site requests via
// Sec-Fetch-Site when the browser sends it; otherwise a present Origin must
// match Host. Caddy passes the original Host through to a plain-HTTP upstream,
// so Host is the public host there. A request with neither header is allowed:
// it cannot be a cross-site browser form or fetch.
export function sameOrigin(request: Request) {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
  const message = "افتح سيزار من نفس الموقع لإرسال الطلب.";
  const site = request.headers.get("sec-fetch-site");
  if (site === "cross-site") throw new AccessError(403, message);
  // Browsers set this header themselves and cannot be made to forge it. A reverse
  // proxy may rewrite Host to an internal address (the cloud preview tunnel sends
  // 10.x:3000 while Origin keeps the public host), so the Origin/Host comparison
  // below cannot settle a request the browser already reports as same-origin.
  if (site === "same-origin") return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  let originHost = "";
  try { originHost = new URL(origin).host; } catch { /* "null" or malformed */ }
  const host = request.headers.get("host") || new URL(request.url).host;
  if (!originHost || originHost !== host) throw new AccessError(403, message);
}
export function requirePrincipal(request: Request, permission?: PermissionKey) {
  beginRequest(request);
  const user = principal(request);
  if (!user) throw new AccessError(401, "سجّل الدخول بحساب فعّال.");
  if (permission && !allowed(user, permission)) throw new AccessError(403, "هذه الصلاحية غير متاحة لحسابك.");
  if(request.method==="POST"){sameOrigin(request);throttle(user,new URL(request.url).pathname);}
  return user;
}
function isRespondOptions(value: unknown): value is { requestId?: string; headers?: HeadersInit } {
  if (!value || typeof value !== "object" || value instanceof Headers) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => key === "requestId" || key === "headers");
}
function requestIdFromHeaders(headers: HeadersInit): string | undefined {
  if (headers instanceof Headers) return headers.get("X-Request-ID") ?? undefined;
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => String(key).toLowerCase() === "x-request-id");
    return found ? String(found[1]) : undefined;
  }
  const record = headers as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === "x-request-id") return String(record[key]);
  }
  return undefined;
}
export function respond(data: unknown, status = 200, third?: HeadersInit | { requestId?: string; headers?: HeadersInit }, fourth?: { requestId?: string }) {
  let headers: HeadersInit = {};
  let requestId: string | undefined;
  if (isRespondOptions(third)) {
    requestId = third.requestId;
    headers = third.headers ?? {};
  } else if (third) {
    headers = third as HeadersInit;
    requestId = fourth?.requestId;
  }
  const resolvedId = requestId ?? requestIdFromHeaders(headers) ?? traces.getStore()?.requestId ?? randomUUID();
  const all = new Headers(headers);
  all.set("Cache-Control", "no-store");
  all.set("X-Request-ID", resolvedId);
  logRequest(status, resolvedId);
  return Response.json(data, { status, headers: all });
}
function isHttpError(error: unknown): error is AccessError | CycleError | TransitionRejection {
  return error instanceof AccessError || error instanceof CycleError || error instanceof TransitionRejection;
}
function isSqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const extra = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  const primary = typeof extra.errcode === "number" ? (extra.errcode & 0xff) : null;
  if (primary === 5 || primary === 6) return true;
  const text = `${extra.message ?? ""} ${extra.errstr ?? ""}`.toLowerCase();
  return text.includes("busy") || text.includes("locked");
}
export function failed(error: unknown) {
  const requestId = traces.getStore()?.requestId ?? randomUUID();
  if (isHttpError(error)) {
    if(error.status>=500)console.error({ requestId, error: error.message, stack: error.stack });
    return respond({ error: error.message }, error.status, { requestId });
  }
  if (isSqliteBusy(error)) {
    console.error({ requestId, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
    return respond({ error: "تعذّر الوصول إلى خدمة الحسابات.", retry: true }, 503, { "Retry-After": "1", "X-Request-ID": requestId }, { requestId });
  }
  console.error({ requestId, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
  return respond({ error: "تعذر إكمال الطلب.", requestId }, 500, { requestId });
}
export function traceRequest(request:Request){beginRequest(request);}
export async function bodyOf(request: Request, maxBytes=16384) {
  beginRequest(request);
  sameOrigin(request);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new AccessError(415, "صيغة الطلب غير مدعومة.");
  const reader = request.body?.getReader();
  if (!reader) throw new AccessError(400, "الطلب فارغ.");
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) {
        void reader.cancel();
        throw new AccessError(413, "الطلب أكبر من الحد المسموح.");
      }
      text += decoder.decode(value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AccessError) throw error;
    throw new AccessError(400, "صيغة الطلب غير صالحة.");
  } finally { reader.releaseLock(); }
}
function cookie(request: Request, token: string, ttl: number) {
  const secure = commercial() || new URL(request.url).protocol === "https:" || process.env.SEZAR_SECURE_COOKIES === "1";
  return `${sessionName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ttl}${secure ? "; Secure" : ""}`;
}
function sourceIp(request:Request){
  // The commercial launcher only listens on loopback. Caddy replaces this header.
  const value=process.env.SEZAR_TRUST_CADDY==="1"?request.headers.get("x-sezar-client-ip"):"";
  return value&&isIP(value)?value:"loopback";
}
function charge(db:DatabaseSync,key:string,now:number,limit:number){
  const row=db.prepare(`INSERT INTO auth_rates VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET
    attempts=attempts+1 RETURNING attempts,expiry`).get(key,now+seconds*1000)!;
  if(Number(row.attempts)>limit)return Math.max(1,Math.ceil((Number(row.expiry)-now)/1000));
  return 0;
}
function rateDenied(wait:number){
  return respond({error:"تجاوزت حد محاولات الدخول. حاول لاحقًا."},429,{"Retry-After":String(wait)});
}
function discardInitialCredential(username:string){
  if(!commercial())return;
  const path=storagePath()+".initial-logins.json";
  let temp:string|undefined;
  try{
    const entries=JSON.parse(readFileSync(path,"utf8")) as {username:string}[];
    if(!entries.some(entry=>entry.username===username))return;
    const remaining=entries.filter(entry=>entry.username!==username);
    if(!remaining.length){unlinkSync(path);return;}
    temp=path+"."+randomUUID();
    writeFileSync(temp,JSON.stringify(remaining,null,2)+"\n",{mode:0o600,flag:"wx"});
    renameSync(temp,path);
    temp=undefined;
  }catch(error){
    if(temp)try{unlinkSync(temp);}catch{}
    if(!(error instanceof Error&&"code" in error&&error.code==="ENOENT"))
      console.error("[sezar] Initial credential cleanup failed. Remove the used credential from the local setup file.");
  }
}
export async function login(request: Request, data: Record<string, unknown>) {
  beginRequest(request);
  const username=typeof data.username==="string"?data.username.trim().toLowerCase():"";
  const password=typeof data.password==="string"?data.password:"";
  const validUsername=usernamePattern.test(username);
  const db=database(),now=Date.now(),ip=sourceIp(request);
  const pair=tokenHash("pair:"+ip+":"+(validUsername?username:"invalid"));
  db.prepare("DELETE FROM auth_rates WHERE expiry<=?").run(now);
  const ipWait=charge(db,tokenHash("ip:"+ip),now,60);
  if(ipWait)return rateDenied(ipWait);
  const pairWait=charge(db,pair,now,8);
  if(pairWait)return rateDenied(pairWait);
  if(!validUsername||!password||password.length>128)throw new AccessError(401,badLogin);
  const row=db.prepare("SELECT * FROM accounts WHERE username=?").get(username);
  if(!await matchesLogin(password,String(row?.hash||dummyHash))||!row?.active)throw new AccessError(401,badLogin);
  const id=String(row.id);
  const stored=String(row.hash);
  const upgraded=!stored.startsWith(passwordVersion+":")?await (async()=>{
    const salt=randomBytes(16).toString("hex");
    return passwordVersion+":"+salt+":"+(await derive(password,salt,scryptCost)).toString("hex");
  })():stored;
  const factorRate=tokenHash("factor:"+id);
  if(needsMfa(row.role)&&typeof data.code==="string"&&data.code.trim()){
    const factorWait=charge(db,factorRate,now,8);
    if(factorWait)return rateDenied(factorWait);
  }
  let recoveryCodes:string[]|undefined;
  db.exec("BEGIN IMMEDIATE");
  try{
    const current=db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
    if(!current?.active||current.hash!==stored)throw new AccessError(401,badLogin);
    const mfa=needsMfa(current.role);
    if(mfa){
      mfaKey();
      const code=typeof data.code==="string"?data.code.trim():"";
      const enrolled=db.prepare("SELECT secret,last_step FROM account_mfa WHERE account=?").get(id);
      if(!enrolled){
        const challenge=typeof data.challenge==="string"&&/^[a-f0-9]{64}$/.test(data.challenge)?tokenHash(data.challenge):"";
        if(!challenge&&!code){
          db.prepare("DELETE FROM mfa_enrollment WHERE expiry<=?").run(now);
          const {secret,label}=newSecret();
          const token=randomBytes(32).toString("hex");
          db.prepare("INSERT INTO mfa_enrollment VALUES (?,?,?,?)").run(tokenHash(token),id,encryptSecret(secret,id),now+seconds*1000);
          db.exec("COMMIT");
          return respond({mfa:"enroll",secret:label,challenge:token},202);
        }
        const pending=db.prepare("SELECT secret FROM mfa_enrollment WHERE challenge=? AND account=? AND expiry>?").get(challenge,id,now);
        if(!pending)throw new AccessError(401,"انتهت صلاحية إعداد تطبيق المصادقة. ابدأ تسجيل الدخول من جديد.");
        const step=totpStep(decryptSecret(String(pending.secret),id),code,now,-1);
        if(step===null)throw new AccessError(401,"رمز المصادقة غير صالح.");
        db.prepare("INSERT INTO account_mfa VALUES(?,?,?)").run(id,pending.secret,step);
        db.prepare("DELETE FROM mfa_enrollment WHERE account=?").run(id);
        recoveryCodes=generateRecoveryCodes();
        const add=db.prepare("INSERT INTO mfa_recovery VALUES(?,?)");
        for(const value of recoveryCodes)add.run(id,recoveryDigest(id,value)!);
      }else{
        if(!code){
          db.exec("COMMIT");
          return respond({mfa:"verify"},202);
        }
        const step=totpStep(decryptSecret(String(enrolled.secret),id),code,now,Number(enrolled.last_step));
        if(step!==null)db.prepare("UPDATE account_mfa SET last_step=? WHERE account=?").run(step,id);
        else{
          const digest=recoveryDigest(id,code);
          if(!digest||!db.prepare("DELETE FROM mfa_recovery WHERE account=? AND digest=?").run(id,digest).changes)
            throw new AccessError(401,"رمز المصادقة أو الاسترداد غير صالح أو سبق استخدامه.");
        }
      }
    }
    const token=randomBytes(32).toString("hex");
    db.prepare("DELETE FROM auth_rates WHERE key IN (?,?)").run(pair,factorRate);
    db.prepare("DELETE FROM sessions WHERE expiry<=?").run(now);
    const previous=readToken(request);
    if(previous)db.prepare("DELETE FROM sessions WHERE token=?").run(tokenHash(previous));
    db.prepare("INSERT INTO sessions(token,account,expiry,mfa) VALUES(?,?,?,?)").run(tokenHash(token),id,now+lifetime*1000,Number(mfa));
    const lastLogin=new Date(now).toISOString();
    db.prepare("UPDATE accounts SET lastLogin=?,hash=? WHERE id=?").run(lastLogin,upgraded,id);
    const user=sessionUser(parse({...current,lastLogin}));
    db.exec("COMMIT");
    discardInitialCredential(username);
    return respond({user,...(recoveryCodes?{recoveryCodes}:{})},200,{"Set-Cookie":cookie(request,token,lifetime)});
  }catch(error){db.exec("ROLLBACK");throw error;}
}
export function logout(request: Request) {
  const token = readToken(request);
  if (token) database().prepare("DELETE FROM sessions WHERE token=?").run(tokenHash(token));
  return respond({ user: null }, 200, { "Set-Cookie": cookie(request, "", 0) });
}
export function activeAccounts() {
  return database().prepare("SELECT * FROM accounts WHERE active=1 ORDER BY rowid").all().map(row=>parse(row));
}
export function accountList() {
  const db = database();
  return {
    users: db.prepare("SELECT * FROM accounts ORDER BY rowid").all().map(row => parse(row)),
    audit: db.prepare("SELECT actor,target,action,at FROM account_audit ORDER BY id DESC LIMIT 20").all(),
  };
}
export function auditChainStatus(actor:AppUser){
  if(!["gm","admin"].includes(actor.role))throw new AccessError(403,"سلسلة التدقيق متاحة للإدارة فقط.");
  return auditChainReport(database());
}
export function createAuditCheckpoint(actor:AppUser){
  if(!["gm","admin"].includes(actor.role))throw new AccessError(403,"نقاط تحقق التدقيق متاحة للإدارة فقط.");
  try{return writeAuditCheckpoint(database());}
  catch(error){throw new AccessError(503,error instanceof Error?error.message:"تعذر إنشاء نقطة تحقق التدقيق.");}
}
export function managedAccounts(actor:AppUser){
  if(!mayOpenAccountManagement(actor))throw new AccessError(403,"إدارة الحسابات لصاحب الصلاحية.");
  if(actor.role!=="gm")return accountList();
  const db=database();
  return {
    users:db.prepare("SELECT * FROM accounts WHERE role='admin' ORDER BY rowid").all().map(row=>parse(row)),
    audit:db.prepare(`SELECT actor,target,action,at FROM account_audit
      WHERE target IN (SELECT username FROM accounts WHERE role='admin') ORDER BY id DESC LIMIT 20`).all(),
  };
}
function passwordFor(value: unknown) {
  if (typeof value !== "string" || value.length < 12 || value.length > 128 || !value.trim())
    throw new AccessError(422, "أدخل كلمة مرور من 12 إلى 128 محرفاً.");
  return value;
}
export function changePassword(request: Request, data: Record<string, unknown>) {
  const user = requirePrincipal(request);
  const password = passwordFor(data.password);
  const db = database();
  const row = db.prepare("SELECT hash FROM accounts WHERE id=?").get(user.id);
  if (typeof data.current !== "string" || data.current.length > 128 || !row || !matches(data.current, String(row.hash)))
    throw new AccessError(422, "كلمة المرور الحالية غير صحيحة.");
  db.exec("BEGIN IMMEDIATE");
  try {
    upsert(db, user, hashPassword(password));
    db.prepare("DELETE FROM sessions WHERE account=?").run(user.id);
    appendAudit(db, {actor:user.username, target:user.username, action:"تغيير كلمة المرور", at:new Date().toISOString()});
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return logout(request);
}
// The owner outranks every account, so losing a screen must not be permanent:
// they restore exactly their role's baseline, never anything beyond it.
export function restoreOwnPermissions(actor: AppUser) {
  if (actor.role !== "gm") throw new AccessError(403, "استعادة الصلاحيات متاحة للمالك فقط.");
  const db = database();
  db.exec("BEGIN IMMEDIATE");
  try {
    upsert(db, { ...actor, permissions: [...permissionPresets.gm] });
    db.prepare("DELETE FROM account_cities WHERE account=?").run(actor.id);
    appendAudit(db, {actor:actor.username, target:actor.username, action:"استعادة صلاحيات المالك الأساسية", at:new Date().toISOString()});
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { user: parse(db.prepare("SELECT * FROM accounts WHERE id=?").get(actor.id)!) };
}
export function updateProfile(actor:AppUser,input:Record<string,unknown>){
  const name=typeof input.name==="string"?input.name.trim():"";
  const {language,reduceMotion}=input;
  if(!name||name.length>90||typeof language!=="string"||!Object.hasOwn(languages,language)||typeof reduceMotion!=="boolean")
    throw new AccessError(422,"راجع الاسم واللغة والإعدادات الشخصية.");
  const db=database();
  db.exec("BEGIN IMMEDIATE");
  try{
    db.prepare("UPDATE accounts SET name=? WHERE id=?").run(name,actor.id);
    db.prepare(`INSERT INTO account_preferences(account,language,reduce_motion) VALUES(?,?,?)
      ON CONFLICT(account) DO UPDATE SET language=excluded.language,reduce_motion=excluded.reduce_motion`)
      .run(actor.id,language,Number(reduceMotion));
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  return {user:sessionUser(parse(db.prepare("SELECT * FROM accounts WHERE id=?").get(actor.id)!))};
}

export function pageVisibilityAccounts(actor:AppUser){
  if(!canManagePageVisibility(actor))throw new AccessError(403,"إدارة ظهور الصفحات لصاحب الصلاحية.");
  const license=licenseStatus();
  const users=accountList().users.filter(user=>actor.role==="gm"||user.role!=="admin"||user.id===actor.id);
  return {users:license.required?users.map(user=>({...user,licenseFeatures:license.features})):users};
}

export function updatePageVisibility(actor:AppUser,input:Record<string,unknown>){
  if(!canManagePageVisibility(actor))throw new AccessError(403,"إدارة ظهور الصفحات لصاحب الصلاحية.");
  const {id,page,visible,section}=input;
  const entry=typeof page==="string"?visibilityTarget(page,section):null;
  if(typeof id!=="string"||typeof page!=="string"||typeof visible!=="boolean"||!entry)
    throw new AccessError(422,"راجع الحساب والصفحة.");
  const db=database();
  db.exec("BEGIN IMMEDIATE");
  try{
    const target=db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
    if(!target)throw new AccessError(404,"الحساب غير موجود.");
    const account=sessionUser(parse(target))!;
    if(account.role==="admin"&&actor.role!=="gm"&&actor.id!==account.id)
      throw new AccessError(403,"المالك يدير ظهور الصفحات لمديري التطبيق الآخرين.");
    const demo=process.env.SEZAR_DEMO==="1"&&process.env.SEZAR_COMMERCIAL!=="1";
    if(!permittedPages(account,demo).some(([key])=>key===page))
      throw new AccessError(403,"ظهور الصفحة يتطلب صلاحية الحساب وترخيص الميزة.");
    if(visible)db.prepare("DELETE FROM account_hidden_pages WHERE account=? AND page=?").run(id,entry.key);
    else db.prepare("INSERT OR IGNORE INTO account_hidden_pages(account,page) VALUES(?,?)").run(id,entry.key);
    appendAudit(db,{actor:actor.username,target:String(target.username),
      action:(visible?"إظهار صفحة ":"إخفاء صفحة ")+entry.title,at:new Date().toISOString()});
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  return pageVisibilityAccounts(actor);
}

export function updateAccounts(actor: AppUser, input: Record<string, unknown>) {
  if(!mayOpenAccountManagement(actor))throw new AccessError(403,"إدارة الحسابات لصاحب الصلاحية.");
  const db = database();
  const action = input.action;
  let target: AppUser;
  let label: string;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (action === "create") {
      if(!canCreateAccount(actor))throw new AccessError(403,"إنشاء الحسابات يتطلب صلاحية مستقلة.");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const username = typeof input.username === "string" ? input.username.trim().toLowerCase() : "";
      if (!name || name.length > 90 || !usernamePattern.test(username)) throw new AccessError(422, "تحقق من الاسم واسم الدخول الإنجليزي.");
      const role=input.role;
      if(actor.role==="gm"?role!=="admin":role!=="commercial"&&role!=="finance"&&role!=="sales")
        throw new AccessError(403,actor.role==="gm"?"المالك ينشئ حساب مدير التطبيق.":"مدير التطبيق ينشئ حسابات التجاري والمالي والمبيعات.");
      if (db.prepare("SELECT 1 FROM accounts WHERE username=?").get(username)) throw new AccessError(409, "اسم الدخول مستخدم.");
      const accountRole=role as Exclude<Role,"gm">;
      const demo=process.env.SEZAR_DEMO==="1"&&process.env.SEZAR_COMMERCIAL!=="1";
      const defaults=demo&&accountRole!=="admin"?permissionPresets[accountRole]:initialPermissions[accountRole];
      target = { id: randomUUID(), name, username, role:accountRole, permissions: [...defaults], active: true,
        lastLogin: "لم يسجّل بعد", createdAt: new Date().toISOString().slice(0, 10) };
      upsert(db, target, hashPassword(passwordFor(input.password)));
      label = "إنشاء الحساب";
    } else {
      if (typeof input.id !== "string") throw new AccessError(400, "معرّف الحساب غير صالح.");
      const row = db.prepare("SELECT * FROM accounts WHERE id=?").get(input.id);
      if (!row) throw new AccessError(404, "الحساب غير موجود.");
      target = parse(row);
      const scoped = action === "permission" || action === "cities";
      const editable=scoped?canGrantPermissions(actor,target):
        (action==="active"||action==="password"||action==="remove")&&canManage(actor,target,action);
      if (!editable)
        throw new AccessError(403, scoped ? "لا يمكنك تعديل صلاحيات هذا الحساب." : "هذا الحساب محمي من التعديل الإداري.");
      if (action === "permission") {
        const key = input.key as PermissionKey;
        if (typeof key !== "string" || !Object.hasOwn(permissionLabels, key) || !isGrantable(target.role, key) || typeof input.granted !== "boolean")
          throw new AccessError(422, "هذه الصلاحية غير قابلة للتعديل لهذا الدور.");
        if (!input.granted && !mayRevoke(target, key))
          throw new AccessError(422, "نبض الشركة أساسي للمالك: بدونه لا يستطيع فتح الاستراتيجية ولا استعادتها.");
        target.permissions = target.permissions.filter(item => item !== key);
        if (input.granted) target.permissions.push(key);
        upsert(db, target);
        label = (input.granted ? "منح " : "سحب ") + permissionLabels[key];
      } else if(action==="cities"){
        if(!Array.isArray(input.cities)||input.cities.length>30||input.cities.some(city=>typeof city!=="string"||!city.trim()||city.length>80))
          throw new AccessError(422,"راجع قائمة المدن.");
        const cities=[...new Set(input.cities.map(city=>city.trim()))];
        if (!mayScopeCities(target, cities))
          throw new AccessError(422, "نطاق المالك كامل دائمًا: تقييد المدن يغلق عنه الاستراتيجية.");
        db.prepare("DELETE FROM account_cities WHERE account=?").run(target.id);
        for(const city of cities)db.prepare("INSERT INTO account_cities VALUES(?,?)").run(target.id,city);
        label="تعديل نطاق المدن";
      } else if (action === "active" && typeof input.active === "boolean") {
        target.active = input.active;
        upsert(db, target);
        if (!target.active) db.prepare("DELETE FROM sessions WHERE account=?").run(target.id);
        label = target.active ? "تفعيل الحساب" : "تعطيل الحساب";
      } else if (action === "password") {
        upsert(db, target, hashPassword(passwordFor(input.password)));
        db.prepare("DELETE FROM sessions WHERE account=?").run(target.id);
        label = "إعادة تعيين كلمة المرور";
      } else if (action === "remove" && !target.isCore) {
        db.prepare("DELETE FROM accounts WHERE id=?").run(target.id);
        label = "حذف الحساب";
      } else throw new AccessError(403, "هذا الإجراء غير متاح للحساب.");
    }
    appendAudit(db, {actor:actor.username, target:target.username, action:label, at:new Date().toISOString()});
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return managedAccounts(actor);
}
export function ensureAccounts() { database(); }

export function executionAccount(identity:string){
  const row=database().prepare("SELECT * FROM accounts WHERE active=1 AND username=?").get(identity);
  return row?parse(row):null;
}

export function findSalesAccount(identity:string){
  const r=database().prepare("SELECT id,username FROM accounts WHERE role='sales' AND active=1 AND username=?").get(identity);
  return r?{id:String(r.id),username:String(r.username)}:null;
}
