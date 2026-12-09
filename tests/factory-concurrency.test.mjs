import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdir,mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

test("concurrent factory uploads are recorded once and a truncated body never lands", async () => {
  const dir = await mkdtemp(join(tmpdir(),"factory-concurrency-"));
  const cycle = join(dir,"cycle.sqlite");
  const inbox = join(dir,"inbox");
  const period = "2025-03";
  const profile = {source:"production",period,dueAt:"2025-03-01T10:00:00+03:00",
    owner:"planning",keyField:"order",requiredFields:["quantity"],expectedKeys:["A","B"]};
  const settings = {SUPER_BRAIN_FACTORY_INBOX:inbox,
    SUPER_BRAIN_FACTORY_EXPECTATIONS:JSON.stringify([profile])};
  const encode = rows => JSON.stringify({source:"production",period,rows});
  const complete = encode([{order:"A",quantity:10},{order:"B",quantity:20}]);
  let server;
  try {
    await mkdir(inbox);
    server = await startTestServer(dir, cycle, false, settings);
    const admin = await login(server,"marwa.admin");
    const call = body => fetch(server.base + "/api/v1/factory-data",{method:body ? "POST" : "GET",
      headers:{...server.clientHeaders,Cookie:admin,"Content-Type":"application/json"},
      body:body && JSON.stringify(body)});
    const upload = content => call({source:"production",period,content});
    const state = async () => (await (await call()).json()).expectations[0];

    // The same bytes delivered concurrently create exactly one revision.
    const parallel = await Promise.all(Array.from({length:8},() =>
      upload(complete).then(response => response.json())));
    assert.equal(parallel.filter(result => result.duplicate === false).length, 1,
      "a concurrent replay must not create a second revision");
    assert.equal(parallel.filter(result => result.duplicate === true).length, 7);
    assert.equal((await state()).state, "complete");

    // Distinct contents racing each other each land on their own revision.
    const variants = [1,2,3,4].map(index => encode([{order:"A",quantity:index},{order:"B",quantity:20}]));
    const raced = await Promise.all(variants.map(content => upload(content).then(response => response.json())));
    const revisions = raced.map(result => result.expectation.revision);
    assert.equal(new Set(revisions).size, variants.length, "each accepted content has its own revision");
    const latest = await state();
    assert.equal(latest.revision, Math.max(...revisions));
    assert.equal(latest.state, "complete");

    // A truncated body is rejected whole and does not touch the stored revision.
    const truncated = await upload(complete.slice(0, complete.length - 12));
    assert.equal(truncated.status, 422);
    const rejectedState = await state();
    assert.equal(rejectedState.revision, latest.revision);
    assert.equal(rejectedState.lastRejection.reason, "NOT_JSON");
  } finally {
    await server?.close();
    await rm(dir,{force:true,recursive:true});
  }
});
