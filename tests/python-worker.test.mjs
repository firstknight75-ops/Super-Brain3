import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {test} from "node:test";
import {login,startTestServer} from "./account-fixtures.mjs";
import {createClient} from "../examples/client.mjs";

test("the HTTP service calls the original Python worker for expiry",async()=>{
  const dir=await mkdtemp(tmpdir()+"/super-brain-python-");
  let app;
  try{
    app=await startTestServer(dir);
    const client=createClient(app.base,{clientId:"tests",clientKey:app.clientKey,session:await login(app,"ceasar")});
    const {result:reply}=await client("decision-core",{method:"POST",data:{
      operation:"expiry",input_mode:"manual",reference:"WAREHOUSE-REFERENCE",input:{
        as_of:"2026-11-01",horizon_end:"2026-11-05",min_shelf_days:2,available:50,
        lots:[{code:"old",units:20,expiry:"2026-11-06"},{code:"good",units:30,expiry:"2026-11-12"}],
        inbound:[{reference:"PO-1",units:16,expected_on:"2026-11-05",expiry_on:"2026-11-07"}],
      },
    }});
    assert.equal(reply.engine,"sezar_core/0.1.0");
    assert.equal(reply.result.available,30);
    assert.equal(reply.result.eligible_inbound,16);
  }finally{await app?.close();await rm(dir,{recursive:true,force:true});}
});
