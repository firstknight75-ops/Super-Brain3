import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

test("BakeryPulse signs and acknowledges a stable shift snapshot through Super Brain", async () => {
  const dir = await mkdtemp(join(tmpdir(),"factory-shifts-"));
  let brain,bakery;
  try {
    const profile = {source:"production",period:"2025-02",dueAt:"2025-02-03T10:00:00+03:00",
      owner:"planning",keyField:"order",requiredFields:["quantity"],expectedKeys:["A"]};
    const inbox = join(dir,"inbox");
    await mkdir(inbox);
    const reference = {...profile,source:"erp"};
    profile.reconciliation = {referenceSource:"erp",fields:[{field:"quantity",type:"number"}]};
    await writeFile(join(inbox,"erp.2025-02.json"),JSON.stringify({
      source:"erp",period:profile.period,rows:[{order:"A",quantity:0}],
    }));
    brain = await startTestServer(dir,join(dir,"cycle.sqlite"),false,{
      SUPER_BRAIN_FACTORY_INBOX:inbox,
      SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([profile,reference]),
    });
    Object.assign(process.env,{
      BP_DB_PATH:join(dir,"bakery.sqlite"),BP_SEED_DEMO:"1",BP_AUTOSYNC:"0",ERP_ADAPTER:"read-only",
      SUPER_BRAIN_URL:brain.base,SUPER_BRAIN_CLIENT_ID:"tests",SUPER_BRAIN_CLIENT_KEY:brain.clientKey,
      SUPER_BRAIN_ACCOUNTS:JSON.stringify({ingest:{user:"marwa.admin",
        password:brain.seeds.find(row => row.username === "marwa.admin").password}}),
    });
    const {startServer} = await import("../bakerypulse/src/server.mjs");
    bakery = await startServer({port:0,host:"127.0.0.1",quiet:true});
    const base = "http://127.0.0.1:"+bakery.port;
    const send = (path,cookie,body) => fetch(base+path,{method:body?"POST":"GET",headers:{
      "content-type":"application/json",...(cookie?{cookie}:{}),
    },body:body&&JSON.stringify(body)});
    async function bakeryLogin(username) {
      const response = await send("/api/auth/login",null,{username,password:"BakeryPulse!1"});
      assert.equal(response.status,200);
      return response.headers.getSetCookie()[0].split(";")[0];
    }
    const signer = await bakeryLogin("production.lead");
    const receiver = await bakeryLogin("gm");
    const operator = await bakeryLogin("operator.bisc");
    const bootstrap = await (await send("/api/bootstrap",receiver)).json();
    const line = bootstrap.lines[0].id;
    const shift = bootstrap.shifts[0].id;
    const run = (cookie,body) => send("/api/factory-shifts",cookie,{...body,line});
    assert.equal((await run(operator,{action:"review"})).status,403);
    const initial = await (await run(signer,{action:"review"})).json();
    const alertId = initial.exceptions.find(row => row.kind === "missing").id;
    const sign = {action:"sign",date:bootstrap.today,shift,note:"بيانات الإنتاج متأخرة"};
    const response = await run(signer,sign);
    assert.equal(response.status,200);
    const {handoverId} = await response.json();
    assert.equal((await run(signer,sign)).status,409);
    assert.equal((await run(signer,{action:"acknowledge",handoverId})).status,409);
    const cookie = await login(brain,"marwa.admin");
    const upload = quantity => fetch(brain.base+"/api/v1/factory-data",{
      method:"POST",headers:{...brain.clientHeaders,cookie,"content-type":"application/json"},
      body:JSON.stringify({source:profile.source,period:profile.period,
        content:JSON.stringify({source:profile.source,period:profile.period,rows:[{order:"A",quantity}]})}),
    });
    assert.equal((await upload(1)).status,200);
    const mismatch = await (await run(receiver,{action:"review"})).json();
    assert.equal(mismatch.exceptions.find(row => row.id === alertId).kind,"mismatch");
    assert.equal(mismatch.exceptions.find(row => row.id === alertId).differences,1);
    assert.equal((await upload(0)).status,200);
    assert.equal((await run(receiver,{action:"acknowledge",handoverId})).status,200);
    const after = await (await run(receiver,{action:"review"})).json();
    assert.ok(!after.exceptions.some(row => row.id === alertId));
    assert.ok(after.handovers[0].snapshot.some(row => row.id === alertId));
    assert.notEqual(after.handovers[0].signer,after.handovers[0].recipient);
    assert.ok(Array.isArray(after.handovers[0].summary.outputs));
    assert.ok(after.handovers[0].summary.downtimeMinutes >= 0);
    assert.equal((await run(receiver,{action:"acknowledge",handoverId})).status,409);
  } finally {
    await bakery?.close();
    await brain?.close();
    await rm(dir,{recursive:true,force:true});
  }
});
