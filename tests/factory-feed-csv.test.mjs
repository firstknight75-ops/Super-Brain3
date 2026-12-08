import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

const sha = text => createHash("sha256").update(Buffer.from(text,"utf8")).digest("hex");
const csv = (value, unit = "kg") => `order,quantity,unit\nA,0,${unit}\nB,${value},${unit}\n`;
const manifest = (content, overrides = {}) => JSON.stringify({rows:2,sha256:sha(content),...overrides});

test("CSV exports require a matching manifest, reject stale corrections and keep a rejection log", async () => {
  const dir = await mkdtemp(join(tmpdir(),"factory-feed-csv-"));
  const inbox = join(dir,"inbox");
  const cycle = join(dir,"cycle.sqlite");
  const period = "2025-01";
  const production = {source:"production",period,dueAt:"2025-01-01T10:00:00+03:00",owner:"planning",
    keyField:"order",requiredFields:["quantity"],expectedKeys:["A","B"],format:"csv",
    csv:{numericFields:["quantity"]},unitField:"unit",unit:"kg",
    reconciliation:{referenceSource:"erp_actual",fields:[
      {field:"quantity",referenceField:"erp_quantity",type:"number",tolerance:0.1},
    ]}};
  const reference = {source:"erp_actual",period,dueAt:"2025-01-01T10:00:00+03:00",owner:"finance",
    keyField:"document",requiredFields:["erp_quantity"],expectedKeys:["A","B"],format:"json"};
  const settings = {SUPER_BRAIN_FACTORY_INBOX:inbox,
    SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([production,reference])};
  const file = join(inbox,`production.${period}.csv`);
  const referenceFile = join(inbox,`erp_actual.${period}.json`);
  let server;
  try {
    await mkdir(inbox);
    await writeFile(file,csv(5));
    await writeFile(file+".manifest.json",manifest(csv(5),{asOf:"2025-01-01T00:00:00+03:00"}));
    await writeFile(referenceFile,JSON.stringify({source:"erp_actual",period,rows:[
      {document:"A",erp_quantity:0},{document:"B",erp_quantity:5.2},
    ]}));
    server = await startTestServer(dir,cycle,false,settings);
    let admin = await login(server,"marwa.admin");
    const endpoint = () => server.base+"/api/v1/factory-data";
    const request = (cookie,body) => fetch(endpoint(),{method:body?"POST":"GET",
      headers:{...server.clientHeaders,Cookie:cookie,"Content-Type":"application/json"},body:body&&JSON.stringify(body)});
    const states = async () => (await (await request(admin)).json()).expectations;
    const upload = async (content, meta, expect = 200) => {
      const response = await request(admin,{source:production.source,period,content,manifest:meta});
      assert.equal(response.status,expect,await response.clone().text());
      return response.json();
    };
    const baseline = (await states())[0];
    assert.equal(baseline.format,"csv");
    assert.equal(baseline.state,"complete");
    assert.equal(baseline.channel,"folder");
    assert.equal(baseline.asOf,"2025-01-01T00:00:00+03:00");
    assert.equal(baseline.reconciliation.state,"mismatch");
    assert.deepEqual(baseline.reconciliation.differences,
      [{key:"B",field:"quantity",reason:"value_mismatch",actual:5,expected:5.2}]);

    const missingManifest = await upload(csv(5),undefined,422);
    assert.equal(missingManifest.code,"MANIFEST_REQUIRED");
    const wrongDigest = await upload(csv(5),manifest(csv(6)),422);
    assert.equal(wrongDigest.code,"MANIFEST_MISMATCH");
    const wrongCount = await upload(csv(5),JSON.stringify({rows:3,sha256:sha(csv(5))}),422);
    assert.equal(wrongCount.code,"MANIFEST_MISMATCH");
    const badNumber = await upload("order,quantity,unit\nA,0,kg\nB,abc,kg\n",manifest("order,quantity,unit\nA,0,kg\nB,abc,kg\n"),422);
    assert.equal(badNumber.code,"CSV_BAD_NUMBER");
    const missingColumn = await upload("order,quantity\nA,0\nB,5\n",manifest("order,quantity\nA,0\nB,5\n"),422);
    assert.equal(missingColumn.code,"CSV_MISSING_COLUMN");
    const wrongUnit = await upload(csv(5.1,"lb"),manifest(csv(5.1,"lb")),200);
    assert.equal(wrongUnit.expectation.state,"incomplete");
    assert.deepEqual(wrongUnit.expectation.invalidRows,[1,2]);

    const matched = await upload(csv(5.1),manifest(csv(5.1),{asOf:"2025-01-02T00:00:00+03:00"}));
    assert.equal(matched.expectation.state,"complete");
    assert.equal(matched.expectation.reconciliation.state,"matched");
    assert.equal(matched.expectation.alertId,null);
    assert.equal(matched.expectation.asOf,"2025-01-02T00:00:00+03:00");
    const correctedRevision = matched.expectation.revision;

    const stale = await upload(csv(5),manifest(csv(5),{asOf:"2024-12-31T00:00:00+03:00"}),422);
    assert.equal(stale.code,"STALE_AFTER_CORRECTION");
    let status = (await states())[0];
    assert.equal(status.revision,correctedRevision);
    assert.equal(status.state,"complete");
    assert.equal(status.reconciliation.state,"matched");
    assert.equal(status.lastRejection.reason,"STALE_AFTER_CORRECTION");
    assert.equal(status.lastRejection.detail.storedAsOf,"2025-01-02T00:00:00+03:00");

    const replay = await upload(csv(5.1),manifest(csv(5.1),{asOf:"2025-01-02T00:00:00+03:00"}));
    assert.equal(replay.duplicate,true);
    assert.equal(replay.expectation.revision,correctedRevision);

    const referenceUpload = await request(admin,{source:reference.source,period,content:"{}"});
    assert.equal(referenceUpload.status,422);
    assert.equal((await referenceUpload.json()).code,"REFERENCE_FOLDER_ONLY");

    await server.close();
    server = await startTestServer(dir,cycle,false,settings);
    admin = await login(server,"marwa.admin");
    status = (await states())[0];
    assert.equal(status.revision,correctedRevision);
    assert.equal(status.lastRejection.reason,"STALE_AFTER_CORRECTION");
  } finally {
    await server?.close();
    await rm(dir,{force:true,recursive:true});
  }
});
