import { backup, DatabaseSync } from "node:sqlite";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";

const files=["accounts.sqlite","decision-cycle.sqlite"];

async function digest(path){
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(path))hash.update(chunk);
  return hash.digest("hex");
}
function check(path,file){
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec("PRAGMA busy_timeout=5000");
    if(db.prepare("PRAGMA quick_check").get()?.quick_check!=="ok"||
      db.prepare("PRAGMA foreign_key_check").all().length)throw new Error("Invalid database: "+file);
    const table=file===files[0]?"accounts":"metadata";
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
      throw new Error("Unexpected database schema: "+file);
    if(table==="metadata"&&db.prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value!=="live")
      throw new Error("The decision database must be live.");
  }finally{db.close();}
}
async function clone(source,target,file){
  const db=new DatabaseSync(source,{readOnly:true});
  try{db.exec("PRAGMA busy_timeout=5000");await backup(db,target);}finally{db.close();}
  await chmod(target,0o600);
  check(target,file);
}
// The two databases reference each other (task owners, log actors, notification
// recipients). A pair copied at different moments can restore a case whose owner
// no longer exists, so the pair is verified together, not file by file.
function crossCheck(accountsPath,cyclePath){
  const accounts=new DatabaseSync(accountsPath,{readOnly:true});
  const cycle=new DatabaseSync(cyclePath,{readOnly:true});
  const has=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  try{
    const ids=new Set(accounts.prepare("SELECT id FROM accounts").all().map(row=>String(row.id)));
    const refs=[];
    if(has(cycle,"case_tasks"))refs.push(["case_tasks","ownerId"]);
    if(has(cycle,"decision_log"))refs.push(["decision_log","actor_id"]);
    if(has(cycle,"task_notifications"))refs.push(["task_notifications","assignee_id"]);
    if(has(cycle,"notification_recipients"))refs.push(["notification_recipients","account_id"]);
    const dangling=[];
    for(const [table,column] of refs)
      for(const row of cycle.prepare(`SELECT DISTINCT "${column}" AS ref FROM ${table} WHERE "${column}" IS NOT NULL`).all())
        if(!ids.has(String(row.ref)))dangling.push(`${table}.${column}=${row.ref}`);
    if(dangling.length)throw new Error("Account references missing from the decision database: "+dangling.slice(0,5).join(", "));
  }finally{accounts.close();cycle.close();}
}
async function verify(folder){
  const manifest=JSON.parse(await readFile(join(folder,"manifest.json"),"utf8"));
  if(manifest.version!==1)throw new Error("Unsupported backup manifest.");
  for(const file of files){
    const path=join(folder,file);
    if(await digest(path)!==manifest.sha256?.[file])throw new Error("Checksum mismatch: "+file);
    check(path,file);
  }
  crossCheck(join(folder,files[0]),join(folder,files[1]));
}

process.umask(0o077);
const [mode,folder,target]=process.argv.slice(2);
if(!folder||!isAbsolute(folder)||!["backup","verify","restore"].includes(mode))
  throw new Error("Usage: node scripts/commercial-backup.mjs backup|verify|restore /absolute/backup-directory [/absolute/new-restore-directory]");
if(mode==="backup"){
  const inputs=[process.env.SEZAR_ACCOUNTS_DB,process.env.SEZAR_CYCLE_DB];
  if(inputs.some(path=>!path||!isAbsolute(path))||inputs[0]===inputs[1])
    throw new Error("Specify distinct absolute paths to the two live databases.");
  // node:sqlite backup() takes a consistent snapshot of each live WAL database,
  // so the scheduled copy runs while the application is serving. The two files
  // are separate databases and therefore may reflect moments a few milliseconds
  // apart; the manifest and quick_check prove each snapshot is complete.
  inputs.forEach((source,index)=>check(source,files[index]));
  crossCheck(inputs[0],inputs[1]);
  // Writer locks on both files before any copy: the pair is captured between two
  // writes, so a scheduled backup taken while the app runs stays consistent.
  const locks=inputs.map(source=>{
    const db=new DatabaseSync(source);
    db.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
    return db;
  });
  await mkdir(folder,{mode:0o700});
  const sha256={};
  try{
    for(const [index,file] of files.entries()){
      const path=join(folder,file);
      await clone(inputs[index],path,file);
      sha256[file]=await digest(path);
    }
  }finally{
    for(const lock of locks){try{lock.exec("ROLLBACK");}finally{lock.close();}}
  }
  await writeFile(join(folder,"manifest.json"),JSON.stringify({version:1,at:new Date().toISOString(),consistency:"paired-writer-lock",sha256},null,2),{flag:"wx",mode:0o600});
}
await verify(folder);
if(mode==="restore"){
  if(!target||!isAbsolute(target))throw new Error("A new absolute restore directory is required.");
  await mkdir(target,{mode:0o700});
  for(const file of files)await clone(join(folder,file),join(target,file),file);
  const accounts=new DatabaseSync(join(target,files[0]));
  try{
    accounts.exec("DELETE FROM sessions; DELETE FROM login_attempts;");
    for(const table of ["auth_rates","mfa_enrollment"])
      if(accounts.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
        accounts.exec(`DELETE FROM ${table}`);
  }finally{accounts.close();}
}
console.log(mode+" verified");
