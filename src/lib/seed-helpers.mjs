import {randomUUID} from "node:crypto";
import {insert, one, json} from "../db.mjs";
import {nowIso} from "./time.mjs";
import {observationRow} from "../services/brain.mjs";

/** Queue the sample deviation using the same observation contract as live detection. */
export function enqueueDeviationSample(db, deviation, options = {}) {
  const eventKey = `sb-observation:${deviation.id}`;
  if (one(db, "SELECT id FROM sb_outbox WHERE event_key=?", eventKey)) return {queued: false};
  const payload = observationRow(db, {...deviation, ...options});
  insert(db, "sb_outbox", {
    id: randomUUID(), event_key: eventKey, kind: "observation", deviation_id: deviation.id,
    payload: json(payload), status: "pending", attempts: 0, created_at: nowIso(),
  });
  return {queued: true, payload};
}
