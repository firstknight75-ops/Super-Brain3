import assert from "node:assert/strict";
import {test} from "node:test";
import {startTestServer} from "./helpers.mjs";

test("scan resolves batches, lots and cartons within line scope; cartons carry unique IDs and shipment links", async () => {
  const ctx = await startTestServer("scan-carton");
  try {
    const gm = await ctx.login("gm");
    const quality = await ctx.login("quality.lead");
    const operator = await ctx.login("operator.bisc");
    const batch = ctx.db.prepare(`SELECT b.* FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
      WHERE b.status='running' AND wo.item_id=(SELECT id FROM items WHERE code='BISC-CHOC') LIMIT 1`).get();
    assert.ok(batch);

    const packed = await ctx.api(`/api/batches/${batch.id}/cartons`, {method: "POST", cookie: operator.cookie,
      body: {qty: 120, clientEventId: "carton-scan-1"}});
    assert.equal(packed.status, 200, JSON.stringify(packed.data));
    assert.match(packed.data.carton.code, /^CTN-B-BISC-\d{8}-\d{3}-0001$/);
    assert.equal(packed.data.carton.qty, 120);
    assert.equal(packed.data.duplicate, false);
    const replay = await ctx.api(`/api/batches/${batch.id}/cartons`, {method: "POST", cookie: operator.cookie,
      body: {qty: 999, clientEventId: "carton-scan-1"}});
    assert.equal(replay.data.duplicate, true);
    assert.equal(replay.data.carton.code, packed.data.carton.code);
    assert.equal(replay.data.carton.qty, 120, "إعادة الإرسال لا تغيّر الكمية");

    const good = Number(ctx.db.prepare(`SELECT COALESCE(SUM(qty),0) AS qty FROM batch_outputs
      WHERE batch_id=? AND kind='good'`).get(batch.id).qty);
    assert.ok(good > 120);
    const exceeded = await ctx.api(`/api/batches/${batch.id}/cartons`, {method: "POST", cookie: operator.cookie,
      body: {qty: good - 120 + 1, clientEventId: "carton-over"}});
    assert.equal(exceeded.status, 409, "مجموع الكرتونات لا يتجاوز الإنتاج المطابق");
    assert.match(exceeded.data.error, /يتجاوز الإنتاج المطابق/);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM cartons WHERE batch_id=?").get(batch.id).n, 1,
      "الكرتونة الزائدة لم تُنشأ");
    const filled = await ctx.api(`/api/batches/${batch.id}/cartons`, {method: "POST", cookie: operator.cookie,
      body: {qty: good - 120, clientEventId: "carton-fill"}});
    assert.equal(filled.status, 200, JSON.stringify(filled.data));
    const overflow = await ctx.api(`/api/batches/${batch.id}/cartons`, {method: "POST", cookie: operator.cookie,
      body: {qty: 1, clientEventId: "carton-overflow"}});
    assert.equal(overflow.status, 409, "لا كرتونة بعد استهلاك كامل الإنتاج المطابق");
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM cartons WHERE batch_id=?").get(batch.id).n, 2);

    const scanCarton = await ctx.api(`/api/scan?code=${packed.data.carton.code}`, {cookie: operator.cookie});
    assert.equal(scanCarton.status, 200);
    assert.equal(scanCarton.data.type, "carton");
    assert.equal(scanCarton.data.batch.code, batch.code);
    const scanBatch = await ctx.api(`/api/scan?code=${batch.code}`, {cookie: operator.cookie});
    assert.equal(scanBatch.data.type, "batch");
    const scanLot = await ctx.api("/api/scan?code=LOT-FL-2611", {cookie: operator.cookie});
    assert.equal(scanLot.data.type, "lot");
    assert.ok(scanLot.data.batches.every(row => row.code.startsWith("B-BISC-")));
    const missing = await ctx.api("/api/scan?code=NO-SUCH-CODE", {cookie: operator.cookie});
    assert.equal(missing.status, 404);
    const waf = ctx.db.prepare("SELECT code FROM batches WHERE code LIKE 'B-WAF-%' LIMIT 1").get();
    const forbidden = await ctx.api(`/api/scan?code=${waf.code}`, {cookie: operator.cookie});
    assert.equal(forbidden.status, 403, "المشغّل لا يمسح دفعة خط آخر");

    const linked = await ctx.api(`/api/cartons/${packed.data.carton.code}/shipment`, {method: "POST",
      cookie: operator.cookie, body: {document: "INV-SCAN-1"}});
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.equal(linked.data.shipment_document, "INV-SCAN-1");
    const relink = await ctx.api(`/api/cartons/${packed.data.carton.code}/shipment`, {method: "POST",
      cookie: operator.cookie, body: {document: "INV-SCAN-2"}});
    assert.equal(relink.status, 409);

    const trace = await ctx.api(`/api/cartons/${packed.data.carton.code}`, {cookie: quality.cookie});
    assert.equal(trace.status, 200, JSON.stringify(trace.data));
    assert.equal(trace.data.shipped, true);
    assert.equal(trace.data.batch.code, batch.code);
    assert.ok(trace.data.materials.length > 0, "مواد الدفعة مرتبطة بالكرتونة");
    assert.ok(trace.data.checks.length > 0, "فحوص الجودة مرتبطة بالكرتونة");
    assert.ok(trace.data.ccp.length > 0, "فحوص CCP مرتبطة بالكرتونة");

    const rejected = await ctx.api("/api/sync/events", {method: "POST", cookie: operator.cookie, body: {
      deviceId: "tablet-scan-1",
      events: [
        {clientEventId: "scan-bad-kind", kind: "unknown.event", payload: {}},
        {clientEventId: "scan-offline-release", kind: "quality.release", payload: {}},
      ],
    }});
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.rejected, 2);
    const status = await ctx.api("/api/sync/status", {cookie: gm.cookie});
    assert.ok(status.data.rejected.some(row => row.client_event_id === "scan-bad-kind" && row.error));
    assert.ok(status.data.rejected.some(row => row.client_event_id === "scan-offline-release"));

    const audit = (await ctx.api("/api/audit", {cookie: gm.cookie})).data;
    assert.ok(audit.some(row => row.action === "carton.pack" && row.detail?.code === packed.data.carton.code));
    assert.ok(audit.some(row => row.action === "carton.shipment" && row.detail?.document === "INV-SCAN-1"));
  } finally {
    await ctx.close();
  }
});
