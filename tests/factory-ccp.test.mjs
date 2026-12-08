import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {startTestServer} from "./account-fixtures.mjs";

test("CCP holds a pilot batch until a distinct corrective reading and quality disposition",async()=>{
  const dir = await mkdtemp(join(tmpdir(),"factory-ccp-"));
  const bpDb = join(dir,"bp.sqlite");
  let brain,bakery;
  try {
    execFileSync(process.execPath,["bakerypulse/src/seed.mjs"],{env:{...process.env,BP_DB_PATH:bpDb}});
    const database = new DatabaseSync(bpDb);
    const fact = database.prepare(`SELECT b.id AS batch,b.line_id AS line,q.id AS spec,q.unit
      FROM batches b JOIN work_orders w ON w.id=b.work_order_id JOIN quality_specs q ON q.item_id=w.item_id
      WHERE b.status='reviewed' ORDER BY q.id LIMIT 1`).get();
    const hold = database.prepare("SELECT id FROM batch_holds WHERE batch_id=? AND status='held'").get(fact.batch);
    database.close();
    brain = await startTestServer(dir,join(dir,"cycle.sqlite"),false,{
      SUPER_BRAIN_CCP_RULES:JSON.stringify([{spec:fact.spec,line:fact.line,unit:fact.unit,min:10,max:20,version:"test-v1"}]),
    });
    Object.assign(process.env,{BP_DB_PATH:bpDb,BP_SEED_DEMO:"0",BP_AUTOSYNC:"0",ERP_ADAPTER:"read-only",
      BP_SHIFT_PILOT_LINE_ID:fact.line,BP_CCP_SPEC_ID:fact.spec,
      SUPER_BRAIN_URL:brain.base,SUPER_BRAIN_CLIENT_ID:"tests",SUPER_BRAIN_CLIENT_KEY:brain.clientKey,
      SUPER_BRAIN_ACCOUNTS:JSON.stringify({ingest:{user:"marwa.admin",
        password:brain.seeds.find(row => row.username === "marwa.admin").password}})});
    const {startServer} = await import("../bakerypulse/src/server.mjs");
    bakery = await startServer({port:0,host:"127.0.0.1",quiet:true});
    const call = (path,body,cookie) => fetch(`http://127.0.0.1:${bakery.port}${path}`,{
      method:body?"POST":"GET",headers:{"content-type":"application/json",...(cookie?{cookie}:{})},
      body:body&&JSON.stringify(body)});
    const login = async username => {
      const response = await call("/api/auth/login",{username,password:"BakeryPulse!1"});
      assert.equal(response.status,200);
      return response.headers.getSetCookie()[0].split(";")[0];
    };
    const quality = await login("quality.lead");
    const gm = await login("gm");
    const release = () => call(`/api/holds/${hold.id}/release`,{note:"تصحيح مؤكد وموثق للجودة",evidence:"QA-1"},quality);
    assert.equal((await release()).status,409);
    const reading = (value,checkedAt) => call(`/api/batches/${fact.batch}/quality-check`,{
      value,specId:fact.spec,checkedAt,result:"pass",
    },quality);
    const deviation = await (await reading(5,new Date(Date.now()-5000).toISOString())).json();
    assert.equal(deviation.ccp,"deviation");
    const shift = await (await call("/api/factory-shifts",{action:"review",line:fact.line},gm)).json();
    assert.ok(shift.exceptions.some(entry => entry.id === `ccp:${deviation.id}`));
    const resolve = () => call(`/api/quality/ccp/${deviation.id}/resolve`,{evidence:"QA-CCP-1"},quality);
    assert.equal((await resolve()).status,409);
    assert.equal((await (await reading(15,new Date().toISOString())).json()).ccp,"pass");
    assert.equal((await release()).status,409);
    assert.equal((await resolve()).status,200);
    assert.equal((await release()).status,200);
  } finally {
    await bakery?.close();
    await brain?.close();
    await rm(dir,{recursive:true,force:true});
  }
});
