import assert from "node:assert/strict";
import {generateKeyPairSync, verify} from "node:crypto";
import {readFile, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {login,startTestServer} from "./account-fixtures.mjs";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(),"audit-chain-"));
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding:{format:"pem",type:"spki"},
    privateKeyEncoding:{format:"pem",type:"pkcs8"},
  });
  const signing = join(dir,"signing.pem"), publicKey = join(dir,"public.pem");
  await writeFile(signing,keys.privateKey,{mode:0o600});
  await writeFile(publicKey,keys.publicKey);
  const settings = {SEZAR_AUDIT_CHECKPOINT_DIR:join(dir,"checkpoints"),
    SEZAR_AUDIT_SIGNING_KEY_FILE:signing,SEZAR_AUDIT_PUBLIC_KEY_FILE:publicKey};
  const server = await startTestServer(dir,join(dir,"cycle.sqlite"),false,settings);
  const cookie = await login(server,"ceasar");
  const send = (resource, method = "GET") => fetch(`${server.base}/api/v1/access/${resource}`,{
    method,headers:{...server.clientHeaders,Cookie:cookie,"Content-Type":"application/json"},
    body:method === "POST" ? "{}" : undefined,
  });
  // Owner permission restore is a sensitive action that appends to the audit chain.
  assert.equal((await send("permissions","POST")).status,200);
  return {dir,server,keys,cookie,send};
}

test("audit rows form a hash chain and a signed checkpoint detects a tampered row", async () => {
  const {dir,server,send} = await fixture();
  try {
    const before = await (await send("audit-verify")).json();
    assert.equal(before.valid,true,JSON.stringify(before));
    assert.ok(before.entries >= 1);
    assert.equal(before.checkpoint,null);

    const created = await (await send("audit-checkpoint","POST")).json();
    assert.ok(created.seq >= 1,JSON.stringify(created));
    const file = await readFile(created.path,"utf8");
    const saved = JSON.parse(file);
    assert.equal(saved.payload.seq,created.seq);
    assert.equal(saved.payload.hash,created.hash);
    const publicKey = (await import("node:crypto")).createPublicKey(await readFile(join(dir,"public.pem"),"utf8"));
    assert.equal(verify(null,Buffer.from(JSON.stringify(saved.payload)),publicKey,Buffer.from(saved.signature,"base64")),true,
      "توقيع نقطة التحقق صالح");

    const verified = await (await send("audit-verify")).json();
    assert.equal(verified.valid,true);
    assert.equal(verified.signatureValid,true);
    assert.equal(verified.checkpointState,"matches");
    assert.equal(verified.truncated,false);

    const db = new DatabaseSync(join(dir,"accounts.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const row = db.prepare("SELECT seq FROM account_audit WHERE seq=?").get(created.seq);
      assert.ok(row);
      db.prepare("UPDATE account_audit SET action=? WHERE seq=?").run("تعديل غير مصرح",created.seq);
    } finally { db.close(); }

    const tampered = await (await send("audit-verify")).json();
    assert.equal(tampered.valid,false);
    assert.equal(tampered.brokenAt.seq,created.seq);
    assert.equal(tampered.brokenAt.reason,"hash_mismatch");
  } finally {
    await server.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test("a deleted tail or middle audit row is detected against the signed checkpoint", async () => {
  const {dir,server,send} = await fixture();
  try {
    const created = await (await send("audit-checkpoint","POST")).json();
    const db = new DatabaseSync(join(dir,"accounts.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("DELETE FROM account_audit WHERE seq=?").run(created.seq);
    } finally { db.close(); }
    const truncated = await (await send("audit-verify")).json();
    assert.equal(truncated.truncated,true,"قطع آخر السلسلة مكشوف");
    assert.equal(truncated.checkpointState,"truncated");

    // Rebuild a longer chain, checkpoint it, then remove a middle row.
    const again = await (await send("permissions","POST")).json();
    assert.ok(again);
    assert.equal((await send("permissions","POST")).status,200);
    const second = await (await send("audit-checkpoint","POST")).json();
    assert.ok(second.seq >= 2);
    const middle = Math.max(1,second.seq - 1);
    const db2 = new DatabaseSync(join(dir,"accounts.sqlite"));
    try {
      db2.exec("PRAGMA busy_timeout=5000");
      db2.prepare("DELETE FROM account_audit WHERE seq=?").run(middle);
    } finally { db2.close(); }
    const gap = await (await send("audit-verify")).json();
    assert.equal(gap.valid,false);
    assert.equal(gap.brokenAt.seq,middle);
    assert.equal(gap.brokenAt.reason,"missing_entry");
  } finally {
    await server.close();
    await rm(dir,{recursive:true,force:true});
  }
});
