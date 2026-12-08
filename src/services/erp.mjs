import {randomUUID} from "node:crypto";
import {insert, many, one, json, parse} from "../db.mjs";
import {config} from "../config.mjs";
import {nowIso} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound} from "../lib/errors.mjs";
import {audit} from "../lib/auth.mjs";
import {latestCost} from "../lib/costing.mjs";
import {outputTotals} from "./execution.mjs";
import {requireCheckedBeforeRelease} from "./quality.mjs";

const attempts = new Map();
let documentSequence = 4187;

/** Deterministic ERP simulator: validates and rejects the first attempt of a key once, then accepts retries. */
const mockAdapter = {
  name: "mock",
  async submit({refKey, payload}) {
    const count = (attempts.get(refKey) ?? 0) + 1;
    attempts.set(refKey, count);
    await new Promise(resolve => setTimeout(resolve, 15));
    if (!payload.actualQty || payload.actualQty <= 0) {
      return {status: "rejected", errorCode: "ERP-QTY-ZERO", error: "الكمية الفعلية صفر؛ لا تُنشأ حركة."};
    }
    if (payload.flags?.qualityHold) {
      return {status: "rejected", errorCode: "ERP-QTY-HELD", error: "الكمية محجوزة في الجودة ولا تُرسل كإنتاج مطابق."};
    }
    if (payload.flags?.costVerified !== true) {
      return {status: "rejected", errorCode: "ERP-COST", error: "التكلفة غير معتمدة من المالية."};
    }
    if (count === 1 && payload.actualQty > 0) {
      return {status: "rejected", errorCode: "ERP-LOCK-01", error: "قفل مؤقت على قيد الإنتاج بعد إقفال الوردية؛ أعد المحاولة بعد التصحيح."};
    }
    documentSequence += 1;
    return {status: "accepted", documentRef: `ERP-ACT-${documentSequence}`};
  },
};

const httpAdapter = {
  name: "http",
  async submit({refKey, payload}) {
    if (!config.erp.baseUrl) throw new HttpError(503, "ERP_NOT_CONFIGURED", "ERP_BASE_URL غير مضبوط لمحوّل http.");
    const response = await fetch(`${config.erp.baseUrl.replace(/\/+$/, "")}/api/v1/production/actual`, {
      method: "POST",
      headers: {"content-type": "application/json", "x-client-id": config.erp.clientId,
        "x-api-key": config.erp.apiKey, "idempotency-key": refKey},
      body: json({refKey, operation: "actual_production", payload}),
      signal: AbortSignal.timeout(config.erp.timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 200) {
      return {status: "pending_send", errorCode: `ERP-HTTP-${response.status}`,
        error: body.error ?? "تعذّر الوصول إلى ERP؛ ستبقى الحركة بانتظار الإرسال."};
    }
    return body.status === "accepted"
      ? {status: "accepted", documentRef: body.documentRef}
      : {status: "rejected", errorCode: body.code ?? "ERP-REJECT", error: body.error ?? "رفض ERP الحركة."};
  },
};

export function erpAdapter() {
  return config.erp.adapter === "http" ? httpAdapter : mockAdapter;
}

export function buildActualPayload(db, batchId) {
  const batch = one(db, `SELECT b.*, wo.code AS work_order_code, wo.customer_id, i.code AS item_code, i.name AS item_name,
      l.code AS line_code FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
      JOIN items i ON i.id=wo.item_id JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const totals = outputTotals(db, batchId);
  const cost = latestCost(db, batchId);
  const customer = batch.customer_id ? one(db, "SELECT code, name, channel FROM customers WHERE id=?", batch.customer_id) : null;
  const held = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", batchId)?.qty ?? 0);
  return {
    batchCode: batch.code, workOrder: batch.work_order_code, itemCode: batch.item_code, itemName: batch.item_name,
    lineCode: batch.line_code, customerCode: customer?.code ?? null, customerName: customer?.name ?? null,
    actualQty: Number(totals.good) - held, goodQty: Number(totals.good), reservedQty: held,
    reworkQty: Number(totals.rework), wasteQty: Number(totals.waste) + Number(totals.breakage),
    cartons: cost?.cartons ?? 0,
    costPerCarton: cost?.costPerCarton ?? cost?.cost_per_carton ?? null,
    totalCost: cost?.totalCost ?? cost?.total_cost ?? null,
    costVersion: cost?.version ?? null, costStatus: cost?.status ?? null,
    unit: "piece",
    flags: {qualityHold: held > 0, costVerified: Boolean(cost?.verified_at)},
    periodEnd: batch.closed_at ?? batch.ended_at,
  };
}

export async function submitActual(db, {batchId, user, note, requestId}) {
  const batch = one(db, "SELECT * FROM batches WHERE id=?", batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  if (batch.status !== "closed") throw conflict("أرسل الفعلي بعد الإقفال التشغيلي فقط.");
  const cost = latestCost(db, batchId);
  if (!cost) throw conflict("لا توجد تكلفة محسوبة.");
  if (!cost.verified_at) throw conflict("الفعلي المعتمد فقط يُرسل: اعتمد التكلفة من المالية أولًا.");
  const payload = buildActualPayload(db, batchId);
  if (payload.actualQty <= 0) throw conflict("لا توجد كمية مطابقة غير محجوزة للإرسال.");
  const refKey = `actual:${batch.code}:costv${cost.version}:qty${payload.actualQty}`;
  const existing = one(db, "SELECT * FROM erp_submissions WHERE ref_key=?", refKey);
  if (existing) {
    if (existing.status === "accepted") return {duplicate: true, submission: view(existing)};
    if (existing.status === "rejected") {
      throw conflict("الحركة نفسها أُرسلت ورُفضت. استخدم إعادة المحاولة من سجل ERP.", {submissionId: existing.id});
    }
    throw conflict("الحركة نفسها بانتظار الإرسال؛ لا تُنشأ حركة مكررة.", {submissionId: existing.id});
  }
  if (!note || note.trim().length < 8) throw bad("وثّق أساس الإرسال (8 محارف على الأقل).");
  requireCheckedBeforeRelease(db, batchId);
  const id = randomUUID();
  insert(db, "erp_submissions", {
    id, kind: "actual_production", ref_key: refKey, batch_id: batchId, status: "pending_send",
    payload: json(payload), attempts: 1, last_error: null, erp_doc_ref: null,
    approved_by: user.id, approved_note: note.trim(), created_at: nowIso(), updated_at: nowIso(),
  });
  const result = await awaitSubmit({refKey, payload});
  const status = result.status === "accepted" ? "accepted" : result.status === "rejected" ? "rejected" : "pending_send";
  db.prepare(`UPDATE erp_submissions SET status=?, last_error=?, erp_doc_ref=?, updated_at=?, accepted_at=?
    WHERE id=?`).run(status, failure(result), result.documentRef ?? null, nowIso(),
    status === "accepted" ? nowIso() : null, id);
  audit(db, {user, action: "erp.submit.actual", entity: "erp_submission", entityId: id,
    detail: {batch: batch.code, refKey, status, documentRef: result.documentRef ?? null,
      error: failure(result), payload}, requestId});
  return {duplicate: false, submission: view(one(db, "SELECT * FROM erp_submissions WHERE id=?", id))};
}

function failure(result) {
  return result.errorCode ? `${result.errorCode}: ${result.error}` : result.error ?? null;
}

async function awaitSubmit({refKey, payload}) {
  return erpAdapter().submit({refKey, payload});
}

export async function retrySubmission(db, {id, user, note, requestId}) {
  const row = one(db, "SELECT * FROM erp_submissions WHERE id=?", id);
  if (!row) throw notFound("الإرسال غير موجود.");
  if (row.status === "accepted") throw conflict("الحركة مقبولة مسبقًا؛ لا تُعاد.");
  const payload = parse(row.payload, {});
  const outcome = await erpAdapter().submit({refKey: row.ref_key, payload});
  const status = outcome.status === "accepted" ? "accepted" : outcome.status === "rejected" ? "rejected" : "pending_send";
  db.prepare(`UPDATE erp_submissions SET status=?, attempts=attempts+1, last_error=?, erp_doc_ref=?,
    updated_at=?, accepted_at=? WHERE id=?`).run(status, failure(outcome), outcome.documentRef ?? null,
    nowIso(), status === "accepted" ? nowIso() : null, id);
  audit(db, {user, action: "erp.retry", entity: "erp_submission", entityId: id,
    detail: {status, attempt: row.attempts + 1, note: note ?? null, error: failure(outcome)}, requestId});
  return view(one(db, "SELECT * FROM erp_submissions WHERE id=?", id));
}

export async function syncHold(db, {batchId, holdId, action, user, requestId}) {
  const hold = one(db, "SELECT * FROM batch_holds WHERE id=?", holdId);
  if (!hold) throw notFound("الحجز غير موجود.");
  const batch = one(db, "SELECT code FROM batches WHERE id=?", batchId);
  const refKey = `${action === "release" ? "release" : "hold"}:${batch?.code}:${holdId}`;
  if (one(db, "SELECT id FROM erp_submissions WHERE ref_key=?", refKey)) return {duplicate: true};
  const payload = {batchCode: batch?.code, holdId, qty: hold.qty, action, reason: hold.reason_code};
  const id = randomUUID();
  insert(db, "erp_submissions", {
    id, kind: action === "release" ? "quality_release" : "quality_hold", ref_key: refKey, batch_id: batchId,
    status: "pending_send", payload: json(payload), attempts: 1, created_at: nowIso(), updated_at: nowIso(),
  });
  const result = await erpAdapter().submit({refKey, payload: {...payload, flags: {costVerified: true}}});
  const status = result.status === "accepted" ? "accepted" : result.status === "rejected" ? "rejected" : "pending_send";
  db.prepare("UPDATE erp_submissions SET status=?, last_error=?, erp_doc_ref=?, updated_at=? WHERE id=?")
    .run(status, failure(result), result.documentRef ?? null, nowIso(), id);
  db.prepare("UPDATE batch_holds SET erp_sync_state=? WHERE id=?").run(status, holdId);
  audit(db, {user, action: `erp.${action}.hold`, entity: "batch_hold", entityId: holdId,
    detail: {batch: batch?.code, status, error: failure(result)}, requestId});
  return {status, submissionId: id, duplicate: false, error: failure(result)};
}

export function view(row) {
  return row ? {...row, payload: parse(row.payload, {})} : null;
}

export function listSubmissions(db, {status, batchId} = {}) {
  const clauses = [];
  const params = [];
  if (status) { clauses.push("s.status=?"); params.push(status); }
  if (batchId) { clauses.push("s.batch_id=?"); params.push(batchId); }
  return many(db, `SELECT s.*, b.code AS batch_code FROM erp_submissions s LEFT JOIN batches b ON b.id=s.batch_id
    ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY s.created_at DESC LIMIT 100`, ...params)
    .map(view);
}

export function reconciliation(db) {
  const accepted = many(db, `SELECT s.batch_id, s.erp_doc_ref, s.accepted_at, b.code AS batch_code,
      json_extract(s.payload,'$.actualQty') AS actual_qty
    FROM erp_submissions s JOIN batches b ON b.id=s.batch_id WHERE s.kind='actual_production' AND s.status='accepted'`);
  const rows = accepted.map(row => {
    const totals = outputTotals(db, row.batch_id);
    return {...row, internal_qty: Number(totals.good) -
      Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", row.batch_id)?.qty ?? 0),
      };
  });
  const needs = many(db, "SELECT s.*, b.code AS batch_code FROM erp_submissions s LEFT JOIN batches b ON b.id=s.batch_id WHERE s.status IN ('rejected','needs_reconciliation','pending_send')");
  return {
    accepted: rows.map(row => ({...row, difference: Number((row.internal_qty - Number(row.actual_qty)).toFixed(3))})),
    open: needs.map(view),
  };
}
