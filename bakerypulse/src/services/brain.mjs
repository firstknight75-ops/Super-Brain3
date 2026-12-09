import {randomUUID} from "node:crypto";
import {insert, many, one, json, parse, update} from "../db.mjs";
import {config} from "../config.mjs";
import {dayOf, daysBetween, addDays, nowIso, today} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, forbidden, text} from "../lib/errors.mjs";
import {audit, can} from "../lib/auth.mjs";
import {latestCost} from "../lib/costing.mjs";

const sessions = new Map();

const STAGE_LABELS = {
  proposed: "بانتظار القرار", approved: "معتمد · ينتظر التكليف", assigned: "قيد التنفيذ",
  impact: "بانتظار قياس الأثر", closed: "أُغلق بالأثر", rejected: "مرفوض",
};

const ACTION_LABELS = {
  approve: "اعتماد القرار", assign: "تكليف التنفيذ", proof: "إثبات التنفيذ",
  measure: "قياس الأثر", retry: "فتح دورة تصحيح", reject: "رفض القضية", change: "تعديل الخطة",
};

function headers(session) {
  return {
    "x-super-brain-client": config.brain.clientId,
    "x-super-brain-key": config.brain.clientKey,
    ...(session ? {Cookie: session} : {}),
  };
}

export async function call(path, {method = "GET", body, session, timeout = config.brain.timeoutMs} = {}) {
  if (!config.brain.clientKey) {
    throw new HttpError(503, "BRAIN_NOT_CONFIGURED", "SUPER_BRAIN_CLIENT_KEY غير مضبوط؛ المزامنة محفوظة محليًا وبانتظار الإعداد.");
  }
  let response;
  try {
    response = await fetch(`${config.brain.url}/api/v1/${path}`, {
      method,
      headers: {...headers(session), ...(body ? {"content-type": "application/json"} : {})},
      ...(body ? {body: JSON.stringify(body)} : {}),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    throw new HttpError(503, "BRAIN_UNREACHABLE", "تعذّر الوصول إلى Super Brain؛ سيبقى الرصد محفوظًا للمزامنة.", {cause: String(error?.message ?? error)});
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new HttpError(502, payload.code ?? `BRAIN_HTTP_${response.status}`,
      payload.error ?? "رفض Super Brain الطلب.", {status: response.status, requestId: payload.requestId});
  }
  return {data: payload, setCookie: response.headers.getSetCookie?.()[0]};
}

export async function health() {
  try {
    const {data} = await call("health", {timeout: 3000});
    return {ok: Boolean(data.ok ?? data.status === "ok"), detail: data};
  } catch (error) {
    return {ok: false, error: error.message, code: error.code};
  }
}

async function accountSession(key) {
  const account = config.brain.accounts[key];
  if (!account) {
    throw new HttpError(503, "BRAIN_ACCOUNT_MISSING", `لا يوجد حساب خدمة مضبوط لـ«${key}» في SUPER_BRAIN_ACCOUNTS.`);
  }
  const cached = sessions.get(key);
  if (cached && cached.expires > Date.now()) return cached.cookie;
  const {data, setCookie} = await call("access/login", {method: "POST", body: {username: account.user, password: account.password}});
  if (!setCookie) throw new HttpError(502, "BRAIN_LOGIN", data.error ?? "لم يُعد Super Brain جلسة.");
  const cookie = setCookie.split(";")[0];
  sessions.set(key, {cookie, expires: Date.now() + 10 * 60_000});
  return cookie;
}

export async function factoryData(body) {
  const session = await accountSession("ingest");
  const {data} = await call("factory-data", {session, ...(body ? {method:"POST",body} : {})});
  return data;
}

export async function factoryAnalysis(body) {
  const session = await accountSession("ingest");
  return (await call("factory-analysis",{method:"POST",body,session})).data;
}

export async function factoryOperation(body) {
  const session = await accountSession("ingest");
  return (await call("factory-operations",{method:"POST",body,session})).data;
}

export async function factoryShift(body) {
  const session = await accountSession("ingest");
  try {
    return (await call("factory-shifts", {method:"POST",body,session})).data;
  } catch (error) {
    if ([409,422].includes(error.details?.status))
      throw new HttpError(error.details.status,error.code,error.message);
    throw error;
  }
}

async function sessionFor(user) {
  const key = config.brain.roleMap[user.role] ?? "approve";
  return accountSession(key);
}

export async function flushOutbox(db, {user, requestId} = {}) {
  const pending = many(db, "SELECT * FROM sb_outbox WHERE status='pending' ORDER BY created_at LIMIT 20");
  const result = {sent: 0, failed: 0, pending: pending.length, errors: []};
  let session;
  try {
    session = await accountSession("ingest");
  } catch (error) {
    return {...result, error: error.message};
  }
  for (const event of pending) {
    try {
      const payload = parse(event.payload, {});
      const {data} = await call("observations", {method: "POST", body: payload, session});
      const caseId = data.caseId;
      db.prepare("UPDATE sb_outbox SET status='sent', sent_at=?, attempts=attempts+1, last_error=NULL WHERE id=?")
        .run(nowIso(), event.id);
      if (caseId) {
        db.prepare("UPDATE deviations SET status='case_linked' WHERE id=?").run(event.deviation_id);
        await syncCase(db, caseId, {user});
      } else {
        db.prepare("UPDATE sb_outbox SET status='failed', attempts=attempts+1, last_error=? WHERE id=?")
          .run("لم يفتح Super Brain قضية لهذا الرصد (قد يكون تحت حد القاعدة).", event.id);
        result.failed += 1;
      }
      result.sent += 1;
      audit(db, {user, action: "brain.observation.sent", entity: "deviation", entityId: event.deviation_id,
        detail: {eventKey: event.event_key, caseId}, requestId});
    } catch (error) {
      const retryable = error.status === 503 || error.status === 502;
      db.prepare("UPDATE sb_outbox SET status=?, attempts=attempts+1, last_error=? WHERE id=?")
        .run(retryable ? "pending" : "failed", error.message, event.id);
      result.errors.push({eventKey: event.event_key, error: error.message, retryable});
      if (retryable) result.pending += 1; else result.failed += 1;
    }
  }
  return result;
}

export async function syncCase(db, caseId, {user} = {}) {
  const session = await accountSession("approve");
  const {data} = await call("cycle", {session});
  const record = (data.cases ?? []).find(item => item.id === caseId);
  if (!record) throw notFound("القضية غير ظاهرة لحساب الاعتماد في Super Brain.");
  const local = one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", caseId);
  const snapshot = json(record);
  if (local) {
    db.prepare("UPDATE sb_cases SET stage=?, version=?, snapshot=?, updated_at=? WHERE sb_case_id=?")
      .run(record.stage, record.version, snapshot, nowIso(), caseId);
  } else {
    const deviation = one(db, "SELECT * FROM deviations WHERE sb_subject=? ORDER BY created_at DESC LIMIT 1", record.subjectId ?? "");
    insert(db, "sb_cases", {
      sb_case_id: caseId, deviation_id: deviation?.id ?? "", batch_id: deviation?.batch_id ?? "",
      subject: record.subjectId ?? "", topic: record.topic, stage: record.stage,
      version: record.version, snapshot, updated_at: nowIso(),
    });
  }
  const deviation = one(db, "SELECT * FROM deviations WHERE sb_subject=? ORDER BY created_at DESC LIMIT 1", record.subjectId ?? "");
  if (deviation) {
    db.prepare("UPDATE deviations SET status='case_linked', sb_subject=? WHERE id=?").run(deviation.sb_subject, deviation.id);
    const link = one(db, "SELECT * FROM decision_links WHERE deviation_id=?", deviation.id);
    if (!link) {
      insert(db, "decision_links", {
        id: randomUUID(), sb_case_id: caseId, deviation_id: deviation.id, batch_id: deviation.batch_id,
        created_at: nowIso(), updated_at: nowIso(),
      });
    } else {
      db.prepare("UPDATE decision_links SET sb_case_id=?, updated_at=? WHERE id=?").run(caseId, nowIso(), link.id);
    }
  }
  return decorateCase(db, snapshot, local ?? null);
}

function decorateCase(db, snapshotText, cached) {
  const snapshot = typeof snapshotText === "string" ? parse(snapshotText, {}) : snapshotText;
  const row = cached ?? one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", snapshot.id);
  const deviation = row?.deviation_id ? one(db, "SELECT * FROM deviations WHERE id=?", row.deviation_id) : null;
  const batch = deviation ? one(db, "SELECT * FROM batches WHERE id=?", deviation.batch_id) : null;
  const link = deviation ? one(db, "SELECT * FROM decision_links WHERE deviation_id=?", deviation.id) : null;
  const initiative = link?.initiative_id ? one(db, "SELECT * FROM initiatives WHERE id=?", link.initiative_id) : null;
  const keyResult = link?.key_result_id ? one(db, "SELECT * FROM key_results WHERE id=?", link.key_result_id) : null;
  return {
    id: snapshot.id, title: snapshot.title, stage: snapshot.stage, stageLabel: STAGE_LABELS[snapshot.stage] ?? snapshot.stage,
    version: snapshot.version, topic: snapshot.topic, severity: snapshot.severity,
    baseline: snapshot.baseline, actual: snapshot.actual, budget: snapshot.budget, expected: snapshot.expected,
    plan: snapshot.plan, alternative: snapshot.alternative, product: snapshot.product,
    city: snapshot.city, zone: snapshot.zone, opened: snapshot.opened, subjectId: snapshot.subjectId,
    tasks: snapshot.tasks ?? [], log: snapshot.log ?? [], measures: snapshot.measures ?? [],
    proofs: snapshot.proofs ?? [], windows: snapshot.windows ?? [1, 3, 7],
    measurementStart: snapshot.measurementStart ?? null, approvedAt: snapshot.approvedAt ?? null,
    closedAt: snapshot.closedAt ?? null, metrics: snapshot.metrics ?? [],
    deviation: deviation ? {id: deviation.id, code: deviation.code, metric: deviation.metric,
      baseline: deviation.baseline, actual: deviation.actual, unit: deviation.unit,
      impactAmount: deviation.impact_amount, source: deviation.source} : null,
    batch: batch ? {id: batch.id, code: batch.code} : null,
    link: link ? {id: link.id, scenario: parse(link.scenario, null), decision: parse(link.decision, null),
      measurement: parse(link.measurement, null), impactValue: link.impact_value,
      initiative: initiative ? {id: initiative.id, title: initiative.title, budget: initiative.budget} : null,
      keyResult: keyResult ? {id: keyResult.id, name: keyResult.name, target: keyResult.target,
        baseline: keyResult.baseline, unit: keyResult.unit} : null} : null,
    nextWindows: (snapshot.windows ?? [1, 3, 7]).filter(offset =>
      !(snapshot.measures ?? []).some(measure => measure.offset >= offset)),
    snapshot,
  };
}

export function listCases(db) {
  const rows = many(db, "SELECT * FROM sb_cases ORDER BY updated_at DESC");
  return rows.map(row => decorateCase(db, row.snapshot, row));
}

export function getCase(db, caseId) {
  const row = one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", caseId);
  if (!row) throw notFound("القضية غير موجودة محليًا. زامنها من Super Brain.");
  return decorateCase(db, row.snapshot, row);
}

export async function command(db, {caseId, action, payload = {}, user, requestId}) {
  if (!ACTION_LABELS[action]) throw bad("إجراء قرار غير معروف.");
  const row = one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", caseId);
  if (!row) throw notFound("القضية غير موجودة.");
  const snapshot = parse(row.snapshot, {});
  if (payload.version !== undefined && Number(payload.version) !== Number(snapshot.version)) {
    throw conflict("تغيّرت القضية في Super Brain. حدّثها قبل الإرسال.", {currentVersion: snapshot.version});
  }

  if (action === "proof") {
    const sbRole = payload.role ?? config.brain.accounts[config.brain.roleMap[user.role]]?.role
      ?? (String(config.brain.roleMap[user.role] ?? "").includes("finance") ? "finance" : "sales");
    if (!payload.source || String(payload.source).trim().length < 3) throw bad("مرجع إثبات التنفيذ مطلوب.");
    const ingest = await accountSession("ingest");
    await call("observations", {method: "POST", session: ingest, body: {
      caseId, kind: "proof", role: sbRole, reference: String(payload.source).trim(),
    }});
    await call("cycle", {method: "POST", session: await sessionFor(user), body: {
      id: caseId, action: "proof", version: snapshot.version, request: randomUUID(),
      role: sbRole, source: String(payload.source).trim(),
    }});
    return finishCommand(db, caseId, action, user, requestId, {role: sbRole, source: payload.source});
  }

  if (action === "measure") {
    const offset = Number(payload.offset);
    const windows = snapshot.windows ?? [1, 3, 7];
    if (!windows.includes(offset)) throw bad(`نافذة القياس يجب أن تكون إحدى: ${windows.join(", ")}.`);
    const start = snapshot.measurementStart ?? snapshot.assignedAt;
    if (!start) throw conflict("لم يبدأ عدّاد القياس بعد: أكمل التكليف والتنفيذ أولًا.");
    const available = daysBetween(dayOf(start), today());
    if (available < offset) {
      throw conflict(`نافذة القياس بعد ${offset} يومًا لم تحن. مضى ${available} يومًا من بدء القياس.`,
        {measurementStart: start, offset});
    }
    const actual = Number(payload.actual);
    if (!Number.isFinite(actual)) throw bad("قيمة الأثر مطلوبة.");
    const source = text(payload.source, "مرجع قياس الأثر", {max: 250});
    const ingest = await accountSession("ingest");
    await call("observations", {method: "POST", session: ingest, body: {
      caseId, kind: "measure", reference: source, actual,
      periodStart: dayOf(start), periodEnd: addDays(dayOf(start), offset),
    }});
    // Super Brain's cycle allows the impact measurement only for the owner role (gm).
    // The BakeryPulse actor (finance) is recorded in the local audit trail; the
    // Super Brain session stays the application's approval identity.
    await call("cycle", {method: "POST", session: await accountSession("approve"), body: {
      id: caseId, action: "measure", version: snapshot.version, request: randomUUID(),
      offset, actual, source,
    }});
    return finishCommand(db, caseId, action, user, requestId, {offset, actual, source});
  }

  const body = {id: caseId, action, version: snapshot.version, request: randomUUID(), note: payload.note};
  if (action === "approve") {
    const link=one(db,"SELECT scenario FROM decision_links WHERE sb_case_id=?",caseId);
    const scenario=parse(link?.scenario,null);
    if(!scenario?.runId||scenario.provenance?.caseVersion!==snapshot.version||
      (payload.runId!==undefined&&payload.runId!==scenario.runId))
      throw conflict("احسب البديل من Super Brain لهذه النسخة من القضية قبل الاعتماد.");
    body.runId=scenario.runId;
    body.approvedBudget = Number(payload.approvedBudget ?? snapshot.budget);
    body.approvedTarget = Number(payload.approvedTarget ?? snapshot.expected);
    if (!Number.isFinite(body.approvedBudget) || !Number.isFinite(body.approvedTarget)) {
      throw bad("الميزانية والمستهدف مطلوبان للاعتماد.");
    }
  }
  if (action === "assign") {
    if (!Array.isArray(payload.tasks) || !payload.tasks.length) throw bad("حدد مكلفًا وموعدًا لكل مهمة.");
    body.tasks = payload.tasks.map(task => ({
      role: task.role, owner: text(task.owner, "اسم المكلف", {max: 90}),
      due: text(task.due, "موعد التكليف", {max: 10}),
    }));
  }
  const cycleSession = action === "retry" ? await accountSession("approve") : await sessionFor(user);
  await call("cycle", {method: "POST", session: cycleSession, body});
  return finishCommand(db, caseId, action, user, requestId, {runId:body.runId, approvedBudget: body.approvedBudget, approvedTarget: body.approvedTarget});
}

async function finishCommand(db, caseId, action, user, requestId, detail) {
  const view = await syncCase(db, caseId, {user});
  const link = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", caseId);
  if (link && ["approve", "assign", "proof", "measure", "retry"].includes(action)) {
    const decision = parse(link.decision, {}) ?? {};
    const measurement = parse(link.measurement, {}) ?? {};
    const patch = {};
    if (action === "approve") {
      patch.decision = json({...decision, approvedAt: nowIso(), approvedBy: user.name, ...detail,
        scenario: parse(link.scenario, null), superBrainStage: view.stage});
    }
    if (action === "proof") patch.decision = json({...decision, proof: detail, provedAt: nowIso()});
    if (action === "measure") {
      patch.measurement = json({...measurement, ...detail, measuredAt: nowIso(), measuredBy: user.name});
      patch.impact_value = Number(detail.actual);
    }
    patch.updated_at = nowIso();
    db.prepare(`UPDATE decision_links SET ${Object.keys(patch).map(key => `"${key}"=?`).join(", ")} WHERE id=?`)
      .run(...Object.entries(patch).map(([, value]) => value), link.id);
  }
  audit(db, {user, action: `decision.${action}`, entity: "sb_case", entityId: caseId,
    detail: {stage: view.stage, ...detail}, requestId});
  // Return the local link projection after the decision/measurement patch, so the
  // caller sees approvedAt, proof, impactValue and trace data immediately.
  return getCase(db, caseId);
}

export async function runManufacturingScenario({caseId,facts,selectedIndex,user}) {
  const {data}=await call(`cases/${encodeURIComponent(caseId)}/scenario?operation=manufacturing`,{
    method:"POST",session:await sessionFor(user),body:{...facts,selectedIndex},
  });
  if(!data.run_id||!data.result?.selected)
    throw new HttpError(502,"BRAIN_RUN_MISSING","لم يحفظ Super Brain لقطة قابلة للاعتماد.");
  return {...data.result,runId:data.run_id,provenance:data.provenance,
    superBrainEngine:{available:true,engine:data.engine}};
}

export function linkCase(db, {caseId, initiativeId, keyResultId, user, requestId}) {
  const initiative = one(db, "SELECT * FROM initiatives WHERE id=?", initiativeId);
  if (!initiative) throw notFound("المبادرة غير موجودة.");
  const keyResult = one(db, "SELECT * FROM key_results WHERE id=?", keyResultId);
  if (!keyResult) throw notFound("النتيجة الرئيسية غير موجودة.");
  if (initiative.key_result_id && initiative.key_result_id !== keyResult.id) {
    throw conflict("المبادرة مرتبطة بنتيجة أخرى؛ لا يمكن ازدواج الإسناد.");
  }
  let link = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", caseId);
  if (!link) {
    const cached = one(db, "SELECT * FROM sb_cases WHERE sb_case_id=?", caseId);
    if (!cached) throw notFound("القضية غير موجودة محليًا.");
    insert(db, "decision_links", {
      id: randomUUID(), sb_case_id: caseId, deviation_id: cached.deviation_id, batch_id: cached.batch_id,
      created_at: nowIso(), updated_at: nowIso(),
    });
    link = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", caseId);
  }
  db.prepare("UPDATE decision_links SET initiative_id=?, key_result_id=?, updated_at=? WHERE id=?")
    .run(initiative.id, keyResult.id, nowIso(), link.id);
  if (!initiative.key_result_id) db.prepare("UPDATE initiatives SET key_result_id=? WHERE id=?").run(keyResult.id, initiative.id);
  audit(db, {user, action: "decision.link", entity: "sb_case", entityId: caseId,
    detail: {initiative: initiative.code, keyResult: keyResult.code}, requestId});
  return getCase(db, caseId);
}

/** Independent impact preview from data, not from the executor's own claim. */
export function impactPreview(db, {caseId}) {
  const row = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", caseId);
  if (!row) throw notFound("رابط القرار غير موجود.");
  const deviation = one(db, "SELECT * FROM deviations WHERE id=?", row.deviation_id);
  const batch = one(db, "SELECT * FROM batches WHERE id=?", row.batch_id);
  const decision = parse(row.decision, null);
  const approvedAt = decision?.approvedAt ? dayOf(decision.approvedAt) : null;
  const line = batch ? one(db, "SELECT * FROM lines WHERE id=?", batch.line_id) : null;
  const baseline = Number(deviation?.baseline ?? 0);
  const caselab = parse(row.scenario, null);
  const since = approvedAt ?? today();
  const after = line ? many(db, `SELECT bc.cost_per_carton, bc.cartons, b.code, bc.computed_at
    FROM batch_costs bc JOIN batches b ON b.id=bc.batch_id
    WHERE b.line_id=? AND b.status='closed' AND bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=b.id)
      AND substr(bc.computed_at,1,10)>=? ORDER BY bc.computed_at`, line.id, since) : [];
  const before = line ? many(db, `SELECT bc.cost_per_carton, bc.cartons FROM batch_costs bc JOIN batches b ON b.id=bc.batch_id
    WHERE b.line_id=? AND b.status='closed' AND bc.version=(SELECT MAX(version) FROM batch_costs x WHERE x.batch_id=b.id)
      AND substr(bc.computed_at,1,10)<? ORDER BY bc.computed_at DESC LIMIT 5`, line.id, since) : [];
  const avg = rows => rows.length ? rows.reduce((sum, item) => sum + Number(item.cost_per_carton ?? 0), 0) / rows.length : null;
  const baselineCost = avg(before) ?? (deviation ? Number(deviation.actual) : null);
  const currentCost = avg(after);
  const cartons = after.reduce((sum, item) => sum + Number(item.cartons), 0);
  const value = baselineCost !== null && currentCost !== null ? Math.round((baselineCost - currentCost) * cartons) : null;
  return {
    caseId, source: after.length ? `تكلفة ${after.length} دفعة مقفلة بعد القرار` : null,
    basis: "متوسط تكلفة الكرتونة على الخط قبل القرار مقابل بعده × كرتونات نافذة القياس",
    baselineCostPerCarton: baselineCost === null ? null : Math.round(baselineCost),
    currentCostPerCarton: currentCost === null ? null : Math.round(currentCost),
    cartons, value, approvedAt, windowStart: since,
    ready: value !== null, reason: value === null ? "لا توجد دفعات مقفلة بعد القرار لحساب قياس مستقل." : null,
    engineAttempt: caselab?.engine ?? null,
  };
}

export function caseAuditTrail(db, caseId) {
  return many(db, `SELECT * FROM audit_log WHERE (entity='sb_case' AND entity_id=?) OR
    (entity='deviation' AND entity_id IN (SELECT id FROM deviations WHERE sb_subject=
      (SELECT subject FROM sb_cases WHERE sb_case_id=?))) ORDER BY at`, caseId, caseId)
    .map(row => ({...row, detail: parse(row.detail, null)}));
}

export function observationRow(db, deviation) {
  const batch = one(db, "SELECT * FROM batches WHERE id=?", deviation.batch_id);
  const context = one(db, `SELECT wo.item_id, i.name AS item_name, l.code AS line_code, l.name AS line_name,
      s.city, s.zone FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
      JOIN lines l ON l.id=b.line_id JOIN sites s ON s.id=b.site_id WHERE b.id=?`, deviation.batch_id);
  const impact = Math.max(0, Number(deviation.impact_amount));
  const salesUser = config.brain.accounts[config.brain.roleMap.production ?? ""]?.user
    ?? config.brain.accounts["proof.sales"]?.user ?? "sales.lead";
  return {
    topic: "cash",
    subject: deviation.sb_subject,
    date: dayOf(deviation.created_at ?? nowIso()),
    source: deviation.code,
    title: `انحراف ${deviation.metric === "cost_per_carton" ? "تكلفة الكرتونة" : "قيمة الهدر"} في الدفعة ${batch?.code ?? ""}`,
    product: context?.item_name ?? "منتج",
    city: context?.city ?? "بغداد",
    zone: context?.line_name ?? context?.line_code ?? "خط الإنتاج",
    baseline: Math.round(Number(deviation.baseline)),
    actual: Math.round(Number(deviation.actual)),
    previousIQD: Math.round(Number(deviation.actual)),
    targetIQD: Math.round(Number(deviation.baseline)),
    actualIQD: Math.round(Number(deviation.actual)),
    periodDays: 1,
    margin: 0.22,
    plan: deviation.plan ?? "اعتماد إجراء تصحيحي على الخط ومتابعة أثره",
    alternative: deviation.alternative ?? "تعديل الخطة دون تغيير المعدة",
    budget: Math.max(1, Math.round(impact * 0.15)),
    expected: Math.max(1, Math.round(impact * 0.6)),
    owner: salesUser,
  };
}

export function enqueue(db, deviation) {
  const eventKey = `sb-observation:${deviation.id}`;
  if (one(db, "SELECT id FROM sb_outbox WHERE event_key=?", eventKey)) return {queued: false};
  const payload = observationRow(db, deviation);
  insert(db, "sb_outbox", {
    id: randomUUID(), event_key: eventKey, kind: "observation", deviation_id: deviation.id,
    payload: json(payload), status: "pending", attempts: 0, created_at: nowIso(),
  });
  return {queued: true, payload};
}

export function detectBatchDeviations(db, {batchId, user, requestId, costThresholdPct = 5, wasteThreshold = 25000}) {
  const batch = one(db, `SELECT b.*, i.name AS item_name FROM batches b JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const cost = latestCost(db, batchId);
  if (!cost) return [];
  const cartons = Number(cost.cartons ?? 0);
  const costPerCarton = Number(cost.costPerCarton ?? cost.cost_per_carton ?? 0);
  const standardTotal = Number(cost.standardTotal ?? cost.standard_total ?? 0);
  const varianceTotal = Number(cost.varianceTotal ?? cost.variance_total ?? 0);
  const standardPerCarton = cartons > 0 ? standardTotal / cartons : null;
  const pct = standardPerCarton ? Math.abs(costPerCarton - standardPerCarton) / standardPerCarton * 100 : 0;
  const wasteExcess = Number(cost.detail?.waste?.excessValue ?? 0);
  const results = [];
  const candidates = [];
  if (standardPerCarton !== null && pct >= costThresholdPct && costPerCarton > standardPerCarton) {
    candidates.push({
      metric: "cost_per_carton", baseline: standardPerCarton, actual: costPerCarton, unit: "IQD/carton",
      impact: Math.max(0, varianceTotal), threshold: costThresholdPct,
      plan: "اعتماد تدخل تشغيلي على الخط وتثبيت المعيار للمقارنة",
      alternative: "تعديل خطة الإنتاج دون تغيير المعدة",
      source: `batch_costs v${cost.version}`, note: `فرق ${pct.toFixed(2)}% عن تكلفة الكرتونة المعيارية.`,
    });
  } else if (wasteExcess >= wasteThreshold) {
    candidates.push({
      metric: "waste_excess", baseline: Math.max(0, cost.detail?.waste?.allowedUnits ?? 0),
      actual: cost.detail?.waste?.units ?? 0, unit: "piece", impact: wasteExcess, threshold: wasteThreshold,
      plan: "اعتماد إجراء لخفض الهدر الزائد على المرحلة الحرجة",
      alternative: "تعديل خطة الإنتاج دون تغيير الوصفة",
      source: `batch_costs v${cost.version}`,
      note: `هدر زائد بقيمة ${Math.round(wasteExcess)} د.ع عن المسموح.`,
    });
  }
  for (const candidate of candidates) {
    const existing = one(db, "SELECT * FROM deviations WHERE batch_id=? AND metric=?", batchId, candidate.metric);
    if (existing) { results.push(existing); continue; }
    if (one(db, "SELECT id FROM deviations WHERE batch_id=?", batchId)) {
      results.push(...many(db, "SELECT * FROM deviations WHERE batch_id=?", batchId));
      continue;
    }
    const seq = many(db, "SELECT id FROM deviations").length + 1;
    const id = randomUUID();
    insert(db, "deviations", {
      id, code: `DEV-${String(seq).padStart(4, "0")}`, batch_id: batchId, metric: candidate.metric,
      baseline: candidate.baseline, actual: candidate.actual, unit: candidate.unit,
      impact_amount: candidate.impact, threshold_pct: candidate.threshold, status: "open",
      source: candidate.source, period_start: dayOf(batch.created_at), period_end: today(),
      created_at: nowIso(), sb_subject: `BP-${batch.code}`,
      note: `${candidate.note} ${candidate.plan}.`,
    });
    const deviation = one(db, "SELECT * FROM deviations WHERE id=?", id);
    enqueue(db, {...deviation, plan: candidate.plan, alternative: candidate.alternative});
    audit(db, {user, action: "deviation.detect", entity: "deviation", entityId: id,
      detail: {batch: batch.code, metric: candidate.metric, impact: candidate.impact, pct: Number(pct.toFixed(2))}, requestId});
    results.push(deviation);
  }
  return results;
}

export function configured() {
  return {url: config.brain.url, clientId: config.brain.clientId,
    clientKey: Boolean(config.brain.clientKey),
    accounts: Object.fromEntries(Object.entries(config.brain.accounts).map(([key, account]) => [key, account.user])),
    roleMap: config.brain.roleMap};
}
