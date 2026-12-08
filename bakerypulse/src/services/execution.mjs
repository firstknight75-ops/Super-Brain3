import {randomUUID} from "node:crypto";
import {insert, many, one, json, parse, count, update, tx} from "../db.mjs";
import {nowIso, today, dayOf, minutesBetween, shiftAt} from "../lib/time.mjs";
import {HttpError, bad, conflict, notFound, forbidden, auditReason, number, text, oneOf} from "../lib/errors.mjs";
import {assertLineScope, audit, can} from "../lib/auth.mjs";
import {computeBatchCost, latestCost, standardComponents} from "../lib/costing.mjs";
import {ccpGate} from "./ccp.mjs";

const MATERIAL_KINDS = ["issue", "consume", "return"];
const OUTPUT_KINDS = ["good", "reserved", "rework", "waste", "breakage"];
const MATERIALITY_PCT = 2;

export function lineOfWorkOrder(db, workOrderId) {
  return one(db, `SELECT wo.*, l.code AS line_code, l.name AS line_name, l.site_id AS line_site,
      i.code AS item_code, i.name AS item_name, i.uom AS item_uom
    FROM work_orders wo JOIN lines l ON l.id=wo.line_id JOIN items i ON i.id=wo.item_id
    WHERE wo.id=?`, workOrderId);
}

export function currentRecipeVersion(db, recipeId) {
  return one(db, `SELECT * FROM recipe_versions WHERE recipe_id=? AND status='approved'
    ORDER BY version DESC LIMIT 1`, recipeId);
}

/** Material, packaging, line and shift readiness for a planned quantity. */
export function readiness(db, {workOrderId, plannedQty, lineId, shiftId, recipeVersionId, excludeBatchId}) {
  const wo = lineOfWorkOrder(db, workOrderId);
  if (!wo) throw notFound("أمر التصنيع غير موجود.");
  const line = one(db, "SELECT * FROM lines WHERE id=?", lineId ?? wo.line_id);
  const version = recipeVersionId
    ? one(db, "SELECT * FROM recipe_versions WHERE id=?", recipeVersionId)
    : currentRecipeVersion(db, wo.recipe_id);
  const shift = shiftId ? one(db, "SELECT * FROM shifts WHERE id=?", shiftId) : shiftAt(many(db, "SELECT * FROM shifts WHERE site_id=?", line.site_id), nowIso());
  const blockers = [];
  const warnings = [];

  if (!line?.active) blockers.push({code: "LINE_INACTIVE", label: "الخط غير مفعّل."});
  if (!version) blockers.push({code: "NO_APPROVED_RECIPE", label: "لا توجد نسخة وصفة معتمدة لهذا الصنف."});
  if (version && version.status !== "approved") blockers.push({code: "RECIPE_NOT_APPROVED", label: "نسخة الوصفة المختارة غير معتمدة."});
  if (!shift) blockers.push({code: "NO_SHIFT", label: "لا توجد وردية تغطي وقت التشغيل."});

  const existing = Number(one(db, `SELECT COALESCE(SUM(planned_qty),0) AS qty FROM batches
    WHERE work_order_id=? AND status NOT IN ('closed') AND id<>?`, workOrderId, excludeBatchId ?? "")?.qty ?? 0);
  const remaining = Number(wo.qty_planned) - existing;
  if (plannedQty > remaining + 0.001) {
    blockers.push({code: "EXCEEDS_WORK_ORDER", label: `الكمية المطلوبة تتجاوز المتبقي من أمر التصنيع (${remaining}).`});
  }
  if (String(wo.due_date) < today()) warnings.push({code: "PAST_DUE", label: `موعد أمر التصنيع فات: ${wo.due_date}.`});
  if (wo.erp_status && !["released", "firmed", "approved"].includes(wo.erp_status)) {
    blockers.push({code: "ERP_STATUS", label: `حالة أمر ERP (${wo.erp_status}) لا تسمح بالتشغيل.`});
  }

  const maintenance = one(db, `SELECT m.* FROM maintenance_orders m JOIN equipment e ON e.id=m.equipment_id
    JOIN machines mc ON mc.id=e.machine_id WHERE mc.line_id=? AND m.status='open' AND m.kind='corrective' LIMIT 1`, line.id);
  if (maintenance) warnings.push({code: "OPEN_BREAKDOWN", label: `أمر إصلاح مفتوح للمعدة: ${maintenance.code}.`});

  const components = version ? standardComponents(db, version.id, today()).components : [];
  const materials = components.map(component => {
    const stdQty = component.qtyPerUnit * (1 + component.wastePct / 100) * Number(plannedQty);
    const available = Number(one(db, `SELECT COALESCE(SUM(qty_on_hand),0) AS qty FROM lots
      WHERE item_id=? AND qty_on_hand>0 AND (expiry IS NULL OR expiry>=?)`, component.itemId, today())?.qty ?? 0);
    const shortage = Math.max(0, stdQty - available);
    if (shortage > 0.001) {
      blockers.push({
        code: "MATERIAL_SHORTAGE",
        label: `نقص ${component.name}: مطلوب ${round(stdQty)} ${component.uom}، متاح ${round(available)}.`,
        itemId: component.itemId, required: round(stdQty), available: round(available), shortage: round(shortage),
      });
    }
    const item = one(db, "SELECT category, shelf_life_days FROM items WHERE id=?", component.itemId);
    return {...component, required: round(stdQty), available: round(available),
      category: item?.category, shelfLifeDays: item?.shelf_life_days ?? null};
  });

  return {
    workOrder: wo, line, shift, recipeVersion: version, materials, blockers, warnings,
    ready: blockers.length === 0, remaining: round(remaining), plannedQty: Number(plannedQty),
  };
}

function round(value, digits = 3) {
  return Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;
}

function nextBatchCode(db, line, day) {
  const prefix = `B-${line.code.replace(/^L-?/, "").slice(0, 4)}-${String(day).replace(/-/g, "")}`;
  const rows = many(db, "SELECT code FROM batches WHERE code LIKE ?", `${prefix}-%`);
  // Use the highest suffix, not the row count: seeded/imported codes may have gaps.
  const next = rows.reduce((max, row) => Math.max(max, Number(row.code.slice(prefix.length + 1)) || 0), 0) + 1;
  return `${prefix}-${String(next).padStart(3, "0")}`;
}

export function createBatch(db, {workOrderId, lineId, shiftId, recipeVersionId, plannedQty, note, user, overrideReason, requestId}) {
  const wo = lineOfWorkOrder(db, workOrderId);
  if (!wo) throw notFound("أمر التصنيع غير موجود.");
  const line = one(db, "SELECT * FROM lines WHERE id=?", lineId ?? wo.line_id);
  assertLineScope(db, user, line.id, {siteId: line.site_id});
  const qty = number(plannedQty, "الكمية المخططة", {min: 1, max: 1e9});
  const version = recipeVersionId
    ? one(db, "SELECT * FROM recipe_versions WHERE id=?", recipeVersionId)
    : currentRecipeVersion(db, wo.recipe_id);
  if (!version) throw bad("لا توجد نسخة وصفة معتمدة لهذا الأمر. استورد الوصفة أولًا.");
  if (version.status !== "approved") throw bad("لا يمكن التشغيل بنسخة وصفة غير معتمدة.");
  if (version.recipe_id !== wo.recipe_id) throw bad("نسخة الوصفة لا تنتمي إلى وصفة أمر التصنيع.");
  const shift = shiftId ? one(db, "SELECT * FROM shifts WHERE id=?", shiftId)
    : shiftAt(many(db, "SELECT * FROM shifts WHERE site_id=?", line.site_id), nowIso());
  if (!shift) throw bad("لا توجد وردية تغطي وقت التشغيل.");

  const check = readiness(db, {workOrderId, plannedQty: qty, lineId: line.id, shiftId: shift.id, recipeVersionId: version.id});
  if (!check.ready) {
    const recoverable = check.blockers.every(blocker => ["MATERIAL_SHORTAGE", "OPEN_BREAKDOWN", "PAST_DUE"].includes(blocker.code));
    if (!overrideReason || !recoverable) {
      throw new HttpError(409, "NOT_READY", "الدفعة غير جاهزة للتشغيل.", {blockers: check.blockers, warnings: check.warnings});
    }
    auditReason(overrideReason, "سبب تجاوز الجاهزية");
  }

  const day = today();
  const batch = {
    id: randomUUID(), code: nextBatchCode(db, line, day), site_id: line.site_id, line_id: line.id,
    shift_id: shift.id, work_order_id: wo.id, recipe_version_id: version.id, status: "prepared",
    planned_qty: qty, units_per_carton: Number(version.units_per_carton), version: 1,
    note: note ?? null, created_at: nowIso(), created_by: user.id,
  };
  insert(db, "batches", batch);
  audit(db, {user, action: "batch.create", entity: "batch", entityId: batch.id,
    detail: {code: batch.code, workOrder: wo.code, recipeVersion: version.version, plannedQty: qty,
      overrideReason: overrideReason ?? null, readiness: check.blockers}, requestId});
  writeCost(db, batch.id, user);
  return getBatch(db, batch.id, user);
}

export function getBatch(db, id, user) {
  const batch = one(db, `SELECT b.*, l.code AS line_code, l.name AS line_name, l.site_id AS line_site,
      s.code AS shift_code, s.name AS shift_name, wo.code AS work_order_code, wo.due_date, wo.qty_planned,
      wo.erp_status, wo.erp_ref, wo.customer_id, wo.item_id, i.code AS item_code, i.name AS item_name, i.uom AS item_uom,
      rv.version AS recipe_version, rv.units_per_carton, rv.approved_at AS recipe_approved_at,
      r.code AS recipe_code, r.name AS recipe_name
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN shifts s ON s.id=b.shift_id
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    JOIN recipe_versions rv ON rv.id=b.recipe_version_id JOIN recipes r ON r.id=rv.recipe_id
    WHERE b.id=?`, id);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  if (user) assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  const materials = many(db, `SELECT bm.*, i.code AS item_code, i.name AS item_name, l.lot_code, l.expiry
    FROM batch_materials bm JOIN items i ON i.id=bm.item_id LEFT JOIN lots l ON l.id=bm.lot_id
    WHERE bm.batch_id=? ORDER BY bm.occurred_at, bm.rowid`, id);
  const outputs = many(db, `SELECT o.*, st.name AS stage_name FROM batch_outputs o
    LEFT JOIN stages st ON st.id=o.stage_id WHERE o.batch_id=? ORDER BY o.occurred_at, o.rowid`, id);
  const downtime = many(db, `SELECT d.*, m.name AS machine_name, st.name AS stage_name
    FROM batch_downtime d LEFT JOIN machines m ON m.id=d.machine_id LEFT JOIN stages st ON st.id=d.stage_id
    WHERE d.batch_id=? ORDER BY d.started_at`, id);
  const checks = many(db, `SELECT q.*, st.name AS stage_name FROM quality_checks q
    LEFT JOIN stages st ON st.id=q.stage_id WHERE q.batch_id=? ORDER BY q.checked_at`, id);
  const holds = many(db, "SELECT * FROM batch_holds WHERE batch_id=? ORDER BY held_at DESC", id);
  const costs = latestCost(db, id);
  const links = many(db, `SELECT rl.*, fb.code AS from_code, tb.code AS to_code FROM reprocessing_links rl
    JOIN batches fb ON fb.id=rl.from_batch_id JOIN batches tb ON tb.id=rl.to_batch_id
    WHERE rl.from_batch_id=? OR rl.to_batch_id=?`, id, id);
  const totals = outputTotals(db, id);
  const activeHold = holds.filter(hold => hold.status === "held").reduce((sum, hold) => sum + Number(hold.qty), 0);
  return {
    ...batch, materials, outputs, downtime, checks, holds, cost: costs, reworkLinks: links,
    totals, activeHoldQty: activeHold, held: activeHold > 0,
    trace: {recipeVersion: batch.recipe_version, recipeApprovedAt: batch.recipe_approved_at,
      traceLevel: materials.some(row => row.trace_level === "lot") ? "lot" : "batch"},
  };
}

export function outputTotals(db, batchId) {
  const rows = many(db, "SELECT kind, COALESCE(SUM(qty),0) AS qty, COALESCE(SUM(cartons),0) AS cartons FROM batch_outputs WHERE batch_id=? GROUP BY kind", batchId);
  const totals = Object.fromEntries(OUTPUT_KINDS.map(kind => [kind, 0]));
  for (const row of rows) totals[row.kind] = Number(row.qty);
  return totals;
}

export function listBatches(db, {lineId, status, from, to, user} = {}) {
  const clauses = [];
  const params = [];
  if (lineId) { clauses.push("b.line_id=?"); params.push(lineId); }
  if (status) { clauses.push("b.status=?"); params.push(status); }
  if (from) { clauses.push("substr(b.created_at,1,10)>=?"); params.push(from); }
  if (to) { clauses.push("substr(b.created_at,1,10)<=?"); params.push(to); }
  if (user && !["executive", "admin"].includes(user.role)) {
    const scope = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
    if (scope.length) {
      clauses.push(`b.line_id IN (${scope.map(() => "?").join(",")})`);
      params.push(...scope);
    }
  }
  return many(db, `SELECT b.*, l.code AS line_code, l.name AS line_name, i.code AS item_code, i.name AS item_name,
      wo.code AS work_order_code, wo.due_date,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='good') AS good_qty,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='reserved') AS reserved_qty,
      (SELECT COUNT(*) FROM batch_holds h WHERE h.batch_id=b.id AND h.status='held') AS open_holds,
      (SELECT cost_per_carton FROM batch_costs c WHERE c.batch_id=b.id ORDER BY version DESC LIMIT 1) AS cost_per_carton
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id
    ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
    ORDER BY b.created_at DESC LIMIT 200`, ...params);
}

const TRANSITIONS = {
  start: {from: ["prepared"], to: "running", permission: "batch.execute"},
  pause: {from: ["running"], to: "paused", permission: "batch.execute"},
  resume: {from: ["paused"], to: "running", permission: "batch.execute"},
  finish: {from: ["running", "paused"], to: "finished", permission: "batch.finish"},
  review: {from: ["finished"], to: "reviewed", permission: "batch.finish"},
  close: {from: ["reviewed"], to: "closed", permission: "batch.close"},
  reopen: {from: ["finished", "reviewed"], to: "running", permission: "batch.close"},
};

export function transitionBatch(db, {id, action, expectedVersion, note, evidence, user, requestId}) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, l.code AS line_code FROM batches b
    JOIN lines l ON l.id=b.line_id WHERE b.id=?`, id);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  const spec = TRANSITIONS[action];
  if (!spec) throw bad("إجراء حالة غير معروف.");
  if (!can(user, spec.permission)) throw forbidden("هذا الانتقال يحتاج صلاحية أعلى.");
  if (!spec.from.includes(batch.status)) throw conflict(`لا يمكن ${action === "start" ? "بدء" : action} دفعة في حالة ${batch.status}.`);
  if (expectedVersion !== undefined && Number(expectedVersion) !== Number(batch.version)) {
    throw conflict("تغيّرت الدفعة من حساب آخر. أعد تحميلها قبل الإرسال.", {currentVersion: batch.version});
  }
  if (action === "start") {
    const check = readiness(db, {
      workOrderId: batch.work_order_id, plannedQty: batch.planned_qty, lineId: batch.line_id,
      shiftId: batch.shift_id, recipeVersionId: batch.recipe_version_id, excludeBatchId: batch.id,
    });
    if (!check.ready) {
      const recoverable = check.blockers.every(blocker => ["MATERIAL_SHORTAGE", "OPEN_BREAKDOWN", "PAST_DUE"].includes(blocker.code));
      if (!note || !recoverable) {
        throw new HttpError(409, "NOT_READY", "لا يمكن بدء دفعة غير جاهزة.", {blockers: check.blockers});
      }
      auditReason(note, "سبب تجاوز جاهزية البدء");
    }
  }
  if (action === "close") {
    ccpGate(db, batch.id);
    assertCloseable(db, batch, note);
  }

  const patch = {status: spec.to, version: Number(batch.version) + 1};
  const at = nowIso();
  if (action === "start") patch.started_at = batch.started_at ?? at;
  if (action === "finish") patch.ended_at = at;
  if (action === "review") patch.reviewed_at = at;
  if (action === "close") { patch.closed_at = at; patch.closed_by = user.id; }
  if (action === "reopen") { patch.closed_at = null; patch.reviewed_at = null; patch.ended_at = null; }
  if (note) patch.note = note;
  update(db, "batches", id, patch);
  audit(db, {user, action: `batch.${action}`, entity: "batch", entityId: id,
    detail: {code: batch.code, from: batch.status, to: spec.to, note: note ?? null, evidence: evidence ?? null}, requestId});

  if (["finish", "review", "close", "reopen"].includes(action)) writeCost(db, id, user, {reason: note});
  return getBatch(db, id, user);
}

function assertCloseable(db, batch, note) {
  const totals = outputTotals(db, batch.id);
  const consumed = count(db, "SELECT COUNT(*) AS n FROM batch_materials WHERE batch_id=? AND kind='consume'", batch.id);
  const problems = [];
  if (!consumed) problems.push("لا توجد مواد مستهلكة مسجلة.");
  if ((totals.good + totals.reserved) <= 0) problems.push("لا يوجد إنتاج مطابق أو محجوز.");
  const openDowntime = count(db, "SELECT COUNT(*) AS n FROM batch_downtime WHERE batch_id=? AND (ended_at IS NULL OR ended_at='')", batch.id);
  if (openDowntime) problems.push("توجد توقفات غير مغلقة.");
  const openHolds = one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM batch_holds WHERE batch_id=? AND status='held'", batch.id);
  if (Number(openHolds.qty) > 0) problems.push(`توجد كمية محجوزة (${openHolds.qty}) تحتاج إفراجًا أو استثناءً موثقًا.`);
  const pendingSpecs = count(db, `SELECT COUNT(*) AS n FROM quality_checks q
    WHERE q.batch_id=? AND q.result='fail' AND NOT EXISTS (
      SELECT 1 FROM quality_checks later WHERE later.batch_id=q.batch_id
      AND later.parameter=q.parameter AND later.result='pass' AND later.checked_at>q.checked_at)`, batch.id);
  if (pendingSpecs) problems.push("يوجد فحص جودة فاشل بلا إعادة فحص ناجحة أو معالجة موثقة.");
  const cost = latestCost(db, batch.id) ?? computeBatchCost(db, batch.id, {persist: false});
  if (cost.status === "pending_approval") problems.push(cost.reason);

  if (problems.length) throw new HttpError(409, "NOT_CLOSEABLE", "لا يمكن الإقفال التشغيلي قبل استكمال السجلات.", {problems});

  const costVariance = Number(cost.varianceTotal ?? cost.variance_total ?? 0);
  const costStandard = Number(cost.standardTotal ?? cost.standard_total ?? 0);
  const materiality = Math.abs(costVariance) / Math.max(1, costStandard) * 100;
  if (materiality > MATERIALITY_PCT && (!note || note.trim().length < 12)) {
    throw new HttpError(409, "VARIANCE_REVIEW", `فرق التكلفة ${round(materiality, 2)}% يتجاوز حد الأهمية (${MATERIALITY_PCT}%). وثّق الاستثناء وسببه قبل الإقفال.`, {
      variancePct: round(materiality, 2), varianceTotal: costVariance,
    });
  }
}

export function writeCost(db, batchId, user, extra = {}) {
  const cost = computeBatchCost(db, batchId, {computedBy: user?.id ?? null, ...extra});
  audit(db, {user, action: "cost.compute", entity: "batch", entityId: batchId,
    detail: {version: cost.version, status: cost.status, total: cost.totalCost, cartons: cost.cartons,
      costPerCarton: cost.costPerCarton, variance: cost.varianceTotal}});
  return cost;
}

function itemUom(db, itemId) {
  return one(db, "SELECT uom FROM items WHERE id=?", itemId)?.uom;
}

function convertQty(db, itemId, qty, fromUom) {
  const target = itemUom(db, itemId);
  if (!target || fromUom === target) return qty;
  const rule = one(db, "SELECT factor FROM uom_conversions WHERE item_id=? AND from_uom=? AND to_uom=?", itemId, fromUom, target);
  if (!rule) throw bad(`لا يوجد تحويل وحدة من ${fromUom} إلى ${target} لهذه المادة.`);
  return qty * Number(rule.factor);
}

export function recordMaterial(db, {batchId, itemId, lotId, lotCode, stageId, kind, qty, uom, occurredAt, scannedCode, user, requestId, clientEventId}) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site FROM batches b JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  oneOf(kind, "نوع حركة المادة", MATERIAL_KINDS);
  const amount = number(qty, "الكمية", {min: 0.0001, max: 1e9});
  const item = one(db, "SELECT * FROM items WHERE id=?", itemId);
  if (!item) throw bad("المادة غير موجودة.");
  const effectiveUom = uom ?? item.uom;
  const normalizedQty = convertQty(db, itemId, amount, effectiveUom);
  const closed = ["closed"].includes(batch.status);
  if (closed) throw conflict("الدفعة مقفلة؛ استخدم مسار التصحيح الموثق.");
  if (["issue", "consume"].includes(kind)) {
    const hold = one(db, "SELECT * FROM batch_holds WHERE batch_id=? AND status='held' LIMIT 1", batchId);
    if (hold) {
      throw new HttpError(423, "BATCH_HELD", "الدفعة محجوزة من الجودة ولا يمكن صرف مواد أو استهلاكها قبل الإفراج.", {holdId: hold.id});
    }
  }
  const lot = lotId ? one(db, "SELECT * FROM lots WHERE id=?", lotId)
    : lotCode ? one(db, "SELECT * FROM lots WHERE lot_code=? AND item_id=?", lotCode, itemId) : null;
  if (["issue", "consume"].includes(kind) && !lot) throw bad("تشغيلة المادة مطلوبة لصرف أو استهلاك المواد.");
  if (lot && lot.item_id !== itemId) throw bad("تشغيلة المادة لا تنتمي إلى الصنف المحدد.");
  const at = occurredAt ? new Date(occurredAt).toISOString() : nowIso();

  if (["issue", "consume"].includes(kind) && lot) {
    const usage = one(db, `SELECT
        COALESCE(SUM(CASE WHEN kind='issue' THEN qty ELSE 0 END),0) AS issued,
        COALESCE(SUM(CASE WHEN kind='consume' THEN qty ELSE 0 END),0) AS consumed,
        COALESCE(SUM(CASE WHEN kind='return' THEN qty ELSE 0 END),0) AS returned
      FROM batch_materials WHERE batch_id=? AND item_id=? AND lot_id=?`, batchId, itemId, lot.id);
    const available = Number(usage.issued) - Number(usage.consumed) - Number(usage.returned);
    if (kind === "consume" && normalizedQty > available + 0.0001) {
      throw conflict(`الاستهلاك يتجاوز الكمية المصروفة لهذه التشغيلة (المتاح ${round(available)}).`);
    }
  }

  const id = randomUUID();
  insert(db, "batch_materials", {
    id, batch_id: batchId, item_id: itemId, lot_id: lot?.id ?? null, stage_id: stageId ?? null,
    kind, qty: normalizedQty, uom: item.uom, unit_cost: lot?.unit_cost ?? null,
    occurred_at: at, received_at: nowIso(), scanned_code: scannedCode ?? null,
    trace_level: lot ? "lot" : "batch", recorded_by: user.id, client_event_id: clientEventId ?? null,
  });
  if (lot) {
    const delta = kind === "issue" ? -normalizedQty : kind === "return" ? normalizedQty : 0;
    if (delta !== 0) {
      if (delta < 0 && Number(lot.qty_on_hand) < normalizedQty - 0.0001) {
        throw conflict(`رصيد التشغيلة ${lot.lot_code} غير كافٍ (${lot.qty_on_hand}).`);
      }
      db.prepare("UPDATE lots SET qty_on_hand=qty_on_hand+? WHERE id=?").run(delta, lot.id);
      insert(db, "stock_movements", {
        id: randomUUID(), lot_id: lot.id, batch_id: batchId, kind, qty: delta, uom: item.uom,
        occurred_at: at, source: "bakerypulse", note: `الدفعة ${batch.code}`,
      });
    }
  }
  audit(db, {user, action: `material.${kind}`, entity: "batch", entityId: batchId,
    detail: {item: item.code, lot: lot?.lot_code ?? null, qty: normalizedQty, uom: item.uom,
      scanned: scannedCode ?? null, occurredAt: at}, requestId});
  return {id, batchId, qty: normalizedQty, uom: item.uom, kind, lot: lot?.lot_code ?? null};
}

export function recordOutput(db, {batchId, stageId, kind, qty, reasonCode, traceLevel, occurredAt, cartons, user, requestId, clientEventId}) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, l.code AS line_code FROM batches b
    JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  oneOf(kind, "نوع الإنتاج", OUTPUT_KINDS);
  if (batch.status === "closed") throw conflict("الدفعة مقفلة؛ استخدم مسار التصحيح الموثق.");
  const amount = number(qty, "الكمية", {min: 0.0001, max: 1e9});
  if (["waste", "breakage", "rework"].includes(kind) && !reasonCode) throw bad("سبب الهدر أو إعادة التشغيل مطلوب.");
  const at = occurredAt ? new Date(occurredAt).toISOString() : nowIso();
  const computedCartons = cartons !== undefined && cartons !== null && cartons !== ""
    ? number(cartons, "الكرتونات", {min: 0})
    : ["good"].includes(kind) ? amount / Number(batch.units_per_carton) : 0;
  const id = randomUUID();
  insert(db, "batch_outputs", {
    id, batch_id: batchId, stage_id: stageId ?? null, kind, qty: amount, uom: "piece",
    cartons: computedCartons, reason_code: reasonCode ?? null,
    trace_level: traceLevel ?? "batch", occurred_at: at, recorded_by: user.id,
    client_event_id: clientEventId ?? null,
  });
  audit(db, {user, action: `output.${kind}`, entity: "batch", entityId: batchId,
    detail: {qty: amount, cartons: computedCartons, reason: reasonCode ?? null, stageId: stageId ?? null}, requestId});
  return {id, batchId, kind, qty: amount, cartons: computedCartons};
}

export function recordDowntime(db, {batchId, machineId, stageId, reasonCode, startedAt, endedAt, user, requestId, maintenanceOrderId, clientEventId}) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site, l.id AS line_id FROM batches b
    JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  const start = new Date(startedAt).toISOString();
  const end = endedAt ? new Date(endedAt).toISOString() : nowIso();
  if (Date.parse(end) < Date.parse(start)) throw bad("نهاية التوقف قبل بدايته.");
  if (machineId) {
    const machine = one(db, "SELECT * FROM machines WHERE id=?", machineId);
    if (!machine || machine.line_id !== batch.line_id) throw bad("الماكينة لا تنتمي إلى خط الدفعة.");
  }
  const minutes = minutesBetween(start, end);
  const id = randomUUID();
  insert(db, "batch_downtime", {
    id, batch_id: batchId, machine_id: machineId ?? null, stage_id: stageId ?? null,
    reason_code: text(reasonCode, "سبب التوقف", {max: 120}), started_at: start, ended_at: end,
    minutes, maintenance_order_id: maintenanceOrderId ?? null, recorded_by: user.id,
    client_event_id: clientEventId ?? null,
  });
  audit(db, {user, action: "downtime.record", entity: "batch", entityId: batchId,
    detail: {machineId, reason: reasonCode, minutes}, requestId});
  return {id, minutes, startedAt: start, endedAt: end};
}

export function recordCorrection(db, {batchId, target, qtyDelta, reason, stageId, user, requestId}) {
  const batch = one(db, `SELECT b.*, l.site_id AS line_site FROM batches b JOIN lines l ON l.id=b.line_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  assertLineScope(db, user, batch.line_id, {siteId: batch.line_site});
  const delta = number(qtyDelta, "فرق التصحيح", {min: -1e9, max: 1e9});
  if (delta === 0) throw bad("فرق التصحيح لا يكون صفرًا.");
  const why = auditReason(reason, "سبب التصحيح");
  if (batch.status === "closed" && !["finance", "executive", "admin"].includes(user.role)) {
    throw forbidden("تصحيح دفعة مقفلة من صلاحية المالية أو الإدارة.");
  }
  if (target === "output") {
    const totals = outputTotals(db, batchId);
    if ((totals.good + delta) < 0) throw conflict("التصحيح يجعل الكمية المطابقة سالبة.");
    const id = randomUUID();
    insert(db, "batch_outputs", {
      id, batch_id: batchId, stage_id: stageId ?? null, kind: "good", qty: delta, uom: "piece",
      cartons: delta / Number(batch.units_per_carton), reason_code: "correction",
      trace_level: "batch", occurred_at: nowIso(), recorded_by: user.id,
    });
    audit(db, {user, action: "batch.correction.output", entity: "batch", entityId: batchId,
      detail: {delta, reason: why, previousGood: totals.good}, requestId});
  } else if (target === "material") {
    throw bad("استخدم تسجيل تشغيلة مادة عكسية أو إعادة معالجة بدل تصحيح المخزون مباشرة.");
  } else {
    throw bad("هدف التصحيح غير معروف.");
  }
  writeCost(db, batchId, user, {reason: why});
  if (batch.status === "closed") {
    db.prepare("UPDATE erp_submissions SET status='needs_reconciliation', updated_at=? WHERE batch_id=? AND status='accepted'")
      .run(nowIso(), batchId);
  }
  return getBatch(db, batchId, user);
}

export function recordReprocess(db, {fromBatchId, toBatchId, qty, user, requestId}) {
  const source = one(db, `SELECT b.*, l.site_id AS line_site, l.id AS line_id FROM batches b
    JOIN lines l ON l.id=b.line_id WHERE b.id=?`, fromBatchId);
  const target = toBatchId ? one(db, "SELECT * FROM batches WHERE id=?", toBatchId) : null;
  if (!source) throw notFound("الدفعة الأصلية غير موجودة.");
  if (!target) throw notFound("الدفعة المستقبلة غير موجودة.");
  if (target.id === source.id) throw bad("لا يمكن إعادة معالجة الدفعة إلى نفسها.");
  assertLineScope(db, user, source.line_id, {siteId: source.line_site});
    assertLineScope(db, user, target.line_id, {siteId: target.site_id});
  ccpGate(db, source.id);
  const amount = number(qty, "الكمية المعاد تشغيلها", {min: 0.0001});
  const totals = outputTotals(db, source.id);
  const used = Number(one(db, "SELECT COALESCE(SUM(qty),0) AS qty FROM reprocessing_links WHERE from_batch_id=?", source.id)?.qty ?? 0);
  if (amount > totals.rework - used + 0.0001) {
    throw conflict(`الكمية المعاد تشغيلها تتجاوز المتاح (${round(totals.rework - used)}).`);
  }
  // The batch cost created at preparation has zero matched units; recompute it from
  // the recorded output and material runs before carrying a per-unit cost.
  writeCost(db, source.id, user);
  const sourceCost = latestCost(db, source.id);
  const perUnit = sourceCost?.detail?.standardMaterialPerUnit ?? 0;
  const carried = amount * Number(perUnit);
  insert(db, "reprocessing_links", {
    id: randomUUID(), from_batch_id: source.id, to_batch_id: target.id, qty: amount,
    cost_carried: carried, created_at: nowIso(), created_by: user.id,
  });
  insert(db, "batch_outputs", {
    id: randomUUID(), batch_id: target.id, stage_id: null, kind: "rework", qty: amount, uom: "piece",
    cartons: 0, reason_code: "reprocessed", trace_level: "batch", occurred_at: nowIso(),
    recorded_by: user.id,
  });
  audit(db, {user, action: "batch.reprocess", entity: "batch", entityId: source.id,
    detail: {toBatch: target.code, qty: amount, costCarried: carried}, requestId});
  writeCost(db, source.id, user);
  writeCost(db, target.id, user);
  return {source: source.code, target: target.code, qty: amount, carriedCost: carried};
}

export function traceForward(db, lotCode, user) {
  const lot = one(db, `SELECT l.*, i.code AS item_code, i.name AS item_name, s.code AS supplier_code, s.name AS supplier_name
    FROM lots l JOIN items i ON i.id=l.item_id LEFT JOIN suppliers s ON s.id=l.supplier_id WHERE l.lot_code=?`, lotCode);
  if (!lot) throw notFound("تشغيلة المادة غير موجودة.");
  const batches = many(db, `SELECT DISTINCT b.code AS batch_code, b.id AS batch_id, b.status, b.created_at,
      wo.code AS work_order_code, wo.customer_id, i.name AS product_name,
      (SELECT COALESCE(SUM(qty),0) FROM batch_outputs o WHERE o.batch_id=b.id AND o.kind='good') AS good_qty
    FROM batch_materials bm JOIN batches b ON b.id=bm.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
    JOIN items i ON i.id=wo.item_id WHERE bm.lot_id=?`, lot.id);
  const deliveries = many(db, `SELECT es.id, es.erp_doc_ref, es.status, es.accepted_at, es.batch_id,
      json_extract(es.payload,'$.customerCode') AS customer_code
    FROM erp_submissions es JOIN batch_materials bm ON bm.batch_id=es.batch_id
    WHERE bm.lot_id=? AND es.kind='actual_production' GROUP BY es.id`, lot.id);
  const checks = many(db, `SELECT q.*, b.code AS batch_code FROM quality_checks q JOIN batches b ON b.id=q.batch_id
    JOIN batch_materials bm ON bm.batch_id=b.id WHERE bm.lot_id=? GROUP BY q.id`, lot.id);
  const receipt = one(db, `SELECT sd.*, s.name AS supplier_name FROM supplier_deliveries sd
    JOIN suppliers s ON s.id=sd.supplier_id WHERE sd.item_id=? AND sd.document=?`, lot.item_id, lot.po_ref ?? "");
  return {lot, batches, deliveries, checks, receipt: receipt ?? null};
}

export function traceBackward(db, code, user) {
  const clean = String(code ?? "").trim();
  if (!clean) throw bad("أدخل رمز دفعة أو كرتونة أو تشغيلة.");
  const batch = one(db, `SELECT b.*, i.name AS item_name, wo.code AS work_order_code FROM batches b
    JOIN work_orders wo ON wo.id=b.work_order_id JOIN items i ON i.id=wo.item_id
    WHERE b.code=? OR b.id=?`, clean, clean)
    ?? one(db, `SELECT b.*, i.name AS item_name, wo.code AS work_order_code FROM batch_outputs o
      JOIN batches b ON b.id=o.batch_id JOIN work_orders wo ON wo.id=b.work_order_id
      JOIN items i ON i.id=wo.item_id WHERE o.id=? LIMIT 1`, clean);
  if (!batch) throw notFound("لا توجد دفعة مرتبطة بهذا الرمز.");
  if (user) assertLineScope(db, user, batch.line_id, {});
  const materials = many(db, `SELECT bm.item_id, bm.lot_id, SUM(bm.qty) AS qty, i.code AS item_code, i.name AS material,
      l.lot_code, l.expiry, l.received_at, s.name AS supplier_name, s.code AS supplier_code
    FROM batch_materials bm JOIN items i ON i.id=bm.item_id LEFT JOIN lots l ON l.id=bm.lot_id
    LEFT JOIN suppliers s ON s.id=l.supplier_id WHERE bm.batch_id=? AND bm.kind='consume'
    GROUP BY bm.item_id, bm.lot_id`, batch.id);
  const checks = many(db, "SELECT * FROM quality_checks WHERE batch_id=? ORDER BY checked_at", batch.id);
  const holds = many(db, "SELECT * FROM batch_holds WHERE batch_id=?", batch.id);
  const deliveries = many(db, `SELECT id, erp_doc_ref, status, accepted_at, payload FROM erp_submissions
    WHERE batch_id=? AND kind='actual_production'`, batch.id).map(row => ({...row, payload: parse(row.payload, {})}));
  const receipts = materials.filter(row => row.lot_code).map(row => {
    const lot = one(db, "SELECT * FROM lots WHERE lot_code=?", row.lot_code);
    const delivery = one(db, `SELECT sd.*, s.name AS supplier_name FROM supplier_deliveries sd
      JOIN suppliers s ON s.id=sd.supplier_id WHERE sd.item_id=? AND sd.received_at IS NOT NULL
      ORDER BY sd.received_at DESC LIMIT 1`, row.item_id);
    return {lot: row.lot_code, expiry: lot?.expiry ?? null, supplier: row.supplier_name ?? null,
      delivery: delivery ?? null};
  });
  return {batch, materials, checks, holds, deliveries, receipts};
}

export function listWorkOrders(db, {from, to, user} = {}) {
  const clauses = [];
  const params = [];
  if (from) { clauses.push("wo.due_date>=?"); params.push(from); }
  if (to) { clauses.push("wo.due_date<=?"); params.push(to); }
  if (user && !["executive", "admin"].includes(user.role)) {
    const scope = many(db, "SELECT line_id FROM user_line_scopes WHERE user_id=?", user.id).map(row => row.line_id);
    if (scope.length) {
      clauses.push(`wo.line_id IN (${scope.map(() => "?").join(",")})`);
      params.push(...scope);
    }
  }
  return many(db, `SELECT wo.*, l.code AS line_code, l.name AS line_name, i.name AS item_name, i.code AS item_code,
      p.code AS plan_code, p.plan_date,
      (SELECT COALESCE(SUM(b.planned_qty),0) FROM batches b WHERE b.work_order_id=wo.id) AS batched_qty,
      (SELECT COUNT(*) FROM batches b WHERE b.work_order_id=wo.id) AS batch_count
    FROM work_orders wo JOIN lines l ON l.id=wo.line_id JOIN items i ON i.id=wo.item_id
    LEFT JOIN production_plans p ON p.id=wo.plan_id
    ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
    ORDER BY wo.due_date, wo.code`, ...params);
}
