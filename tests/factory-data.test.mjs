import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

test("factory folder and uploads share completeness checks, corrections and replay protection", async () => {
  const dir = await mkdtemp(join(tmpdir(),"factory-data-"));
  const inbox = join(dir,"inbox");
  const cycle = join(dir,"cycle.sqlite");
  const dueAt = "2025-01-01T10:00:00+03:00";
  const profile = {source:"production",period:"2025-01",dueAt,owner:"planning",
    keyField:"order",requiredFields:["quantity"],expectedKeys:["A","B"]};
  const reference = {...profile,source:"erp_actual",keyField:"document",requiredFields:["erp_quantity"]};
  const pending = {...profile,period:"2025-02"};
  profile.reconciliation = {referenceSource:reference.source,
    fields:[{field:"quantity",referenceField:"erp_quantity",type:"number",tolerance:0.1}]};
  const encode = (rows, period = profile.period) => JSON.stringify({source:profile.source,period,rows});
  const incomplete = encode([{order:"A",quantity:0}]);
  const settings = {SUPER_BRAIN_FACTORY_INBOX:inbox,SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([profile,pending,reference])};
  const file = join(inbox,"production.2025-01.json");
  let server;
  try {
    await mkdir(inbox);
    await writeFile(file,incomplete);
    const referenceContent = JSON.stringify({source:reference.source,period:profile.period,rows:[
      {document:"A",erp_quantity:0},{document:"B",erp_quantity:5.2},
    ]});
    await writeFile(join(inbox,"erp_actual.2025-01.json"),referenceContent);
    server = await startTestServer(dir,cycle,false,settings);
    let admin = await login(server,"marwa.admin");
    const sales = await login(server,"omar.sales");
    const endpoint = () => server.base+"/api/v1/factory-data";
    const request = (cookie,body) => fetch(endpoint(),{method:body?"POST":"GET",
      headers:{...server.clientHeaders,Cookie:cookie,"Content-Type":"application/json"},body:body&&JSON.stringify(body)});
    const states = async () => (await (await request(admin)).json()).expectations;
    assert.equal((await request(sales)).status,403);
    const [partial,missing] = await states();
    assert.equal(partial.channel,"folder");
    assert.equal(partial.state,"incomplete");
    assert.deepEqual(partial.missingKeys,["B"]);
    assert.deepEqual(partial.invalidRows,[]);
    assert.equal(missing.state,"missing");
    assert.ok(missing.alertId);
    assert.equal(partial.reconciliation.state,"input_incomplete");
    assert.equal((await request(admin,{source:reference.source,period:profile.period,content:referenceContent})).status,422);
    const upload = content => request(admin,{source:profile.source,period:profile.period,content});
    assert.equal((await upload(encode([],"wrong"))).status,422);
    const off = await (await upload(encode([{order:"A",quantity:0},{order:"B",quantity:5}]))).json();
    assert.equal(off.expectation.state,"complete");
    assert.equal(off.expectation.alertKind,"mismatch");
    assert.equal(off.expectation.alertId,partial.alertId);
    assert.deepEqual(off.expectation.reconciliation.differences,[
      {key:"B",field:"quantity",reason:"value_mismatch",actual:5,expected:5.2},
    ]);
    const invalid = await (await upload(encode([{order:"A",quantity:0},{order:"B",quantity:"5.2"}]))).json();
    assert.equal(invalid.expectation.reconciliation.differences[0].reason,"invalid_value");
    const complete = encode([{order:"A",quantity:0},{order:"B",quantity:5.1}]);
    const result = await (await upload(complete)).json();
    assert.equal(result.expectation.state,"complete");
    assert.equal(result.expectation.alertId,null);
    assert.equal(result.expectation.reconciliation.state,"matched");
    assert.equal(typeof result.expectation.reconciliation.referenceRevision,"number");
    assert.equal((await (await upload(incomplete)).json()).duplicate,true);
    assert.equal(await readFile(file,"utf8"),incomplete);
    await server.close();
    server = await startTestServer(dir,cycle,false,settings);
    admin = await login(server,"marwa.admin");
    assert.equal((await states())[0].revision,result.expectation.revision);
  } finally {
    await server?.close();
    await rm(dir,{force:true,recursive:true});
  }
});
