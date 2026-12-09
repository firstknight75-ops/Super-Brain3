import {createServer} from "node:http";
import {readFile, stat} from "node:fs/promises";
import {extname, join, normalize, resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {openDb, one, many, count, getMeta, parse} from "./db.mjs";
import {config} from "./config.mjs";
import {authenticate, audit, createUser, listUsers, login, logout, requirePermission,
  can, assertLineScope, ROLE_LABELS, PERMISSION_LABELS, userView,
  isLoginLocked, failedLoginDelayMs, invalidateUserSessions} from "./lib/auth.mjs";
import {HttpError, forbidden, notFound, bad} from "./lib/errors.mjs";
import {nowIso, today, addDays} from "./lib/time.mjs";
import {seed} from "./seed.mjs";
import {createBatch, getBatch, listBatches, listWorkOrders, readiness, recordCorrection, recordDowntime,
  recordMaterial, recordOutput, recordReprocess, traceBackward, traceForward, transitionBatch, writeCost,
  currentRecipeVersion} from "./services/execution.mjs";
import {qualityDashboard, recordCheck, placeHold, releaseHold, openRecall, recallDetail,
  recordRecallRecovery, closeRecall, allergies, requireCheckedBeforeRelease, specsFor} from "./services/quality.mjs";
import {ccpMonitor, plansFor, recordCcpCheck, verifyCcpCheck, requireCcpClear, evaluatePendingCcp, resolveCcp} from "./services/ccp.mjs";
import {resolveScan, createCarton, linkCartonShipment, cartonTrace} from "./services/trace-scan.mjs";
import {inventoryView, suppliersScorecard, substitutes, shortageImpact, maintenanceView,
  createMaintenanceOrder, closeMaintenanceOrder, energyView, recordEnergy} from "./services/warehouse.mjs";
import {latestCost, verifyCost} from "./lib/costing.mjs";
import {reconciliation, listSubmissions, retrySubmission, submitActual, syncHold, erpAdapter} from "./services/erp.mjs";
import {IMPORT_KINDS, prepare, commit, importHistory} from "./services/importer.mjs";
import {runManufacturingScenario, detectBatchDeviations, flushOutbox, getCase, health as brainHealth, impactPreview,
  listCases, linkCase, syncCase, command as brainCommand, configured as brainConfigured, caseAuditTrail, factoryData, factoryShift, factoryOperation} from "./services/brain.mjs";
import {scenarioFacts, storeScenarioRow} from "./services/scenarios.mjs";
import {strategyView, createObjective, createKeyResult, createInitiative, setAttribution, decisionTrace} from "./services/strategy.mjs";
import {kpis, byLine, pulse, costSummary, profitability, dashboardFilters} from "./services/analytics.mjs";
import {ingestEvents, deviceStatus} from "./services/sync.mjs";
import {splitBatch, mergeBatches, batchLineage} from "./services/batch-links.mjs";
import {recallAcceptanceGate, acceptRecallDrill, issuePassport, passportStatus, publicPassport,
  revokePassport} from "./services/passport.mjs";
import {recordSpcSample, spcChart} from "./services/spc.mjs";
import {designateGolden, goldenView, predictYield} from "./services/golden.mjs";
import {createSalesOrder, recordOrderShipment, setByproductPolicy, commercialProfitability,
  listSalesOrders, purchaseMatching, purchaseDeliveries} from "./services/commercial.mjs";
import {scheduleBoard} from "./services/scheduling.mjs";
import {maintenanceForecast} from "./services/maintenance-forecast.mjs";
import {analyzeImpact, analyzeBatchSizing, analyzeEquipment, listAnalyses, getAnalysis,
  approveAnalysis, verifyAnalysis, impactCandidates, addEquipmentQuote} from "./services/factory-analysis.mjs";
import {createQualityIssue, listQualityIssues, getQualityIssue, approveCorrectiveAction,
  evaluateIssueEffectiveness, reopenQualityIssue, addQualityCost, approveQualityCosts,
  analyzeIssueCost} from "./services/quality-issues.mjs";

const PUBLIC_DIR = resolve(config.root, "public");
const CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2"};

class Router {
  constructor() { this.routes = []; }
  add(method, pattern, permission, handler) {
    this.routes.push({method, parts: pattern.split("/").filter(Boolean), permission, handler});
    return this;
  }
  match(method, pathname) {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let index = 0; index < parts.length; index++) {
        const expected = route.parts[index];
        if (expected.startsWith(":")) params[expected.slice(1)] = decodeURIComponent(parts[index]);
        else if (expected !== parts[index]) { ok = false; break; }
      }
      if (ok) return {route, params};
    }
    return null;
  }
}

function routes() {
  const router = new Router();
  const r = (method, path, permission, handler) => router.add(method, path, permission, handler);

  r("GET", "/api/health", null, () => ({ok: true, at: nowIso(), currency: config.currency, timezone: config.timezone}));

  r("POST", "/api/auth/logout", null, ({db, token}) => { logout(db, token); return {ok: true}; });
  r("GET", "/api/auth/me", null, ({user, db}) => userView(db, {id: user.id, ...user}));

  r("GET", "/api/bootstrap", null, ({db, user}) => ({
    user,
    site: one(db, "SELECT * FROM sites LIMIT 1"),
    lines: many(db, "SELECT * FROM lines ORDER BY code"),
    stages: many(db, "SELECT * FROM stages ORDER BY line_id, seq"),
    shifts: many(db, "SELECT * FROM shifts ORDER BY start_min"),
    shiftPilotLine:config.shiftPilotLine,
    machines: many(db, "SELECT id, line_id, code, name, kind, criticality FROM machines ORDER BY line_id, code"),
    recipes: many(db, `SELECT r.id, r.code, r.name, r.item_id, rv.id AS version_id, rv.version, rv.status,
        rv.units_per_carton, rv.approved_at FROM recipes r LEFT JOIN recipe_versions rv ON rv.recipe_id=r.id
        AND rv.version=(SELECT MAX(version) FROM recipe_versions x WHERE x.recipe_id=r.id)`),
    roles: ROLE_LABELS, permissions: PERMISSION_LABELS,
    importKinds: Object.fromEntries(Object.entries(IMPORT_KINDS).map(([key, value]) => [key,
      {label: value.label, hint: value.hint, fields: value.fields}])),
    integration: {
      erp: {adapter: erpAdapter().name, baseUrlConfigured: false},
      superBrain: brainConfigured(),
      seeded: getMeta(db, "seeded") === "1",
    },
    today: today(),
  }));

  r("GET", "/api/pulse", "batch.read", ({db, user}) => pulse(db, user));
  r("GET", "/api/plan", "plan.read", ({db, user, query}) => {
    const from = query.from ?? addDays(today(), -2);
    const to = query.to ?? addDays(today(), 7);
    const orders = listWorkOrders(db, {from, to, user});
    return {from, to, orders,
      plans: many(db, "SELECT * FROM production_plans WHERE plan_date BETWEEN ? AND ? ORDER BY plan_date", from, to),
      readiness: query.ready === "1" ? orders.map(order => {
        try {
          return {workOrder: order.code, ...readiness(db, {workOrderId: order.id,
            plannedQty: Math.max(1, Number(order.qty_planned) - Number(order.batched_qty))})};
        } catch (error) { return {workOrder: order.code, ready: false, blockers: [{code: "ERROR", label: error.message}]}; }
      }) : undefined};
  });
  r("GET", "/api/work-orders/:id/readiness", "plan.read", ({db, params, query}) => {
    const order = one(db, "SELECT * FROM work_orders WHERE id=?", params.id);
    if (!order) throw notFound("أمر التصنيع غير موجود.");
    return readiness(db, {workOrderId: order.id, plannedQty: Number(query.qty ?? order.qty_planned)});
  });

  r("GET", "/api/batches", "batch.read", ({db, user, query}) =>
    listBatches(db, {lineId: query.lineId, status: query.status, from: query.from, to: query.to, user}));
  r("POST", "/api/batches", "batch.create", ({db, body, user, requestId}) =>
    createBatch(db, {workOrderId: body.workOrderId, lineId: body.lineId, shiftId: body.shiftId,
      recipeVersionId: body.recipeVersionId, plannedQty: body.plannedQty, note: body.note,
      overrideReason: body.overrideReason, user, requestId}));
  r("GET", "/api/batches/:id", "batch.read", ({db, params, user}) => {
    const batch = getBatch(db, params.id, user);
    const deviations = many(db, "SELECT * FROM deviations WHERE batch_id=? ORDER BY created_at DESC", batch.id)
      .map(row => ({...row, case: one(db, "SELECT sb_case_id, stage FROM sb_cases WHERE batch_id=?", batch.id) ?? null}));
    return {...batch, deviations};
  });
  const transitionPermissions = {start: "batch.execute", pause: "batch.execute", resume: "batch.execute",
    finish: "batch.finish", review: "batch.finish", close: "batch.close", reopen: "batch.close"};
  r("POST", "/api/batches/:id/transition", null, ({db, params, body, user, requestId}) => {
    const permission = transitionPermissions[body.action];
    if (!permission) throw bad("إجراء حالة غير معروف.");
    requirePermission(user, permission);
    return transitionBatch(db, {id: params.id, action: body.action, expectedVersion: body.version,
      note: body.note, evidence: body.evidence, user, requestId});
  });
  const materialPermission = {issue: "material.issue", consume: "material.consume", return: "material.return"};
  r("POST", "/api/batches/:id/materials", null, ({db, params, body, user, requestId}) => {
    requirePermission(user, materialPermission[body.kind] ?? "material.consume");
    return recordMaterial(db, {batchId: params.id, itemId: body.itemId, lotId: body.lotId, lotCode: body.lotCode,
      stageId: body.stageId, kind: body.kind, qty: body.qty, uom: body.uom, occurredAt: body.occurredAt,
      scannedCode: body.scannedCode, user, requestId});
  });
  r("POST", "/api/batches/:id/outputs", "output.record", ({db, params, body, user, requestId}) =>
    recordOutput(db, {batchId: params.id, stageId: body.stageId, kind: body.kind, qty: body.qty,
      reasonCode: body.reasonCode, traceLevel: body.traceLevel, occurredAt: body.occurredAt,
      cartons: body.cartons, user, requestId}));
  r("POST", "/api/batches/:id/downtime", "downtime.record", ({db, params, body, user, requestId}) =>
    recordDowntime(db, {batchId: params.id, machineId: body.machineId, stageId: body.stageId,
      reasonCode: body.reasonCode, startedAt: body.startedAt, endedAt: body.endedAt,
      maintenanceOrderId: body.maintenanceOrderId, user, requestId}));
  r("POST", "/api/batches/:id/corrections", null, ({db, params, body, user, requestId}) => {
    // A closed batch is corrected by finance/executive/admin (recordCorrection enforces
    // the same rule); other roles keep the operational close permission.
    if (!["finance", "executive", "admin"].includes(user.role)) requirePermission(user, "batch.close");
    return recordCorrection(db, {batchId: params.id, target: body.target, qtyDelta: body.qtyDelta,
      reason: body.reason, stageId: body.stageId, user, requestId});
  });
  r("POST", "/api/batches/:id/reprocess", "batch.execute", ({db, params, body, user, requestId}) =>
    recordReprocess(db, {fromBatchId: params.id, toBatchId: body.toBatchId, qty: body.qty, user, requestId}));
  r("POST", "/api/batches/:id/split", "batch.create", ({db, params, body, user, requestId}) =>
    splitBatch(db, {batchId: params.id, quantities: body.quantities, reason: body.reason, user, requestId}));
  r("POST", "/api/batches/merge", "batch.create", ({db, body, user, requestId}) =>
    mergeBatches(db, {batchIds: body.batchIds, targetId: body.targetId, reason: body.reason, user, requestId}));
  r("GET", "/api/batches/:id/lineage", "batch.read", ({db, params, user}) => batchLineage(db, params.id, user));
  r("GET", "/api/batches/:id/passport", "batch.read", ({db, params, user}) => passportStatus(db, params.id, user));
  r("POST", "/api/batches/:id/passport", "quality.release", ({db, params, user, requestId}) =>
    issuePassport(db, {batchId: params.id, user, requestId}));
  r("POST", "/api/passports/:id/revoke", "quality.release", ({db, params, body, user, requestId}) =>
    revokePassport(db, {passportId: params.id, reason: body.reason, user, requestId}));
  r("GET", "/api/passport/gate", "batch.read", ({db}) => recallAcceptanceGate(db));
  r("POST", "/api/acceptances/recall", "recall.manage", ({db, body, user, requestId}) =>
    acceptRecallDrill(db, {exerciseId: body.exerciseId, evidence: body.evidence, note: body.note, user, requestId}));
  r("GET", "/api/public/passports/:token", null, ({db, params}) => publicPassport(db, params.token));
  r("GET", "/api/spc", "quality.check", ({db, query}) =>
    spcChart(db, {specId: query.specId, from: query.from, to: query.to}));
  r("POST", "/api/spc/samples", "quality.check", ({db, body, user, requestId}) =>
    recordSpcSample(db, {specId: body.specId, batchId: body.batchId, value: body.value,
      measuredAt: body.measuredAt, clientEventId: body.clientEventId, user, requestId}));
  r("GET", "/api/golden", "batch.read", ({db, query}) => goldenView(db, {itemId: query.itemId}));
  r("POST", "/api/golden", "quality.release", ({db, body, user, requestId}) =>
    designateGolden(db, {batchId: body.batchId, reason: body.reason, user, requestId}));
  r("GET", "/api/golden/predict", "batch.read", ({db, query}) =>
    predictYield(db, {itemId: query.itemId, plannedQty: query.qty, recipeVersionId: query.recipeVersionId}));
  r("GET", "/api/commercial/orders", "cost.read", ({db, query}) =>
    listSalesOrders(db, {status: query.status, customerId: query.customerId}));
  r("POST", "/api/commercial/orders", "commercial.write", ({db, body, user, requestId}) =>
    createSalesOrder(db, {customerId: body.customerId, itemId: body.itemId, qtyOrdered: body.qtyOrdered,
      unitPrice: body.unitPrice, dueDate: body.dueDate, poRef: body.poRef, user, requestId}));
  r("POST", "/api/commercial/orders/:id/shipments", "commercial.write", ({db, params, body, user, requestId}) =>
    recordOrderShipment(db, {orderId: params.id, document: body.document, qty: body.qty,
      shippedAt: body.shippedAt, invoiceDocument: body.invoiceDocument, user, requestId}));
  r("POST", "/api/commercial/byproducts", "commercial.write", ({db, body, user, requestId}) =>
    setByproductPolicy(db, {itemId: body.itemId, creditPerUnit: body.creditPerUnit, unit: body.unit,
      note: body.note, effectiveFrom: body.effectiveFrom, user, requestId}));
  r("GET", "/api/commercial/profitability", "cost.read", ({db, query}) =>
    commercialProfitability(db, {from: query.from, to: query.to}));
  r("GET", "/api/commercial/deliveries", "cost.read", ({db, query}) =>
    purchaseDeliveries(db, {from: query.from, to: query.to}));
  r("GET", "/api/commercial/purchase", "cost.read", ({db, query}) =>
    purchaseMatching(db, {from: query.from, to: query.to}));
  // لا مسار كتابة لأوامر الشراء أو فواتير المورد: ERP يملكها وBakeryPulse يطابقها قراءةً فقط.
  r("GET", "/api/schedule", "plan.read", ({db, query, user}) =>
    scheduleBoard(db, {from: query.from, days: query.days, user}));

  // تحليل المصنع — المحاكاة والمفاضلة داخل Super Brain، والتسجيل والاعتماد هنا.
  r("GET", "/api/analysis/impact/candidates", "decision.read", ({db, query, user}) =>
    impactCandidates(db, {lineId: query.lineId, user}));
  r("POST", "/api/analysis/impact", "decision.read", ({db, body, user, requestId}) =>
    analyzeImpact(db, {lineId: body.lineId, subjectType: body.subjectType, subjectId: body.subjectId,
      input: body.input ?? {}, user, requestId, key: body.key}));
  r("POST", "/api/analysis/batch-sizing", "decision.read", ({db, body, user, requestId}) =>
    analyzeBatchSizing(db, {itemId: body.itemId, lineId: body.lineId, input: body.input ?? {}, user, requestId, key: body.key}));
  r("POST", "/api/analysis/equipment", "decision.read", ({db, body, user, requestId}) =>
    analyzeEquipment(db, {equipmentId: body.equipmentId, input: body.input ?? {}, user, requestId, key: body.key}));
  r("POST", "/api/analysis/equipment/:id/quotes", "maintenance.write", ({db, params, body, user, requestId}) =>
    addEquipmentQuote(db, {equipmentId: params.id, option: body.option, cost: body.cost,
      source: body.source, validUntil: body.validUntil, reliable: body.reliable, note: body.note, user, requestId}));
  r("GET", "/api/analysis", "decision.read", ({db, query}) =>
    listAnalyses(db, {kind: query.kind, limit: Number(query.limit ?? 50)}));
  r("GET", "/api/analysis/:id", "decision.read", ({db, params}) => getAnalysis(db, params.id));
  r("POST", "/api/analysis/:id/approve", "decision.approve", ({db, params, body, user, requestId}) =>
    approveAnalysis(db, {id: params.id, alternativeId: body.alternativeId, objective: body.objective,
      owner: body.owner, measureDue: body.measureDue, note: body.note, sbCaseId: body.sbCaseId,
      maintenanceOrderId: body.maintenanceOrderId, investmentRef: body.investmentRef, user, requestId}));
  r("POST", "/api/analysis/:id/verify", "decision.measure", ({db, params, body, user, requestId}) =>
    verifyAnalysis(db, {id: params.id, actualCost: body.actualCost, actualCostRef: body.actualCostRef,
      note: body.note, user, requestId}));

  r("GET", "/api/quality/issues", "batch.read", ({db, query, user}) =>
    listQualityIssues(db, {status: query.status, limit: Number(query.limit ?? 50),user}));
  r("POST", "/api/quality/issues", "quality.check", ({db, body, user, requestId}) =>
    createQualityIssue(db, {...body, user, requestId}));
  r("GET", "/api/quality/issues/:id", "batch.read", ({db, params, user}) =>
    getQualityIssue(db, params.id, {runAnalyses: true, user}));
  r("POST", "/api/quality/issues/:id/corrective", "quality.check", ({db, params, body, user, requestId}) =>
    approveCorrectiveAction(db, {id: params.id, ...body, user, requestId}));
  r("POST", "/api/quality/issues/:id/effectiveness", "decision.read", ({db, params, body, user, requestId}) =>
    evaluateIssueEffectiveness(db, {id: params.id, reoccurrence: body.reoccurrence, user, requestId}));
  r("POST", "/api/quality/issues/:id/reopen", "quality.check", ({db, params, body, user, requestId}) =>
    reopenQualityIssue(db, {id: params.id, batchId: body.batchId, measureOwner: body.measureOwner,
      note: body.note, user, requestId}));
  r("POST", "/api/quality/issues/:id/costs", "commercial.write", ({db, params, body, user, requestId}) =>
    addQualityCost(db, {issueId: params.id, ...body, user, requestId}));
  r("POST", "/api/quality/issues/:id/costs/approve", "cost.verify", ({db, params, body, user, requestId}) =>
    approveQualityCosts(db, {issueId: params.id, itemIds: body.itemIds, user, requestId}));
  r("POST", "/api/quality/issues/:id/costs/analysis", "cost.read", ({db, params, user, requestId}) =>
    analyzeIssueCost(db, {issueId: params.id, user, requestId}));
  r("GET", "/api/maintenance/forecast", "maintenance.read", ({db, query}) =>
    maintenanceForecast(db, {windowDays: Number(query.days ?? 90)}));
  r("POST", "/api/batches/:id/cost/recompute", "batch.finish", ({db, params, body, user, requestId}) => {
    const cost = writeCost(db, params.id, user, {reason: body.reason});
    return cost;
  });
  r("POST", "/api/batches/:id/cost/verify", "cost.verify", ({db, params, body, user, requestId}) => {
    const row = verifyCost(db, params.id, {user, note: body.note});
    audit(db, {user, action: "cost.verify", entity: "batch", entityId: params.id,
      detail: {version: row.version, note: body.note}, requestId});
    return latestCost(db, params.id);
  });
  r("GET", "/api/batches/:id/cost", "cost.read", ({db, params}) => {
    const cost = latestCost(db, params.id);
    if (!cost) throw notFound("لا توجد تكلفة محسوبة.");
    return cost;
  });

  r("POST", "/api/batches/:id/quality-check", "quality.check", async ({db, params, body, user, requestId}) => {
    const check = recordCheck(db, {batchId: params.id, stageId: body.stageId, specId: body.specId, parameter: body.parameter,
      value: body.value, unit: body.unit, result: body.result, evidenceRef: body.evidenceRef,
      note: body.note, checkedAt: body.checkedAt, user, requestId});
    if (config.ccpSpecId) await evaluatePendingCcp(db);
    return {...check, ccp: one(db, "SELECT state FROM ccp_quality_checks WHERE check_id=?", check.id)?.state ?? null};
  });
  r("POST", "/api/quality/ccp/:id/resolve", "quality.release", ({db,params,body,user,requestId}) =>
    resolveCcp(db,{checkId:params.id,user,requestId,evidence:body.evidence}));
  r("GET", "/api/quality/specs", "quality.check", ({db, query}) =>
    specsFor(db, {itemId: query.itemId, stageId: query.stageId}));
  r("POST", "/api/batches/:id/holds", "quality.hold", async ({db, params, body, user, requestId}) => {
    const hold = placeHold(db, {batchId: params.id, qty: body.qty, reasonCode: body.reasonCode,
      note: body.note, user, requestId});
    let erp = {status:"read_only"};
    try { if (erpAdapter().name === "mock") erp = await syncHold(db, {batchId: params.id, holdId: hold.id, action: "hold", user, requestId}); }
    catch (error) { erp = {status: "pending_send", error: error.message}; }
    return {...hold, erp};
  });
  r("POST", "/api/holds/:id/release", "quality.release", async ({db, params, body, user, requestId}) => {
    const hold = one(db, "SELECT * FROM batch_holds WHERE id=?", params.id);
    if (!hold) throw notFound("الحجز غير موجود.");
    requireCheckedBeforeRelease(db, hold.batch_id);
    requireCcpClear(db, hold.batch_id);
    const released = releaseHold(db, {holdId: params.id, note: body.note, evidence: body.evidence,
      approveConflict: body.approveConflict, user, requestId});
    const cost = writeCost(db, hold.batch_id, user, {reason: body.note});
    let erp = {status:"read_only"};
    try { if (erpAdapter().name === "mock") erp = await syncHold(db, {batchId: hold.batch_id, holdId: hold.id, action: "release", user, requestId}); }
    catch (error) { erp = {status: "pending_send", error: error.message}; }
    return {...released, erp, cost: {status: cost.status, costPerCarton: cost.costPerCarton}};
  });
  r("GET", "/api/quality", "batch.read", ({db, user}) => qualityDashboard(db, user));
  r("GET", "/api/quality/allergens", "batch.read", ({db}) => allergies(db));

  r("GET", "/api/ccp/plans", "batch.read", ({db, query}) => plansFor(db, {itemId: query.itemId}));
  r("GET", "/api/batches/:id/ccp", "batch.read", ({db, params, user}) => ccpMonitor(db, params.id, user));
  r("POST", "/api/batches/:id/ccp-checks", "quality.check", ({db, params, body, user, requestId}) =>
    recordCcpCheck(db, {batchId: params.id, planId: body.planId, value: body.value, measuredAt: body.measuredAt,
      deviceRef: body.deviceRef, evidenceRef: body.evidenceRef, clientEventId: body.clientEventId, user, requestId}));
  r("POST", "/api/ccp-checks/:id/verify", "quality.release", ({db, params, body, user, requestId}) =>
    verifyCcpCheck(db, {checkId: params.id, correctiveAction: body.correctiveAction,
      verificationRef: body.verificationRef, user, requestId}));

  r("GET", "/api/trace/forward", "trace.read", ({db, query, user}) => traceForward(db, query.lot, user));
  r("GET", "/api/trace/backward", "trace.read", ({db, query, user}) => traceBackward(db, query.code, user));
  r("GET", "/api/scan", "batch.read", ({db, query, user}) => resolveScan(db, {code: query.code, user}));
  r("POST", "/api/batches/:id/cartons", "output.record", ({db, params, body, user, requestId}) =>
    createCarton(db, {batchId: params.id, qty: body.qty, clientEventId: body.clientEventId, user, requestId}));
  r("POST", "/api/cartons/:code/shipment", "output.record", ({db, params, body, user, requestId}) =>
    linkCartonShipment(db, {code: params.code, document: body.document, user, requestId}));
  r("GET", "/api/cartons/:code", "batch.read", ({db, params, user}) => cartonTrace(db, params.code, user));
  r("POST", "/api/recall-drills", "recall.manage", async ({db,body,user}) => {
    const startedAt = Date.now();
    const lot = one(db,"SELECT id,lot_code FROM lots WHERE lot_code=?",String(body.lot ?? "").trim());
    if (!lot) throw notFound("تشغيلة المادة غير موجودة.");
    const scoped = many(db,`SELECT b.id,b.code,b.line_id,b.site_id,c.code AS customer
      FROM batches b JOIN work_orders w ON w.id=b.work_order_id
      LEFT JOIN customers c ON c.id=w.customer_id`).filter(row => {
        try { assertLineScope(db,user,row.line_id,{siteId:row.site_id}); return true; }
        catch (error) { if (error.status === 403) return false; throw error; }
      });
    const allowed = new Set(scoped.map(row => row.id));
    // Traverse through hidden nodes inside the factory database but give the engine only visible IDs.
    const affected = many(db,`WITH RECURSIVE affected(id) AS (
      SELECT batch_id FROM batch_materials WHERE lot_id=? AND kind='consume'
      UNION SELECT r.to_batch_id FROM reprocessing_links r JOIN affected a ON a.id=r.from_batch_id
    ) SELECT id FROM affected`,lot.id);
    const ids = new Map(affected.map(({id},index) => [id,allowed.has(id) ? id : `out-of-scope-${index}`]));
    const roots = many(db,"SELECT DISTINCT batch_id FROM batch_materials WHERE lot_id=? AND kind='consume'",lot.id)
      .map(row => ids.get(row.batch_id));
    const links = many(db,"SELECT from_batch_id,to_batch_id FROM reprocessing_links")
      .filter(row => ids.has(row.from_batch_id) && ids.has(row.to_batch_id))
      .map(row => [ids.get(row.from_batch_id),ids.get(row.to_batch_id)]);
    return factoryOperation({action:"recall",actor:user.id,lot:lot.lot_code,startedAt,
      roots,batches:scoped.filter(row => ids.has(row.id)),links});
  });
  r("GET", "/api/recalls", "trace.read", ({db}) => many(db, "SELECT * FROM recall_exercises ORDER BY opened_at DESC"));
  r("POST", "/api/recalls", "recall.manage", ({db, body, user, requestId}) =>
    openRecall(db, {code: body.code, title: body.title, batchIds: body.batchIds, user, requestId}));
  r("GET", "/api/recalls/:id", "trace.read", ({db, params}) => recallDetail(db, params.id));
  r("POST", "/api/recalls/:id/recover", "recall.manage", ({db, body, user, requestId}) =>
    recordRecallRecovery(db, {lineId: body.lineId, recovered: body.recovered, note: body.note, user, requestId}));
  r("POST", "/api/recalls/:id/close", "recall.manage", ({db, params, body, user, requestId}) =>
    closeRecall(db, {id: params.id, note: body.note, user, requestId}));

  r("GET", "/api/inventory", "inventory.read", ({db, query}) => inventoryView(db, {lineId: query.lineId}));
  r("GET", "/api/inventory/substitutes", "inventory.read", ({db, query}) => substitutes(db, query.itemId));
  r("GET", "/api/inventory/impact", "inventory.read", ({db, query}) => shortageImpact(db, {days: Number(query.days ?? 7)}));
  r("GET", "/api/suppliers", "supplier.read", ({db}) => suppliersScorecard(db));
  r("GET", "/api/maintenance", "maintenance.read", ({db}) => maintenanceView(db));
  r("POST", "/api/maintenance/orders", "maintenance.write", ({db, body, user, requestId}) =>
    createMaintenanceOrder(db, {equipmentId: body.equipmentId, kind: body.kind, reason: body.reason,
      batchId: body.batchId, cost: body.cost, user, requestId}));
  r("POST", "/api/maintenance/orders/:id/close", "maintenance.write", ({db, params, body, user, requestId}) =>
    closeMaintenanceOrder(db, {id: params.id, cost: body.cost, note: body.note, user, requestId}));
  r("GET", "/api/energy", "maintenance.read", ({db}) => energyView(db));
  r("POST", "/api/energy", "maintenance.write", ({db, body, user, requestId}) =>
    recordEnergy(db, {lineId: body.lineId, batchId: body.batchId, kwh: body.kwh, source: body.source,
      allocationBasis: body.allocationBasis, periodStart: body.periodStart, periodEnd: body.periodEnd,
      user, requestId}));

  r("GET", "/api/costing", "cost.read", ({db, query, user}) =>
    costSummary(db, {from: query.from, to: query.to, lineId: query.lineId, user}));
  r("GET", "/api/costing/profitability", "cost.read", ({db, query}) =>
    profitability(db, {from: query.from, to: query.to}));

  r("POST", "/api/factory-shifts", "batch.read", async ({db, body, user}) => {
    if (!["review","sign","acknowledge"].includes(body.action)) throw bad("إجراء الوردية غير معروف.");
    if (!["executive","production"].includes(user.role)) throw forbidden("تسليم الوردية متاح لمشرف الإنتاج والإدارة.");
    const line = one(db,"SELECT id,site_id FROM lines WHERE id=?",String(body.line ?? ""));
    if (!line) throw notFound("خط الإنتاج غير موجود.");
    assertLineScope(db,user,line.id,{siteId:line.site_id});
    if (config.shiftPilotLine && line.id !== config.shiftPilotLine)
      throw forbidden("تسليم الوردية مفعّل حاليًا على خط التجربة.");
    const input = {line:line.id,action:body.action,actor:user.id};
    if (body.action === "acknowledge") return factoryShift({...input,handoverId:body.handoverId});
    const facts = {
      ccp:many(db,`SELECT c.check_id AS id,b.code AS batch,'الجودة' AS owner,NULL AS dueAt
        FROM ccp_quality_checks c JOIN batches b ON b.id=c.batch_id
        WHERE b.line_id=? AND c.state IN ('pending','deviation')
        UNION ALL SELECT 'missing:'||b.id,b.code,'الجودة',NULL
        FROM batches b JOIN work_orders w ON w.id=b.work_order_id JOIN quality_specs q ON q.item_id=w.item_id
        WHERE b.line_id=? AND b.line_id=? AND q.id=? AND b.status IN ('finished','reviewed')
        AND NOT EXISTS (SELECT 1 FROM ccp_checks c WHERE c.batch_id=b.id)`,line.id,line.id,
        config.shiftPilotLine,config.ccpSpecId),
      holds:many(db,`SELECT h.id,b.code AS batch,'الجودة' AS owner,NULL AS dueAt
        FROM batch_holds h JOIN batches b ON b.id=h.batch_id WHERE b.line_id=? AND h.status='held'`,line.id),
      failures:many(db,`SELECT q.id,b.code AS batch,'الجودة' AS owner,NULL AS dueAt
        FROM quality_checks q JOIN batches b ON b.id=q.batch_id
        WHERE b.line_id=? AND b.status<>'closed' AND q.result='fail' AND q.id=(
          SELECT last.id FROM quality_checks last WHERE last.batch_id=q.batch_id
          AND last.stage_id IS q.stage_id AND last.spec_id IS q.spec_id AND last.parameter=q.parameter
          ORDER BY last.checked_at DESC,last.rowid DESC LIMIT 1)`,line.id),
      orders:many(db,`SELECT b.id,b.code AS batch,'الإنتاج' AS owner,w.due_date AS dueAt
        FROM batches b JOIN work_orders w ON w.id=b.work_order_id
        WHERE b.line_id=? AND b.status<>'closed' AND w.due_date<?`,line.id,today()),
    };
    if (body.action === "review") return factoryShift({...input,facts});
    const shift = one(db,"SELECT id,start_min,end_min FROM shifts WHERE id=? AND site_id=?",String(body.shift ?? ""),line.site_id);
    if (!shift) throw bad("حدّد وردية من المعمل نفسه.");
    const date = String(body.date ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || ![today(),addDays(today(),-1)].includes(date))
      throw bad("حدّد تاريخ اليوم أو الأمس للوردية.");
    const midnight = Date.parse(`${date}T00:00:00+03:00`);
    const start = new Date(midnight + shift.start_min * 60_000).toISOString();
    const endMinute = shift.end_min <= shift.start_min ? shift.end_min + 1440 : shift.end_min;
    const end = new Date(midnight + endMinute * 60_000).toISOString();
    const summary = {
      outputs:many(db,`SELECT o.kind,o.uom AS unit,SUM(o.qty) AS quantity
        FROM batch_outputs o JOIN batches b ON b.id=o.batch_id WHERE b.line_id=?
        AND julianday(o.occurred_at)>=julianday(?) AND julianday(o.occurred_at)<julianday(?)
        GROUP BY o.kind,o.uom ORDER BY o.kind,o.uom`,line.id,start,end),
      downtimeMinutes:one(db,`SELECT COALESCE(ROUND(SUM(
        (MIN(julianday(d.ended_at),julianday(?))-MAX(julianday(d.started_at),julianday(?)))*1440
        ),2),0) AS minutes FROM batch_downtime d JOIN batches b ON b.id=d.batch_id
        WHERE b.line_id=? AND julianday(d.ended_at)>julianday(?) AND julianday(d.started_at)<julianday(?)`,
        end,start,line.id,start,end).minutes,
    };
    return factoryShift({...input,facts,summary,shift:`${date}:${shift.id}`,note:body.note ?? ""});
  });
  r("GET", "/api/factory-data", "import.data", () => factoryData());
  r("POST", "/api/factory-data", "import.data", async ({body, db, user, requestId}) => {
    const result = await factoryData(body);
    audit(db, {user, action:"factory.source.upload", entity:"factory_source",
      entityId:result.expectation.alertId ?? JSON.stringify([result.expectation.source,result.expectation.period]),
      detail:{revision:result.expectation.revision,duplicate:result.duplicate},requestId});
    return result;
  });
  r("GET", "/api/erp/submissions", "cost.read", ({db, query}) =>
    listSubmissions(db, {status: query.status, batchId: query.batchId}));
  r("POST", "/api/erp/submissions", "erp.submit", ({db, body, user, requestId}) =>
    submitActual(db, {batchId: body.batchId, note: body.note, user, requestId}));
  r("POST", "/api/erp/submissions/:id/retry", "erp.retry", ({db, params, body, user, requestId}) =>
    retrySubmission(db, {id: params.id, note: body.note, user, requestId}));
  r("GET", "/api/erp/reconciliation", "cost.read", ({db}) => reconciliation(db));

  r("GET", "/api/imports", "import.data", ({db}) => importHistory(db));
  r("POST", "/api/imports/preview", "import.data", ({db, body}) =>
    prepare(db, {kind: body.kind, csvText: body.csvText, fileName: body.fileName, mapping: body.mapping}));
  r("POST", "/api/imports/commit", "import.data", ({db, body, user, requestId}) =>
    commit(db, {kind: body.kind, csvText: body.csvText, fileName: body.fileName, mapping: body.mapping,
      token: body.token, user, requestId}));

  r("GET", "/api/deviations", "decision.read", ({db}) =>
    many(db, `SELECT d.*, b.code AS batch_code, sc.sb_case_id, sc.stage FROM deviations d
      JOIN batches b ON b.id=d.batch_id LEFT JOIN sb_cases sc ON sc.batch_id=d.batch_id
      ORDER BY d.created_at DESC LIMIT 100`));
  r("POST", "/api/batches/:id/deviations/detect", "decision.read", async ({db, params, user, requestId}) => {
    const detected = detectBatchDeviations(db, {batchId: params.id, user, requestId});
    let sync = null;
    if (detected.length && config.brain.clientKey) {
      try { sync = await flushOutbox(db, {user, requestId}); } catch (error) { sync = {error: error.message}; }
    }
    return {deviations: detected, sync};
  });

  r("GET", "/api/cases", "decision.read", ({db}) => listCases(db));
  r("GET", "/api/cases/:id", "decision.read", ({db, params}) => getCase(db, params.id));
  r("POST", "/api/cases/:id/refresh", "decision.read", async ({db, params, user, requestId}) => {
    const view = await syncCase(db, params.id, {user});
    audit(db, {user, action: "decision.refresh", entity: "sb_case", entityId: params.id, requestId});
    return view;
  });
  r("POST", "/api/cases/:id/scenario", "decision.read", async ({db, params, body, user, requestId}) => {
    const row = one(db, "SELECT * FROM decision_links WHERE sb_case_id=?", params.id);
    if (!row) throw notFound("القضية غير مرتبطة محليًا.");
    requirePermission(user,"decision.approve");
    const facts=scenarioFacts(db,{batchId:row.batch_id});
    const scenario=await runManufacturingScenario({caseId:params.id,facts,selectedIndex:body.selectedIndex,user});
    storeScenarioRow(db, {rowId: row.id, scenario, user});
    audit(db, {user, action: "decision.scenario", entity: "sb_case", entityId: params.id,
      detail: {engine: scenario.engine, selected: scenario.selected?.name, superBrain: true, runId: scenario.runId}, requestId});
    return scenario;
  });
  const commandPermissions = {approve: "decision.approve", reject: "decision.approve", change: "decision.approve",
    assign: "decision.approve", proof: "decision.execute", measure: "decision.measure", retry: "decision.measure"};
  r("POST", "/api/cases/:id/command", null, ({db, params, body, user, requestId}) => {
    const permission = commandPermissions[body.action];
    if (!permission) throw bad("إجراء قرار غير معروف.");
    requirePermission(user, permission);
    return brainCommand(db, {caseId: params.id, action: body.action, payload: body, user, requestId});
  });
  r("GET", "/api/cases/:id/impact-preview", "decision.measure", ({db, params}) => impactPreview(db, {caseId: params.id}));
  r("POST", "/api/cases/:id/link", "decision.approve", ({db, params, body, user, requestId}) =>
    linkCase(db, {caseId: params.id, initiativeId: body.initiativeId, keyResultId: body.keyResultId, user, requestId}));
  r("GET", "/api/cases/:id/trace", "decision.read", ({db, params}) => decisionTrace(db, params.id));

  r("GET", "/api/strategy", "strategy.read", ({db}) => strategyView(db));
  r("POST", "/api/strategy/objectives", "strategy.write", ({db, body, user, requestId}) =>
    createObjective(db, {code: body.code, title: body.title, description: body.description,
      periodStart: body.periodStart, periodEnd: body.periodEnd, owner: body.owner, user, requestId}));
  r("POST", "/api/strategy/krs", "strategy.write", ({db, body, user, requestId}) =>
    createKeyResult(db, {objectiveId: body.objectiveId, code: body.code, name: body.name,
      baseline: body.baseline, target: body.target, sourceMetric: body.sourceMetric, user, requestId}));
  r("POST", "/api/strategy/initiatives", "strategy.write", ({db, body, user, requestId}) =>
    createInitiative(db, {code: body.code, title: body.title, keyResultId: body.keyResultId,
      budget: body.budget, owner: body.owner, user, requestId}));
  r("POST", "/api/strategy/attribution", "strategy.write", ({db, body, user, requestId}) =>
    setAttribution(db, {keyResultId: body.keyResultId, shares: body.shares, user, requestId}));

  r("GET", "/api/kpis", "batch.read", ({db, query, user}) => ({
    kpis: kpis(db, {from: query.from, to: query.to, lineId: query.lineId, shiftId: query.shiftId,
      itemId: query.itemId, user}),
    lines: byLine(db, {from: query.from, to: query.to, user}),
    filters: dashboardFilters(db),
  }));

  r("GET", "/api/users", "users.manage", ({db}) => ({users: listUsers(db), roles: ROLE_LABELS,
    permissions: PERMISSION_LABELS, brainRoleMap: config.brain.roleMap}));
  r("POST", "/api/users", "users.manage", ({db, body, user, requestId}) => {
    if (body.role === "executive" && user.role !== "executive") throw forbidden("إنشاء حساب إدارة من صلاحية الإدارة فقط.");
    const id = createUser(db, {username: body.username, name: body.name, password: body.password,
      role: body.role, siteId: body.siteId ?? user.siteId, lineIds: body.lineIds ?? []});
    audit(db, {user, action: "users.create", entity: "user", entityId: id,
      detail: {username: body.username, role: body.role, lineIds: body.lineIds ?? []}, requestId});
    return {id};
  });

  const invalidateSessionsHandler = ({db, params, user, requestId}) => {
    const targetId = params.id ?? user?.id;
    if (params.id && (!user || (user.role !== "executive" && user.role !== "admin" && user.id !== params.id))) {
      throw forbidden("لا يمكنك إبطال جلسات هذا المستخدم.");
    }
    const revoked = invalidateUserSessions(db, targetId);
    audit(db, {user, action: "users.sessions.invalidate", entity: "user", entityId: targetId,
      detail: {revoked}, requestId});
    return {revoked};
  };
  r("POST", "/api/users/:id/invalidate-sessions", "users.manage", invalidateSessionsHandler);
  r("POST", "/api/users/:id/revoke-sessions", "users.manage", invalidateSessionsHandler);
  r("DELETE", "/api/users/:id/sessions", "users.manage", invalidateSessionsHandler);
  r("POST", "/api/auth/invalidate-sessions", null, ({db, user, requestId}) => {
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "الجلسة غير صالحة.");
    const revoked = invalidateUserSessions(db, user.id);
    audit(db, {user, action: "auth.sessions.invalidate", entity: "user", entityId: user.id,
      detail: {revoked}, requestId});
    return {revoked};
  });
  r("POST", "/api/auth/revoke-sessions", null, ({db, user, requestId}) => {
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "الجلسة غير صالحة.");
    const revoked = invalidateUserSessions(db, user.id);
    audit(db, {user, action: "auth.sessions.invalidate", entity: "user", entityId: user.id,
      detail: {revoked}, requestId});
    return {revoked};
  });
  r("POST", "/api/auth/logout-all", null, ({db, user, requestId}) => {
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "الجلسة غير صالحة.");
    const revoked = invalidateUserSessions(db, user.id);
    audit(db, {user, action: "auth.sessions.invalidate", entity: "user", entityId: user.id,
      detail: {revoked}, requestId});
    return {revoked};
  });
  r("GET", "/api/audit", "audit.read", ({db, query}) => many(db, `SELECT * FROM audit_log
    ${query.entity ? "WHERE entity=?" : ""} ORDER BY at DESC LIMIT 200`, ...(query.entity ? [query.entity] : []))
    .map(row => ({...row, detail: parse(row.detail, null)})));

  r("GET", "/api/integration/status", "sync.read", async ({db}) => {
    const brain = await brainHealth();
    return {
      erp: {adapter: erpAdapter().name, baseUrlConfigured: false},
      superBrain: {...brainConfigured(), health: brain},
      outbox: {
        pending: count(db, "SELECT COUNT(*) AS n FROM sb_outbox WHERE status='pending'"),
        failed: count(db, "SELECT COUNT(*) AS n FROM sb_outbox WHERE status='failed'"),
        sent: count(db, "SELECT COUNT(*) AS n FROM sb_outbox WHERE status='sent'"),
        recent: many(db, "SELECT event_key, status, attempts, last_error, created_at, sent_at FROM sb_outbox ORDER BY created_at DESC LIMIT 10"),
      },
      erpQueue: {
        rejected: count(db, "SELECT COUNT(*) AS n FROM erp_submissions WHERE status='rejected'"),
        pending: count(db, "SELECT COUNT(*) AS n FROM erp_submissions WHERE status='pending_send'"),
        accepted: count(db, "SELECT COUNT(*) AS n FROM erp_submissions WHERE status='accepted'"),
      },
    };
  });
  r("POST", "/api/integration/brain/sync", "integration.manage", async ({db, user, requestId}) =>
    flushOutbox(db, {user, requestId}));
  r("GET", "/api/sync/status", "sync.read", ({db, user}) => deviceStatus(db, user));
  r("POST", "/api/sync/events", "sync.read", async ({db, body, user, requestId}) => {
    if (!config.brain.clientKey) return ingestEvents(db, {deviceId:body.deviceId,events:body.events,user,requestId});
    if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 100)
      throw bad("أرسل بين 1 و100 حدث.");
    const valid = body.events.filter(event => typeof event?.clientEventId === "string" &&
      event.clientEventId.trim().length && event.clientEventId.length <= 120);
    const policy = valid.length ? await factoryOperation({action:"sync",actor:user.id,events:valid.map(event => ({
      clientEventId:event.clientEventId,kind:String(event.kind ?? "unknown"),actor:event.actor,
    }))}) : {rejected:[]};
    const rejectedIds = new Set(policy.rejected.map(row => row.clientEventId));
    const eligible = body.events.filter(event => !rejectedIds.has(event?.clientEventId));
    const result = eligible.length ? ingestEvents(db,{deviceId:body.deviceId,events:eligible,user,requestId}) :
      {accepted:0,duplicates:0,rejected:0,errors:[]};
    return {...result,rejected:result.rejected + body.events.length - eligible.length,
      errors:[...result.errors,...policy.rejected]};
  });

  r("GET", "/api/summary/sample", "batch.read", ({db}) => {
    const rows = many(db, `SELECT b.code, b.status, b.planned_qty, b.id FROM batches b`);
    return rows.map(row => {
      const cost = latestCost(db, row.id);
      const deviation = one(db, "SELECT code, impact_amount, status FROM deviations WHERE batch_id=?", row.id);
      const sbCase = one(db, "SELECT sb_case_id, stage FROM sb_cases WHERE batch_id=?", row.id);
      return {batch: row.code, status: row.status, planned: row.planned_qty,
        costStatus: cost?.status, cartons: cost?.cartons,
        costPerCarton: cost?.cost_per_carton ?? cost?.costPerCarton,
        variance: cost?.variance_total ?? cost?.varianceTotal, deviation, case: sbCase ?? null};
    });
  });

  r("GET", "/api/master/items", "batch.read", ({db, query}) => many(db, `SELECT * FROM items
    ${query.category ? "WHERE category=?" : ""} ORDER BY code`, ...(query.category ? [query.category] : [])));
  r("GET", "/api/master/lots", "batch.read", ({db, query}) => many(db, `SELECT l.*, i.code AS item_code, i.name
    FROM lots l JOIN items i ON i.id=l.item_id WHERE l.qty_on_hand>0 ${query.itemId ? "AND l.item_id=?" : ""}
    ORDER BY i.code, l.expiry`, ...(query.itemId ? [query.itemId] : [])));

  return router;
}

function parseCookies(header) {
  return Object.fromEntries(String(header ?? "").split(";").map(part => part.trim().split("="))
    .filter(pair => pair.length === 2).map(([key, value]) => [key, decodeURIComponent(value)]));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3 * 1024 * 1024) throw new HttpError(413, "PAYLOAD", "حجم الطلب يتجاوز 3 ميغابايت.");
    chunks.push(chunk);
  }
  if (!size) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); }
  catch { throw new HttpError(400, "BAD_JSON", "صيغة JSON غير صالحة."); }
}

function send(res, status, data, extra = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {"content-type": "application/json; charset=utf-8",
    "cache-control": "no-store", "content-length": Buffer.byteLength(body), ...extra});
  res.end(body);
}

async function serveStatic(res, pathname) {
  let filePath = pathname === "/" ? join(PUBLIC_DIR, "index.html") : join(PUBLIC_DIR, normalize(pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) { send(res, 403, {error: "مسار مرفوض"}); return; }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = join(filePath, "index.html");
    const content = await readFile(filePath);
    res.writeHead(200, {"content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
      "cache-control": "no-store"});
    res.end(content);
  } catch {
    if (pathname.startsWith("/api/")) { send(res, 404, {error: "المسار غير موجود"}); return; }
    const content = await readFile(join(PUBLIC_DIR, "index.html"));
    res.writeHead(200, {"content-type": CONTENT_TYPES[".html"], "cache-control": "no-store"});
    res.end(content);
  }
}

export function createHandler(db) {
  const router = routes();
  return async function handler(req, res) {
    const requestId = String(req.headers["x-request-id"] ?? randomUUID());
    const ip = req.socket.remoteAddress ?? "";
    const url = new URL(req.url, "http://factory.local");
    res.setHeader("x-request-id", requestId);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "same-origin");

    try {
      if (!url.pathname.startsWith("/api/")) return await serveStatic(res, url.pathname);
      if (!["GET", "HEAD"].includes(req.method)) {
        const origin = req.headers.origin;
        if (origin) {
          try {
            const expected = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0].trim();
            const parsed = new URL(origin);
            // Behind a reverse proxy (e.g. the cloud preview) the Host header is the
            // internal address, not the public origin, so an exact host match fails.
            // The frontend always sends the custom `x-bp-request` header on writes;
            // cross-origin requests cannot set it without a CORS preflight, which this
            // server does not authorise, so its presence is a safe same-origin signal.
            const sameOrigin = parsed.host === expected;
            const trusted = config.trustedOrigins.includes(parsed.origin);
            const hasClientMarker = req.headers["x-bp-request"] === "1";
            if (!sameOrigin && !trusted && !hasClientMarker) {
              throw forbidden("طلبات من أصل آخر مرفوضة.");
            }
          } catch { throw forbidden("طلبات من أصل آخر مرفوضة."); }
        }
      }
      const token = parseCookies(req.headers.cookie).bp_session;
      const user = authenticate(db, token);
      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readBody(req);
        if (!user && !body.username) throw new HttpError(401, "UNAUTHENTICATED", "بيانات الدخول مطلوبة.");
        const username = String(body.username ?? "");
        const lock = isLoginLocked(db, username, ip);
        if (lock.locked) {
          return send(res, 429, {error: "تم تجاوز عدد محاولات الدخول؛ حاول لاحقًا.", code: "TOO_MANY_ATTEMPTS",
            retryAfter: lock.retryAfter}, {"Retry-After": String(lock.retryAfter)});
        }
        let result;
        try {
          result = login(db, {username: body.username, password: body.password, ip});
        } catch (error) {
          if (error instanceof HttpError && error.status === 401) {
            const delay = failedLoginDelayMs(db, username, ip);
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          }
          throw error;
        }
        audit(db, {user: result.user, action: "auth.login", entity: "user", entityId: result.user.id, ip, requestId});
        const maxAge = config.sessionHours * 3600;
        const cookie = `bp_session=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.secureCookies ? "; Secure" : ""}`;
        return send(res, 200, {user: result.user}, {"set-cookie": cookie});
      }
      if (url.pathname === "/api/health" && req.method === "GET") {
        return send(res, 200, {ok: true, at: nowIso(), timezone: config.timezone});
      }
      if (!user && !(req.method === "GET" && url.pathname.startsWith("/api/public/passports/"))) {
        return send(res, 401, {error: "الجلسة غير صالحة أو منتهية.", code: "UNAUTHENTICATED"});
      }
      const matched = router.match(req.method === "HEAD" ? "GET" : req.method, url.pathname);
      if (!matched) return send(res, 404, {error: "المسار غير موجود.", code: "NOT_FOUND"});
      const {route, params} = matched;
      if (route.permission) requirePermission(user, route.permission);
      const query = Object.fromEntries(url.searchParams);
      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : {};
      const context = {req, res, db, user, params, query, body, token, ip, requestId};
      const result = await route.handler(context);
      if (route.handler === login) return result;
      return send(res, 200, result ?? {ok: true});
    } catch (error) {
      if (error instanceof HttpError) {
        return send(res, error.status, {error: error.message, code: error.code, details: error.details, requestId});
      }
      console.error(`[${requestId}]`, error);
      return send(res, 500, {error: "خطأ غير متوقع في الخادم.", code: "INTERNAL", requestId,
        ...(process.env.BP_DEBUG === "1" ? {detail: String(error.stack ?? error)} : {})});
    }
  };
}

export async function startServer({port = config.port, host = config.host, quiet = false} = {}) {
  if (config.ccpSpecId && !config.shiftPilotLine) throw new Error("BP_SHIFT_PILOT_LINE_ID مطلوب لتفعيل CCP.");
  const db = openDb();
  if (config.seedDemo) seed(db, {});
  const server = createServer(createHandler(db));
  server.requestTimeout = 30_000;
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolvePromise);
  });
  const actual = server.address().port;
  let timer;
  if (config.ccpSpecId && config.brain.clientKey) {
    const timer = setInterval(() => void evaluatePendingCcp(db).catch(console.error), 60_000);
    timer.unref();
    server.once("close", () => clearInterval(timer));
  }
  if (config.brain.clientKey && process.env.BP_AUTOSYNC !== "0") {
    timer = setInterval(() => { flushOutbox(db).catch(() => {}); }, 60_000);
    timer.unref();
    setTimeout(() => { flushOutbox(db).catch(() => {}); }, 1_200).unref();
  }
  if (!quiet) {
    console.log(`BakeryPulse على http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actual}`);
    console.log(`قاعدة البيانات: ${config.dbPath}`);
    console.log(`Super Brain: ${config.brain.clientKey ? config.brain.url : "غير مضبوط (المزامنة محفوظة محليًا)"}`);
  }
  return {server, db, port: actual, close: async () => {
    clearInterval(timer);
    await new Promise(done => server.close(done));
    server.closeAllConnections?.();
  }};
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  startServer().catch(error => {
    console.error("فشل تشغيل BakeryPulse:", error);
    process.exit(1);
  });
}
