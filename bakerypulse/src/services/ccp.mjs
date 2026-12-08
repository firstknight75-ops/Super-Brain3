import {config} from "../config.mjs";
import {many,one} from "../db.mjs";
import {audit,assertLineScope} from "../lib/auth.mjs";
import {bad,conflict,notFound,text} from "../lib/errors.mjs";
import {factoryOperation} from "./brain.mjs";

export function ccpApplies(db,batchId) {
  if (!config.ccpSpecId || !config.shiftPilotLine) return false;
  return Boolean(one(db,`SELECT 1 FROM batches b JOIN work_orders w ON w.id=b.work_order_id
     JOIN quality_specs q ON q.item_id=w.item_id AND q.id=?
     WHERE b.id=? AND b.line_id=?`,config.ccpSpecId,batchId,config.shiftPilotLine));
}

export function ccpGate(db,batchId) {
  if (one(db,"SELECT 1 FROM ccp_checks WHERE batch_id=? AND state IN ('pending','deviation')",batchId))
    throw conflict("الدفعة محجوزة وقائيًا بسبب فحص CCP معلّق أو انحراف مفتوح.");
  if (ccpApplies(db,batchId) && !one(db,`SELECT 1 FROM ccp_checks c JOIN quality_checks q ON q.id=c.check_id
    WHERE c.batch_id=? AND c.state='pass' AND q.spec_id=?`,batchId,config.ccpSpecId))
    throw conflict("لا يوجد فحص CCP معتمد لهذه الدفعة.");
}

export function queueCcp(db,batchId,checkId,specId,checkedAt) {
  if (specId && specId === config.ccpSpecId && ccpApplies(db,batchId)) {
    if (Date.parse(checkedAt) > Date.now() + 60_000) throw bad("وقت قياس CCP في المستقبل.");
    db.prepare("INSERT INTO ccp_checks(check_id,batch_id,state) VALUES (?,?,'pending')").run(checkId,batchId);
  }
}

export async function evaluatePendingCcp(db) {
  const queued = many(db,`SELECT c.check_id,c.batch_id,q.spec_id,q.unit,q.value,q.checked_at,q.checked_by,b.line_id
    FROM ccp_checks c JOIN quality_checks q ON q.id=c.check_id JOIN batches b ON b.id=c.batch_id
    WHERE c.state='pending' ORDER BY q.checked_at,c.check_id LIMIT 20`);
  for (const row of queued) {
    try {
      const result = await factoryOperation({action:"ccp",actor:row.checked_by,check:row.check_id,batch:row.batch_id,
        spec:row.spec_id,line:row.line_id,unit:row.unit,value:row.value,recordedAt:row.checked_at});
      if (["pass","deviation"].includes(result.state)) {
        db.prepare("UPDATE ccp_checks SET state=?,decision=? WHERE check_id=? AND state='pending'")
          .run(result.state,JSON.stringify(result),row.check_id);
      }
    } catch {
      // Pending is a durable precautionary hold. Retry when the engine is reachable.
      break;
    }
  }
}

export function resolveCcp(db,{checkId,user,requestId,evidence}) {
  const selected = one(db,`SELECT c.*,b.line_id,b.site_id,q.checked_at,q.spec_id FROM ccp_checks c
    JOIN batches b ON b.id=c.batch_id JOIN quality_checks q ON q.id=c.check_id WHERE c.check_id=?`,checkId);
  if (!selected) throw notFound("حالة CCP غير موجودة.");
  assertLineScope(db,user,selected.line_id,{siteId:selected.site_id});
  if (selected.state !== "deviation") throw conflict("تسوية CCP تتطلب انحرافًا مفتوحًا.");
  const reason = text(evidence,"دليل المعالجة",{max:500});
  const corrective = one(db,`SELECT c.check_id FROM ccp_checks c JOIN quality_checks q ON q.id=c.check_id
    WHERE c.batch_id=? AND q.spec_id=? AND c.state='pass' AND q.checked_at>?
    ORDER BY q.checked_at DESC LIMIT 1`,selected.batch_id,selected.spec_id,selected.checked_at);
  if (!corrective) throw conflict("سجّل فحص CCP تصحيحيًا ناجحًا بعد الانحراف.");
  db.prepare("UPDATE ccp_checks SET state='resolved',resolved_at=?,resolved_by=?,evidence=? WHERE check_id=?")
    .run(new Date().toISOString(),user.id,reason,checkId);
  audit(db,{user,action:"quality.ccp.resolve",entity:"batch",entityId:selected.batch_id,
    detail:{checkId,correctiveCheck:corrective.check_id,evidence:reason},requestId});
  return {checkId,state:"resolved"};
}
