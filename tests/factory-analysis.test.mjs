import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {login,startTestServer} from "./account-fixtures.mjs";

test("quality analyses apply scoped evidence, deduplicate costs and report uncertain values",async()=>{
  const dir = await mkdtemp(join(tmpdir(),"brain-quality-"));
  let server;
  try {
    server = await startTestServer(dir,join(dir,"cycle.sqlite"),false);
    const admin = await login(server,"marwa.admin");
    const send = async (kind,facts,cookie = admin) => {
      const response = await fetch(server.base+"/api/v1/factory-analysis",{method:"POST",
        headers:{...server.clientHeaders,cookie,"content-type":"application/json"},body:JSON.stringify({kind,facts})});
      assert.equal(response.status,200);
      return response.json();
    };
    const snapshot = {id:"test",source:"test-data",ruleVersion:"test-1",unit:"piece",period:{from:"2026-01-01",to:"2026-01-05"}};
    const corrective = {snapshot,issue:{itemId:"item",lineId:"line",recipeVersionId:"v1",baseline:{value:10},
      target:{direction:"decrease",value:5,improvementPct:null,minSamples:2}},
      corrective:{approvedAt:"2026-01-01T00:00:00Z"},reoccurrence:{detected:false}};
    const batch = {id:"b1",itemId:"item",lineId:"line",recipeVersionId:"v1",measuredAt:"2026-01-02T00:00:00Z",metricValue:4};
    assert.equal((await send("corrective",{...corrective,batches:[batch,{...batch,id:"other",lineId:"other"}]})).verdict,"insufficient_data");
    assert.equal((await send("corrective",{...corrective,batches:[batch,{...batch,id:"b2"}]})).verdict,"effective");
    assert.equal((await send("corrective",{...corrective,batches:[batch,{...batch,id:"b2",metricValue:8}]})).verdict,"ineffective");
    const row = {id:"one",kind:"waste",amount:4.25,estimated:false,financeApproved:true,
      movementRef:"MOVE",documentRef:null,correctionOf:null};
    const cost = await send("quality-cost",{snapshot,issue:{currency:"IQD"},otherClaims:[],
      items:[row,{...row,id:"duplicate"},{...row,id:"estimate",movementRef:"ESTIMATE",estimated:true},
        {...row,id:"unknown",movementRef:"UNKNOWN",amount:null}]});
    assert.deepEqual(cost.totals,{realized:4.25,estimated:4.25,unpriced:1});
    assert.deepEqual(cost.excluded,["duplicate"]);
    const machine = {cost:0,annualMaintenance:100,partsPerYear:0,expectedFailuresPerYear:2,
      downtimeHoursPerFailure:1,energyKwhPerHour:0,residualValue:0};
    const comparison = await send("equipment-strategy",{snapshot,horizonYears:3,operatingHoursPerYear:1000,
      productionLossPerHour:10,energyRatePerKwh:1,options:{continue:machine,
        overhaul:{...machine,cost:100,annualMaintenance:10},replace:{...machine,cost:10,estimatedCost:10}},
      quotes:[{option:"overhaul",cost:100,reliable:true,validUntil:"2026-01-06"},
        {option:"replace",cost:10,reliable:true,validUntil:"2026-01-04"}],uncertainty:{paybackRangePct:20}});
    assert.equal(comparison.recommended.key,"overhaul");
    assert.equal(comparison.options.find(row => row.key === "replace").feasible,false);
  } finally { await server?.close(); await rm(dir,{recursive:true,force:true}); }
});
