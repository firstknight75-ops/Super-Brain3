import {randomUUID} from "node:crypto";
import {insert, one, many} from "../db.mjs";
import {nowIso} from "../lib/time.mjs";
import {bad, text} from "../lib/errors.mjs";
import {can} from "../lib/auth.mjs";
import {recordMaterial, recordOutput, recordDowntime} from "./execution.mjs";
import {recordCheck} from "./quality.mjs";

const KINDS = {
  "output.record": {permission: "output.record", run: recordOutput},
  "material.consume": {permission: "material.consume", run: recordMaterial},
  "material.issue": {permission: "material.issue", run: recordMaterial},
  "downtime.record": {permission: "downtime.record", run: recordDowntime},
  "quality.check": {permission: "quality.check", run: recordCheck},
};

export function ingestEvents(db, {deviceId, events, user, requestId}) {
  const device = text(deviceId, "معرّف الجهاز", {max: 80});
  if (!Array.isArray(events) || !events.length || events.length > 100) throw bad("أرسل بين 1 و100 حدث.");
  const result = {accepted: 0, duplicates: 0, rejected: 0, errors: []};
  for (const event of events) {
    const clientEventId = typeof event?.clientEventId === "string" ? event.clientEventId.trim() : "";
    if (!clientEventId || clientEventId.length > 120) {
      result.rejected += 1;
      result.errors.push({clientEventId: clientEventId || null, message: "معرّف الحدث مطلوب لمنع التكرار."});
      continue;
    }
    const seen = one(db, "SELECT status,error FROM device_events WHERE client_event_id=?", clientEventId);
    if (seen) {
      if (seen.status === "rejected") {
        result.rejected++;
        result.errors.push({clientEventId,message:seen.error});
      } else result.duplicates++;
      continue;
    }
    const kind = Object.hasOwn(KINDS,event.kind) ? KINDS[event.kind] : null;
    if (!kind) {
      insert(db, "device_events", {id: randomUUID(), client_event_id: clientEventId, device_id: device,
        kind: String(event.kind ?? ""), payload: JSON.stringify(event.payload ?? {}),
        occurred_at: safeTime(event.occurredAt), received_at: nowIso(), status: "rejected",
        error: "نوع حدث غير معروف."});
      result.rejected += 1;
      result.errors.push({clientEventId, message: "نوع حدث غير معروف."});
      continue;
    }
    if (!can(user, kind.permission)) {
      insert(db, "device_events", {id: randomUUID(), client_event_id: clientEventId, device_id: device,
        kind: event.kind, payload: JSON.stringify(event.payload ?? {}),
        occurred_at: safeTime(event.occurredAt), received_at: nowIso(), status: "rejected",
        error: "الصلاحية لا تسمح بهذا الحدث."});
      result.rejected += 1;
      result.errors.push({clientEventId, message: "الصلاحية لا تسمح بهذا الحدث."});
      continue;
    }
    if (event.actor != null && event.actor !== user.id) {
      result.rejected++;
      result.errors.push({clientEventId,message:"الحدث محفوظ لحساب مختلف."});
      continue;
    }
    db.exec("SAVEPOINT offline_event");
    try {
      const payload = {...event.payload, occurredAt: event.occurredAt, clientEventId};
      if (event.kind === "quality.check") payload.checkedAt = event.occurredAt;
      if (event.kind.startsWith("material.")) payload.kind = event.kind.split(".")[1];
      kind.run(db, {...payload, user, requestId});
      insert(db, "device_events", {id: randomUUID(), client_event_id: clientEventId, device_id: device,
        kind: event.kind, payload: JSON.stringify(event.payload ?? {}),
        occurred_at: safeTime(event.occurredAt), received_at: nowIso(), status: "accepted", error: null});
      db.exec("RELEASE offline_event");
      result.accepted += 1;
    } catch (error) {
      db.exec("ROLLBACK TO offline_event; RELEASE offline_event");
      insert(db, "device_events", {id: randomUUID(), client_event_id: clientEventId, device_id: device,
        kind: event.kind, payload: JSON.stringify(event.payload ?? {}),
        occurred_at: safeTime(event.occurredAt), received_at: nowIso(), status: "rejected",
        error: error.message ?? String(error)});
      result.rejected += 1;
      result.errors.push({clientEventId, message: error.message ?? String(error)});
    }
  }
  return result;
}

function safeTime(value) {
  const date = new Date(value ?? Date.now());
  return Number.isFinite(date.getTime()) ? date.toISOString() : nowIso();
}

export function deviceStatus(db, user) {
  const rows = many(db, "SELECT status, COUNT(*) AS n FROM device_events GROUP BY status");
  return {
    counts: Object.fromEntries(rows.map(row => [row.status, row.n])),
    recent: many(db, "SELECT * FROM device_events ORDER BY received_at DESC LIMIT 30")
      .map(row => ({...row, payload: JSON.parse(row.payload)})),
    rejected: many(db, "SELECT * FROM device_events WHERE status='rejected' ORDER BY received_at DESC LIMIT 100")
      .map(row => ({...row, payload: JSON.parse(row.payload)})),
    pendingSuperBrain: many(db, "SELECT * FROM sb_outbox WHERE status<>'sent' ORDER BY created_at DESC LIMIT 20")
      .map(row => ({...row, payload: JSON.parse(row.payload)})),
  };
}
