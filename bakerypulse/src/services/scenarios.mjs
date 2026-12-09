import {one, json} from "../db.mjs";
import {nowIso, today} from "../lib/time.mjs";
import {notFound} from "../lib/errors.mjs";

export function scenarioFacts(db, {batchId}) {
  const batch = one(db, `SELECT b.*, l.code AS line_code, l.name AS line_name, l.family, l.labor_rate_per_hour,
      l.overhead_rate_per_hour, l.ideal_units_per_hour, wo.item_id
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const cost = one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batchId);
  if (!cost) throw notFound("لا توجد تكلفة محسوبة لبناء البدائل.");
  const cartons = Number(cost.cartons);
  if(cost.cost_per_carton==null||!Number.isFinite(cartons)||cartons<=0)
    throw notFound("لا توجد تكلفة فعلية موثقة لكل كرتونة قابلة للمقارنة.");
  const actual = Number(cost.cost_per_carton);
  const standard = cartons > 0 ? Number(cost.standard_total) / cartons : Number(cost.cost_per_carton ?? 0);
  const variance = Math.max(0, Number(cost.variance_total));
  const materialCost = Number(cost.material_cost);
  const downtime = Number(one(db, "SELECT COALESCE(SUM(minutes),0) AS m FROM batch_downtime WHERE batch_id=?", batchId)?.m ?? 0);

  const otherLine = one(db, `SELECT * FROM lines WHERE family=? AND id<>? AND active=1 LIMIT 1`, batch.family, batch.line_id);
  const otherLoad = otherLine ? Number(one(db, `SELECT COALESCE(SUM(b.planned_qty),0) AS qty FROM batches b
      JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.line_id=? AND b.status NOT IN ('closed')
      AND wo.item_id=? AND substr(b.created_at,1,10)=?`, otherLine.id, batch.item_id, today())?.qty ?? 0) : 0;
  const maintenance = one(db, `SELECT mo.* FROM maintenance_orders mo JOIN equipment e ON e.id=mo.equipment_id
    JOIN machines m ON m.id=e.machine_id WHERE m.line_id=? AND mo.status='open' ORDER BY mo.opened_at DESC LIMIT 1`, batch.line_id);
  return {source:`${batch.code}:batch_costs:v${cost.version}`,cartons,actual,standard,variance,materialCost,downtime,
    batch:{id:batch.id,code:batch.code,line_code:batch.line_code,planned_qty:batch.planned_qty,
      labor_rate_per_hour:batch.labor_rate_per_hour,overhead_rate_per_hour:batch.overhead_rate_per_hour},
    otherLine:otherLine??null,otherLoad,maintenance:maintenance?{code:maintenance.code,cost:Number(maintenance.cost??0)}:null};
}

export function storeScenarioRow(db, {rowId, scenario, user}) {
  db.prepare("UPDATE decision_links SET scenario=?, updated_at=? WHERE id=?").run(json(scenario), nowIso(), rowId);
  return scenario;
}
