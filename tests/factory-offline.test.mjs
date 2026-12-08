import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";

test("offline events survive reload, remain bound to the operator, and preserve rejected events",async()=>{
  const items = new Map();
  globalThis.localStorage = {getItem:key => items.get(key) ?? null,setItem:(key,value) => items.set(key,value)};
  globalThis.window = new EventTarget();
  const source = await readFile(new URL("../bakerypulse/public/store.js",import.meta.url),"utf8");
  const load = instance => import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${instance}`);
  globalThis.fetch = async () => { throw new Error("offline"); };
  const first = await load(1);
  first.store.user = {id:"operator-1"};
  assert.equal((await first.submitEvent("output.record",{qty:1})).queued,true);
  const [event] = first.offlineEvents();
  const restored = await load(2);
  restored.store.user = {id:"operator-2"};
  assert.equal(restored.offlineCount(),0);
  assert.equal((await restored.flushOfflineQueue()).accepted,0);
  restored.store.user = {id:"operator-1"};
  globalThis.fetch = async (_url,request)=>{
    const body = JSON.parse(request.body);
    assert.equal(body.events[0].clientEventId,event.clientEventId);
    return Response.json({accepted:0,duplicates:0,rejected:1,
      errors:[{clientEventId:event.clientEventId,message:"الدفعة محجوزة"}]});
  };
  assert.equal((await restored.flushOfflineQueue()).rejected,1);
  assert.equal(restored.offlineEvents()[0].rejection,"الدفعة محجوزة");
  assert.equal((await restored.flushOfflineQueue()).rejected,0);
});
