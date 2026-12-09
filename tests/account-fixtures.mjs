import {createHmac,randomBytes} from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {licenseFixture} from "./license-fixture.mjs";

export async function startTestServer(dir, cycle = join(dir, "history.sqlite"), demo = true, settings = {}) {
  const license=settings.SEZAR_COMMERCIAL==="1"&&!settings.SEZAR_LICENSE_DIR?await licenseFixture(dir):null;
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const db = join(dir, "accounts.sqlite");
  const clientKey=randomBytes(32).toString("hex");
  const clientHeaders={"x-super-brain-client":"tests","x-super-brain-key":clientKey};
  const commercial=settings.SEZAR_COMMERCIAL==="1";
  const mfaKey=settings.SEZAR_MFA_KEY||randomBytes(32).toString("hex");
  const child = spawn(process.execPath, ["dist/server.mjs"], { env: {
    ...process.env, NEXT_TELEMETRY_DISABLED:"1", HOSTNAME_BIND:"127.0.0.1", SUPER_BRAIN_CLIENT_ID:"tests",SUPER_BRAIN_CLIENT_KEY:clientKey, PORT:String(port),
    SEZAR_DEMO:demo ? "1" : "0", SEZAR_BOOTSTRAP:"1", SEZAR_CYCLE_DB:cycle, SEZAR_ACCOUNTS_DB:db, SEZAR_SECURE_COOKIES:"0",SEZAR_MFA_KEY:mfaKey, ...license?.env, ...settings,
  }});
  let logs = "";
  for (const stream of [child.stdout,child.stderr]) stream.on("data", data => { logs += data; });
  async function close() {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit"); }
    if (process.env.SEZAR_TEST_LOGS) console.error("[sezar test server]\n" + logs);
  }
  for (let i = 0; i < 65; i++) {
    try {
      if ((await fetch(base + "/api/v1/access/session",{headers:{...clientHeaders,...settings.testProxy?{"x-forwarded-proto":"https","x-sezar-client-ip":"192.0.2.41"}:{}}})).ok) {
        const seeds = settings.testSeeds||JSON.parse(await readFile(db + ".initial-logins.json","utf8"));
        return {base,close,seeds,clientKey,clientHeaders,commercial,mfaKey,mfa:settings.testMfa||new Map()};
      }
    } catch {}
    if (child.exitCode !== null) break;
    await setTimeout(150);
  }
  await close();
  throw new Error(logs || "Server did not start.");
}
export function codeFor(label,now=Date.now()){
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let acc=0,bits=0;
  const bytes=[];
  for(const symbol of label){
    acc=(acc<<5)|alphabet.indexOf(symbol);
    bits+=5;
    if(bits>=8){bits-=8;bytes.push((acc>>>bits)&255);}
  }
  const counter=Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now/30_000)));
  const digest=createHmac("sha1",Buffer.from(bytes)).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1)&15)&0x7fffffff)%1_000_000).padStart(6,"0");
}
export async function login(server, username, password = server.seeds.find(item => item.username === username)?.password) {
  const send=(data)=>fetch(server.base + "/api/v1/access/login",{
    method:"POST",headers:{...server.clientHeaders,"Content-Type":"application/json"},body:JSON.stringify({username,password,...data}),
  });
  let response=await send({});
  if(response.status===202){
    const result=await response.json();
    if(result.mfa==="enroll"){
      response=await send({challenge:result.challenge,code:codeFor(result.secret)});
      const payload=await response.clone().json();
      server.mfa.set(username,payload.recoveryCodes);
    }else{
      response=await send({code:server.mfa.get(username)?.shift()});
    }
  }
  assert.equal(response.status,200,await response.clone().text());
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie,/HttpOnly/);
  assert.match(cookie,/SameSite=Strict/);
  return cookie.split(";")[0];
}
