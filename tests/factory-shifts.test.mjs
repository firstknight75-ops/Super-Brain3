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
    const shipmentFields = ["batchCode","customerCode","shipmentDocument"];
    const shipments = {...profile,source:"shipments",keyField:"key",expectedKeys:["S1"],requiredFields:shipmentFields,
      reconciliation:{referenceSource:"erp_shipments",fields:shipmentFields.map(field => ({field,type:"text"}))}};
    const erpShipments = {...shipments,source:"erp_shipments",reconciliation:undefined};
    const shipmentRow = {key:"S1",batchCode:"TEST-BATCH",customerCode:"CUSTOMER",shipmentDocument:"INV-1"};
    await writeFile(join(inbox,"erp_shipments.2025-02.json"),JSON.stringify({
      source:"erp_shipments",period:profile.period,rows:[shipmentRow],
    }));
    brain = await startTestServer(dir,join(dir,"cycle.sqlite"),false,{
      SUPER_BRAIN_FACTORY_INBOX:inbox,
      SUPER_BRAIN_SHIPMENT_SOURCE:"shipments",
      SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([profile,reference,shipments,erpShipments]),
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
    assert.equal(initial.exceptions.find(row => row.id === alertId).blocks,"execution");
    assert.equal(initial.exceptions.find(row => row.id === alertId).owner,"planning");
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
    assert.equal(mismatch.exceptions.find(row => row.id === alertId).blocks,"financial_reconciliation");
    assert.equal(mismatch.exceptions.find(row => row.id === alertId).reason,null);
    assert.equal((await run(receiver,{action:"acknowledge",handoverId})).status,200);
    const next = await run(receiver,{...sign,shift:bootstrap.shifts[1].id});
    assert.equal(next.status,200);
    const secondHandover = (await next.json()).handoverId;
    assert.equal((await upload(0)).status,200);
    assert.equal((await run(signer,{action:"acknowledge",handoverId:secondHandover})).status,200);
    const after = await (await run(receiver,{action:"review"})).json();
    assert.ok(!after.exceptions.some(row => row.id === alertId));
    assert.ok(after.handovers[0].snapshot.some(row => row.id === alertId));
    assert.notEqual(after.handovers[0].signer,after.handovers[0].recipient);
    assert.ok(Array.isArray(after.handovers[0].summary.outputs));
    assert.ok(after.handovers[0].summary.downtimeMinutes >= 0);
    assert.equal((await run(receiver,{action:"acknowledge",handoverId})).status,409);
    assert.equal(after.handovers.filter(row => row.snapshot.some(entry => entry.id === alertId)).length,2);
    const lot = bakery.db.prepare(`SELECT l.lot_code FROM batch_materials m
      JOIN lots l ON l.id=m.lot_id WHERE m.kind='consume' LIMIT 1`).get().lot_code;
    const drill = await send("/api/recall-drills",receiver,{lot});
    assert.equal(drill.status,200);
    const report = await drill.json();
    assert.ok(report.batches.length > 0);
    assert.equal(report.state,"incomplete");
    assert.equal(report.affectedCustomers,null);
    assert.equal(report.missingShipmentLinks,report.batches.length);
    const shipmentsUpload = await fetch(brain.base+"/api/v1/factory-data",{
      method:"POST",headers:{...brain.clientHeaders,cookie,"content-type":"application/json"},
      body:JSON.stringify({source:"shipments",period:profile.period,
        content:JSON.stringify({source:"shipments",period:profile.period,rows:[shipmentRow]})}),
    });
    assert.equal((await shipmentsUpload.json()).expectation.reconciliation.state,"matched");
    const verified = await fetch(brain.base+"/api/v1/factory-operations",{
      method:"POST",headers:{...brain.clientHeaders,cookie,"content-type":"application/json"},
      body:JSON.stringify({action:"recall",actor:"test",lot:"LOT",startedAt:Date.now(),roots:["original"],
        batches:[{id:"original",code:"TEST-BATCH",customer:null}],links:[]}),
    });
    const verifiedReport = await verified.json();
    assert.deepEqual(verifiedReport.affectedCustomers,["CUSTOMER"]);
    assert.equal(verifiedReport.coveragePercent,100);
    const rejected = await send("/api/sync/events",receiver,{deviceId:"test-tablet",
      events:[{clientEventId:"no-offline-release",kind:"quality.release",payload:{}}]});
    assert.equal((await rejected.json()).rejected,1);
  } finally {
    await bakery?.close();
    await brain?.close();
    await rm(dir,{recursive:true,force:true});
  }
});
