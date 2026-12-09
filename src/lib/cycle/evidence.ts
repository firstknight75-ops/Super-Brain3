import type {DatabaseSync} from "node:sqlite";
import {CycleError} from "./actions";
import {daysFrom} from "./domain";

export function recordEvidence(
  db: DatabaseSync,
  input: Record<string, unknown>,
  kind: "proof" | "measure",
  actor: string,
  today: string,
  origin: "api" | "import",
) {
  const {caseId, role, actual, periodStart, periodEnd} = input;
  const reference = typeof input.reference === "string" ? input.reference.trim() : "";
  if (!reference || reference.length > 250 || typeof caseId !== "string" ||
      !db.prepare("SELECT id FROM cases WHERE id=?").get(caseId)) {
    throw new CycleError(422, "راجع مرجع المستند والقضية.");
  }
  if (kind === "proof" && (typeof role !== "string" || !["gm","sales","operations","marketing","finance"].includes(role))) {
    throw new CycleError(422, "دور الإثبات غير صالح.");
  }
  if(kind==="proof"&&process.env.SEZAR_COMMERCIAL==="1"&&
    !db.prepare('SELECT 1 FROM case_tasks WHERE case_id=? AND "role"=?').get(caseId,String(role)))
    throw new CycleError(422,"دور الإثبات غير مكلّف ضمن هذه القضية.");
  const signedImpact=kind==="measure"&&typeof actual==="number"&&actual<0&&["case_lab","manufacturing"].includes(String(db.prepare(
    "SELECT json_extract(snapshot,'$.operation') AS operation FROM approved_choices WHERE case_id=? ORDER BY version DESC LIMIT 1"
  ).get(caseId)?.operation));
  if (kind === "measure" && (typeof actual !== "number" || !Number.isFinite(actual) || (actual < 0&&!signedImpact))) {
    throw new CycleError(422, "راجع قيمة القياس.");
  }
  const hasPeriod = kind === "measure" && (origin === "import" || periodStart !== undefined || periodEnd !== undefined);
  const validDay = (value: unknown): value is string => typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && daysFrom(value,0) === value;
  if (hasPeriod && (!validDay(periodStart) || !validDay(periodEnd) || periodStart > periodEnd || periodEnd > today)) {
    throw new CycleError(422, "راجع تاريخَي القياس بتوقيت بغداد.");
  }
  const proofRole = kind === "proof" ? String(role) : null;
  const amount = kind === "measure" ? Number(actual) : null;
  const prior = db.prepare("SELECT case_id,kind,role,actual FROM source_evidence WHERE reference=?").get(reference);
  if (prior && (origin === "api" || prior.case_id !== caseId || prior.kind !== kind ||
    prior.role !== proofRole || prior.actual !== amount)) {
    throw new CycleError(409, "مرجع المستند مسجّل مسبقاً.");
  }
  db.prepare("INSERT OR IGNORE INTO source_evidence VALUES(?,?,?,?,?,?,?)")
    .run(reference,caseId,kind,proofRole,amount,actor,new Date().toISOString());
  if (hasPeriod) {
    const period = db.prepare("SELECT start_day,end_day FROM evidence_periods WHERE reference=?").get(reference);
    if (period && (period.start_day !== periodStart || period.end_day !== periodEnd)) {
      throw new CycleError(409, "فترة المرجع المسجلة مختلفة.");
    }
    db.prepare("INSERT OR IGNORE INTO evidence_periods VALUES(?,?,?)").run(reference,String(periodStart),String(periodEnd));
  }
  return {reference,caseId,periodStatus: kind === "proof" ? "not-applicable" : hasPeriod ? "documented" : "missing-period"};
}
