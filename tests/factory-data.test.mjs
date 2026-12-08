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
  const pending = {...profile,period:"2025-02"};
  const encode = (rows, period = profile.period) => JSON.stringify({source:profile.source,period,rows});
  const incomplete = encode([{order:"A",quantity:0}]);
  const settings = {SUPER_BRAIN_FACTORY_INBOX:inbox,SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([profile,pending])};
  const file = join(inbox,"production.2025-01.json");
  let server;
  try {
    await mkdir(inbox);
    await writeFile(file,incomplete);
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
    const upload = content => request(admin,{source:profile.source,period:profile.period,content});
    assert.equal((await upload(encode([],"wrong"))).status,422);
    const complete = encode([{order:"A",quantity:0},{order:"B",quantity:5}]);
    const result = await (await upload(complete)).json();
    assert.equal(result.expectation.state,"complete");
    assert.equal(result.expectation.alertId,null);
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
