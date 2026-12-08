import {many, one, json, parse} from "../db.mjs";
import {nowIso, today} from "../lib/time.mjs";
import {notFound} from "../lib/errors.mjs";

const r = value => Math.round(Number(value ?? 0));

export function alternatives(db, {batchId, caseId}) {
  const batch = one(db, `SELECT b.*, l.code AS line_code, l.name AS line_name, l.family, l.labor_rate_per_hour,
      l.overhead_rate_per_hour, l.ideal_units_per_hour, wo.item_id
    FROM batches b JOIN lines l ON l.id=b.line_id JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.id=?`, batchId);
  if (!batch) throw notFound("الدفعة غير موجودة.");
  const cost = one(db, "SELECT * FROM batch_costs WHERE batch_id=? ORDER BY version DESC LIMIT 1", batchId);
  if (!cost) throw notFound("لا توجد تكلفة محسوبة لبناء البدائل.");
  const cartons = Number(cost.cartons);
  const actual = Number(cost.cost_per_carton ?? 0);
  const standard = cartons > 0 ? Number(cost.standard_total) / cartons : Number(cost.cost_per_carton ?? 0);
  const variance = Math.max(0, Number(cost.variance_total));
  const detail = parse(cost.detail, {});
  const materialCost = Number(cost.material_cost);
  const downtime = Number(one(db, "SELECT COALESCE(SUM(minutes),0) AS m FROM batch_downtime WHERE batch_id=?", batchId)?.m ?? 0);

  const otherLine = one(db, `SELECT * FROM lines WHERE family=? AND id<>? AND active=1 LIMIT 1`, batch.family, batch.line_id);
  const otherLoad = otherLine ? Number(one(db, `SELECT COALESCE(SUM(b.planned_qty),0) AS qty FROM batches b
      JOIN work_orders wo ON wo.id=b.work_order_id WHERE b.line_id=? AND b.status NOT IN ('closed')
      AND wo.item_id=? AND substr(b.created_at,1,10)=?`, otherLine.id, batch.item_id, today())?.qty ?? 0) : 0;
  const otherCapacity = otherLine ? otherLine.ideal_units_per_hour * 8 : 0;
  const capacityFree = Math.max(0, otherCapacity - otherLoad);

  const maintenance = one(db, `SELECT mo.* FROM maintenance_orders mo JOIN equipment e ON e.id=mo.equipment_id
    JOIN machines m ON m.id=e.machine_id WHERE m.line_id=? AND mo.status='open' ORDER BY mo.opened_at DESC LIMIT 1`, batch.line_id);
  const maintenanceCost = maintenance ? Math.max(120000, Number(maintenance.cost) || 0) : 120000;
  const overtimeHours = 3;
  const overtimeCost = overtimeHours * Number(batch.labor_rate_per_hour) * 1.5;

  const rows = [
    {
      id: "plan", name: "تعديل خطة الإنتاج وضبط السرعة", kind: "plan",
      cost: 0, expectedImpact: Math.round(variance * 0.25),
      assumptions: ["الانحراف تشغيلي لا يعود لمورد المادة", "خط الأساس ثابت لمدة أسبوع"],
      constraints: ["لا يغيّر موعد التسليم", "يحتاج موافقة التخطيط"], blockers: [],
      measureBasis: "تكلفة الكرتونة للخط بعد القرار مقابل الأساس",
    },
    {
      id: "transfer", name: `تحويل الإنتاج إلى ${otherLine?.name ?? "خط آخر"}`, kind: "transfer",
      cost: otherLine ? Math.round(2 * (Number(otherLine.labor_rate_per_hour) + Number(otherLine.overhead_rate_per_hour))) : 0,
      expectedImpact: Math.round(variance * 0.55),
      assumptions: ["الوصفة والمعايير نفسها", "سعة الخط الآخر متاحة خلال الوردية"],
      constraints: otherLine ? [`السعة الحرة ${capacityFree} وحدة`] : ["لا يوجد خط بديل بنفس عائلة المنتج في هذا المعمل"],
      blockers: !otherLine ? ["لا يوجد خط بديل بنفس العائلة"] : capacityFree < batch.planned_qty ? [`السعة الحرة ${capacityFree} أقل من كمية الدفعة`] : [],
      measureBasis: "تكلفة الكرتونة على الخط المستقبل خلال النافذة",
    },
    {
      id: "overtime", name: "توسيع سعة الوردية (عمل إضافي)", kind: "shift",
      cost: r(overtimeCost + overtimeHours * Number(batch.overhead_rate_per_hour)),
      expectedImpact: Math.round(variance * 0.4),
      assumptions: ["العمالة الإضافية متاحة", "الطلب يستوعب الإنتاج الإضافي"],
      constraints: ["ثلاث ساعات إضافية كحد أقصى", "التكلفة الإضافية تُحمّل على الدفعة"],
      blockers: [], measureBasis: "وفر تكلفة العمالة والتحميل لكل كرتونة",
    },
    {
      id: "maintenance", name: maintenance ? `إغلاق أمر الصيانة ${maintenance.code}` : "صيانة وقائية للفرن",
      kind: "maintenance", cost: maintenanceCost, expectedImpact: Math.round(variance * 0.7),
      assumptions: ["انحراف الحرارة سبب الهدر الزائد", "المعايرة تُعيد الوزن داخل المواصفة"],
      constraints: ["توقف تقديري 4 ساعات", "يتطلب إعادة فحص جودة بعد الصيانة"],
      blockers: [], measureBasis: "الهدر الزائد وتكلفة الكرتونة بعد المعايرة",
    },
    {
      id: "supplier", name: "تغيير مورد الزبدة إلى دفعة مطابقة", kind: "supplier",
      cost: Math.round(materialCost * 0.02), expectedImpact: Math.round(variance * 0.3),
      assumptions: ["سعر المورد البديل أعلى 2% على الأكثر", "المواصفة والصلاحية مطابقتان"],
      constraints: ["اعتماد بديل المادة من الجودة والمخزن", "يتطلب فحص استلام"],
      blockers: [], measureBasis: "فرق سعر المادة والاستهلاك بعد تغيير التشغيلة",
    },
  ];

  const scored = rows.map(row => ({...row, net: row.expectedImpact - row.cost,
    projectedCostPerCarton: cartons > 0 ? Math.round(actual - row.expectedImpact / cartons) : null}));
  const selectable = scored.filter(row => !row.blockers.length);
  const selected = selectable.slice().sort((a, b) => b.net - a.net)[0] ?? scored[0];
  return {
    caseId, batch: {id: batch.id, code: batch.code, line: batch.line_code, cartons, actualCostPerCarton: Math.round(actual),
      standardCostPerCarton: Math.round(standard)}, variance, downtimeMinutes: downtime,
    engine: "bakerypulse/line-economics-v1",
    generatedAt: nowIso(),
    basis: {
      source: `batch_costs v${cost.version} · ${cost.status}`,
      variance, cartons, materialCost, laborRate: batch.labor_rate_per_hour,
      overheadRate: batch.overhead_rate_per_hour, maintenanceOrder: maintenance?.code ?? null,
      energy: detail.energy ?? null, waste: detail.waste ?? null,
    },
    alternatives: scored, selected,
    note: "تقديرات بدائل داخل BakeryPulse مبنية على بيانات الدفعة والخط. محرك السيناريو في Super Brain يُستدعى منفصلًا ويظهر تعذّره عند غياب مدخلاته الموثقة.",
  };
}

export function storeScenarioRow(db, {rowId, scenario, user}) {
  db.prepare("UPDATE decision_links SET scenario=?, updated_at=? WHERE id=?").run(json(scenario), nowIso(), rowId);
  return scenario;
}
