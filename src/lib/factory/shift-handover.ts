import {randomUUID} from "node:crypto";
import {z} from "zod";
import {db} from "../cycle/repository";
import {configureFactorySources,statusFor} from "./source-files";

const id = z.string().min(1).max(120);
const fact = z.object({id, batch:id, owner:id, dueAt:z.string().nullable()});
const facts = z.object({ccp:z.array(fact).max(1000).default([]),holds:z.array(fact).max(1000), failures:z.array(fact).max(1000), orders:z.array(fact).max(1000)});
export const shiftRequest = z.discriminatedUnion("action",[
  z.object({action:z.literal("review"),line:id,facts}),
  z.object({action:z.literal("sign"),line:id, actor:id, shift:id, note:z.string().trim().max(2000),facts,
    summary:z.object({outputs:z.array(z.object({kind:id,unit:id,quantity:z.number()})),downtimeMinutes:z.number().nonnegative()})}),
  z.object({action:z.literal("acknowledge"),line:id, actor:id, handoverId:id}),
]);
const profiles = configureFactorySources();
type ShiftRequest = z.infer<typeof shiftRequest>;
type Facts = Extract<ShiftRequest,{action:"review"}>["facts"];

function store() {
  const database = db();
  database.exec(`CREATE TABLE IF NOT EXISTS factory_shift_handovers (
    id TEXT PRIMARY KEY, line TEXT NOT NULL, shift TEXT NOT NULL,
    signer TEXT NOT NULL, signed_at TEXT NOT NULL, snapshot TEXT NOT NULL,
    note TEXT NOT NULL, recipient TEXT, acknowledged_at TEXT,
    UNIQUE(line,shift)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS factory_one_pending_handover
    ON factory_shift_handovers(line) WHERE recipient IS NULL`);
  return database;
}

export function shiftBoard(facts: Facts) {
  const now = new Date();
  const today = new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Baghdad"}).format(now);
  const alerts = profiles.map(profile => statusFor(profile,profiles,now.getTime())).flatMap(source => source.alertId ? [{
    id:source.alertId, kind:source.alertKind, subject:`${source.source} · ${source.period}`,
    owner:source.owner,dueAt:source.dueAt, missing:source.missingKeys.length, invalid:source.invalidRows.length, differences:source.reconciliation?.differenceCount,
    // What the alert blocks, and why the last delivery was refused (if it was).
    blocks:source.state === "missing" || source.state === "incomplete" || source.alertKind === "input_incomplete"
      ? "execution" : "financial_reconciliation",
    reason:source.lastRejection?.reason ?? null,
  }] : []);
  return [
    ...facts.ccp.map(row => ({id:`ccp:${row.id}`,kind:row.id.startsWith("missing:")?"ccp_missing":"ccp",subject:row.batch,owner:row.owner,dueAt:row.dueAt})),
    ...facts.holds.map(row => ({id:`hold:${row.id}`,kind:"hold",subject:row.batch,owner:row.owner,dueAt:row.dueAt})),
    ...facts.failures.map(row => ({id:`quality:${row.id}`,kind:"quality",subject:row.batch,owner:row.owner,dueAt:row.dueAt})),
    ...alerts,
    ...facts.orders.filter(row => row.dueAt && row.dueAt < today)
      .map(row => ({id:`order:${row.id}`,kind:"late",subject:row.batch,owner:row.owner,dueAt:row.dueAt})),
  ];
}

export function handleShift(request: ShiftRequest) {
  const database = store();
  if (request.action === "review") {
    const handovers = database.prepare(`SELECT * FROM factory_shift_handovers
      WHERE line=? ORDER BY signed_at DESC LIMIT 20`).all(request.line)
      .map(row => {
        const snapshot = JSON.parse(String(row.snapshot));
        return {...row,snapshot:snapshot.exceptions,summary:snapshot.summary};
      });
    return {exceptions:shiftBoard(request.facts),handovers};
  }
  if (request.action === "sign") {
    const handoverId = randomUUID();
    const inserted = database.prepare(`INSERT OR IGNORE INTO factory_shift_handovers
      (id,line,shift,signer,signed_at,snapshot,note) VALUES (?,?,?,?,?,?,?)`)
      .run(handoverId,request.line,request.shift,request.actor,new Date().toISOString(),
        JSON.stringify({exceptions:shiftBoard(request.facts),summary:request.summary}),request.note);
    return inserted.changes ? {handoverId} : {error:"توجد عملية تسليم للوردية أو عملية أقدم بانتظار الإقرار."};
  }
  const acknowledged = database.prepare(`UPDATE factory_shift_handovers SET recipient=?,acknowledged_at=?
    WHERE id=? AND line=? AND signer<>? AND recipient IS NULL`)
    .run(request.actor,new Date().toISOString(),request.handoverId,request.line,request.actor);
  return acknowledged.changes ? {handoverId:request.handoverId} : {error:"يتطلب الإقرار مستلمًا مختلفًا وعملية تسليم معلّقة على الخط."};
}
