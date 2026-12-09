import {z} from "zod";

const amount = z.number();
const key = z.string().min(1).max(200);
const snapshot = z.object({id:key,source:key,ruleVersion:key,period:z.object({
  from:key,to:key,
}),unit:key,missing:z.array(key).default([]),assumptions:z.array(z.string()).default([])});
const costItem = z.object({id:key,kind:key,amount:amount.nullable(),estimated:z.boolean(),
  financeApproved:z.boolean(),movementRef:key.nullable(),documentRef:key.nullable(),correctionOf:key.nullable()});
const corrective = z.object({kind:z.literal("corrective"),facts:z.object({snapshot,
  issue:z.object({itemId:key,lineId:key,recipeVersionId:key,baseline:z.object({value:amount.nullable()}),
    target:z.object({direction:z.enum(["increase","decrease"]),value:amount.nullable(),
      improvementPct:amount.nullable(),minSamples:z.number().int().positive()})}),
  corrective:z.object({approvedAt:z.iso.datetime()}).nullable(),
  batches:z.array(z.object({id:key,itemId:key,lineId:key,recipeVersionId:key,measuredAt:z.iso.datetime(),
    metricValue:amount.nullable()})).max(5000),
  reoccurrence:z.object({detected:z.boolean(),batchId:key.optional(),at:z.iso.datetime().optional()}),
})});
const qualityCost = z.object({kind:z.literal("quality-cost"),facts:z.object({snapshot,
  issue:z.object({currency:key}),items:z.array(costItem).max(5000),otherClaims:z.array(costItem).max(5000),
})});
const nonnegative = z.number().nonnegative();
const machineOption = z.object({cost:nonnegative.nullable(),estimatedCost:nonnegative.optional(),
  annualMaintenance:nonnegative,partsPerYear:nonnegative,expectedFailuresPerYear:nonnegative,
  downtimeHoursPerFailure:nonnegative,energyKwhPerHour:nonnegative,residualValue:nonnegative,
  installDays:nonnegative.default(0),leadDays:nonnegative.default(0)});
const equipment = z.object({kind:z.literal("equipment-strategy"),facts:z.object({snapshot,
  horizonYears:z.number().positive().max(15),operatingHoursPerYear:nonnegative.max(8760),
  energyRatePerKwh:nonnegative,productionLossPerHour:nonnegative,
  options:z.object({continue:machineOption,overhaul:machineOption,replace:machineOption}),
  quotes:z.array(z.object({option:key,cost:nonnegative,reliable:z.boolean(),validUntil:key.nullable()})),
  uncertainty:z.object({paybackRangePct:nonnegative.max(100)}),
})});
export const extensionRequest = z.discriminatedUnion("kind",[corrective,qualityCost,equipment]);

export function runExtension(request:z.infer<typeof extensionRequest>) {
  const {kind,facts} = request;
  const base = {engine:kind,engineVersion:"1.0.0",snapshot:facts.snapshot};
  if (kind === "equipment-strategy") {
    const labels = {continue:"استمرار الصيانة",overhaul:"إصلاح جذري",replace:"استبدال"};
    const asOf = facts.snapshot.period.to.slice(0,10);
    const options = Object.entries(facts.options).map(([key,option]) => {
      const quote = facts.quotes.find(row => row.option === key && row.reliable &&
        (!row.validUntil || row.validUntil >= asOf));
      const capital = key === "continue" ? 0 : quote?.cost ?? option.estimatedCost ?? null;
      const downtime = option.expectedFailuresPerYear * option.downtimeHoursPerFailure;
      const energy = option.energyKwhPerHour * facts.operatingHoursPerYear;
      const perYear = option.annualMaintenance + option.partsPerYear + downtime * facts.productionLossPerHour +
        energy * facts.energyRatePerKwh;
      const interruption = option.installDays * facts.operatingHoursPerYear / 365 * facts.productionLossPerHour;
      return {key,label:labels[key as keyof typeof labels],capital,perYear,downtime,energy,
        feasible:capital !== null && (key === "continue" || !!quote) && !facts.snapshot.missing.length,
        estimated:key !== "continue" && !quote,leadDays:option.leadDays,
        tco:capital === null ? null : capital + interruption + perYear * facts.horizonYears - option.residualValue,
        upfront:capital === null ? null : capital + interruption};
    });
    const baseline = options.find(option => option.key === "continue")!;
    const spread = facts.uncertainty.paybackRangePct / 100;
    const ranked = options.map(option => {
      const savings = baseline.perYear - option.perYear;
      const years = option.key !== "continue" && option.feasible && option.upfront !== null && savings > 0 ?
        option.upfront/savings : null;
      return {...option,payback:years === null ? null : {years,minYears:years*(1-spread),maxYears:years*(1+spread)}};
    });
    const recommended = ranked.filter(row => row.feasible && row.tco !== null)
      .sort((a,b) => a.tco! - b.tco!)[0] ?? null;
    return {...base,options:ranked,recommended,dataStatus:recommended ? "complete" : "incomplete",
      missingData:facts.snapshot.missing};
  }
  if (kind === "corrective") {
    const {issue,batches,corrective,reoccurrence} = facts;
    const end = Date.parse(facts.snapshot.period.to);
    const matching = new Map(batches.filter(batch => corrective && batch.itemId === issue.itemId &&
      batch.lineId === issue.lineId && batch.recipeVersionId === issue.recipeVersionId &&
      Date.parse(batch.measuredAt) >= Date.parse(corrective.approvedAt) &&
      Date.parse(batch.measuredAt) < end + 86400000).map(batch => [batch.id,batch]));
    const measured = [...matching.values()].filter(row => row.metricValue !== null);
    const actual = measured.length ? measured.reduce((sum,row) => sum + row.metricValue!,0) / measured.length : null;
    const {target,baseline} = issue;
    const threshold = target.value ?? (baseline.value !== null && target.improvementPct !== null ?
      baseline.value + Math.abs(baseline.value) * target.improvementPct / 100 * (target.direction === "increase" ? 1 : -1) : null);
    const repeated = reoccurrence.detected && !!reoccurrence.batchId && matching.has(reoccurrence.batchId);
    const sufficient = actual !== null && threshold !== null && measured.length >= target.minSamples;
    const verdict = repeated ? "ineffective" : !sufficient ? "insufficient_data" :
      (target.direction === "increase" ? actual >= threshold : actual <= threshold) ? "effective" : "ineffective";
    return {...base,verdict,dataStatus:sufficient ? "complete" : "incomplete",
      missingData:sufficient ? [] : [...facts.snapshot.missing,"قياسات مقارنة كافية وهدف قابل للقياس."],
      comparison:{evaluatedBatches:measured.length,minSamples:target.minSamples,actual,threshold,repeated,
        batchIds:measured.map(row => row.id)}};
  }
  const claimed = new Set(facts.otherClaims.flatMap(row => [row.movementRef,row.documentRef].filter(Boolean)));
  const excluded:string[] = [];
  const unpriced:string[] = [];
  let realized = 0;
  let estimated = 0;
  const included = new Set<string>();
  for (const row of facts.items) {
    const references = [row.movementRef,row.documentRef].filter(Boolean);
    if (included.has(row.id) || !references.length || references.some(ref => claimed.has(ref)) ||
        (row.correctionOf && !included.has(row.correctionOf))) {
      excluded.push(row.id);
      continue;
    }
    if (row.amount === null) { unpriced.push(row.id); continue; }
    references.forEach(ref => claimed.add(ref));
    included.add(row.id);
    const value = Math.round(row.amount * 100);
    if (row.estimated || !row.financeApproved) estimated += value;
    else realized += value;
  }
  const complete = !!included.size && !excluded.length && !unpriced.length && !estimated;
  return {...base,dataStatus:complete ? "complete" : "incomplete",currency:facts.issue.currency,
    totals:{realized:realized/100,estimated:estimated/100,unpriced:unpriced.length},excluded,unpriced,
    missingData:complete ? [] : [...facts.snapshot.missing,"بنود معلقة أو تقديرية أو تحتاج تسوية مراجع."]};
}
