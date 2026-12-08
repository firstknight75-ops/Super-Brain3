import { z } from "zod";

const amount=z.number().finite().min(0).max(1e12);
const label=z.string().trim().min(1).max(180);
export const manufacturingInput=z.object({
  source:label, batch:z.object({id:label,code:label,line_code:label,planned_qty:amount,
    labor_rate_per_hour:amount,overhead_rate_per_hour:amount}),
  cartons:amount.positive(),actual:amount,standard:amount,variance:amount,materialCost:amount,
  downtime:amount,energy:amount.nullish(),waste:amount.nullish(),
  otherLine:z.object({name:label,ideal_units_per_hour:amount,labor_rate_per_hour:amount,overhead_rate_per_hour:amount}).nullable(),
  otherLoad:amount,
  maintenance:z.object({code:label,cost:amount}).nullable(),
  selectedIndex:z.number().int().min(0).max(4).optional(),
});

export function manufacturingScenario(caseId:string,input:z.infer<typeof manufacturingInput>){
  const {batch,cartons,actual,standard,variance,materialCost,downtime,otherLine,otherLoad,maintenance}=input;
  const capacityFree=otherLine?Math.max(0,otherLine.ideal_units_per_hour*8-otherLoad):0;
  const maintenanceCost=Math.max(120000,maintenance?.cost??0);
  const overtimeHours=3;
  const overtimeCost=overtimeHours*batch.labor_rate_per_hour*1.5;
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
      cost: Math.round(overtimeCost + overtimeHours * Number(batch.overhead_rate_per_hour)),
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
  const selected = input.selectedIndex===undefined ? selectable.slice().sort((a,b)=>b.net-a.net)[0] : scored[input.selectedIndex];
  return {
    caseId, status:"OK", batch: {id: batch.id, code: batch.code, line: batch.line_code, cartons, actualCostPerCarton: Math.round(actual),
      standardCostPerCarton: Math.round(standard)}, variance, downtimeMinutes: downtime,
    engine: "super-brain/manufacturing-v1",
    generatedAt: new Date().toISOString(),
    basis: {
      source: input.source,
      variance, cartons, materialCost, laborRate: batch.labor_rate_per_hour,
      overheadRate: batch.overhead_rate_per_hour, maintenanceOrder: maintenance?.code ?? null,
      energy: input.energy ?? null, waste: input.waste ?? null,
    },
    alternatives: scored, selected: selected??null,
    note: "تقديرات Super Brain مبنية على افتراضات التشغيل المعروضة. الأثر الفعلي يُقاس بعد التنفيذ.",
  };
}
