import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdir,mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

test("a restart mid-processing keeps the stored factory revision and why the last file was rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(),"factory-restart-"));
  const cycle = join(dir,"cycle.sqlite");
  const period = "2025-04";
  const profile = {source:"production",period,dueAt:"2025-04-01T10:00:00+03:00",
    owner:"planning",keyField:"order",requiredFields:["quantity"],expectedKeys:["A","B"]};
  const encode = rows => JSON.stringify({source:"production",period,rows});
  const complete = encode([{order:"A",quantity:7},{order:"B",quantity:9}]);
  let server;
  try {
    await mkdir(join(dir,"inbox"));
    server = await startTestServer(dir, cycle, false, {
      SUPER_BRAIN_FACTORY_INBOX: join(dir,"inbox"),
      SUPER_BRAIN_FACTORY_EXPECTATIONS: JSON.stringify([profile])});
    let admin = await login(server,"marwa.admin");
    const upload = (base, content, cookie) => fetch(base + "/api/v1/factory-data",{method:"POST",
      headers:{...server.clientHeaders,Cookie:cookie,"Content-Type":"application/json"},
      body:JSON.stringify({source:"production",period,content})});
    const states = base => fetch(base + "/api/v1/factory-data",
      {headers:{...server.clientHeaders,Cookie:admin}}).then(response => response.json());

    const accepted = await (await upload(server.base, complete, admin)).json();
    assert.equal(accepted.duplicate, false);
    const revision = accepted.expectation.revision;
    assert.equal(accepted.expectation.state, "complete");
    const broken = await upload(server.base, complete.slice(0, 20), admin);
    assert.equal(broken.status, 422);

    // Restart with the same cycle database, as a process killed mid-processing would.
    await server.close();
    server = await startTestServer(dir, cycle, false, {
      SUPER_BRAIN_FACTORY_INBOX: join(dir,"inbox"),
      SUPER_BRAIN_FACTORY_EXPECTATIONS: JSON.stringify([profile])});
    admin = await login(server,"marwa.admin");
    const after = (await states(server.base)).expectations[0];
    assert.equal(after.revision, revision);
    assert.equal(after.state, "complete");
    assert.deepEqual(after.invalidRows, []);
    assert.deepEqual(after.missingKeys, []);
    assert.equal(after.lastRejection.reason, "NOT_JSON");
  } finally {
    await server?.close();
    await rm(dir,{force:true,recursive:true});
  }
});
