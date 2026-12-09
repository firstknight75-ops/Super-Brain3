import {z} from "zod";
import {shiftQueueInput,simulateShiftQueue} from "./shift-queue";
import {breakEvenOffer,contributionBridge,contributionBridgeInput,discountCost,donorCoverageInput,offerTermsInput} from "./case-lab-economics";

export const labKinds={
  continue:"الاستمرار",transfer:"التحويل",offer:"العرض",price:"تعديل السعر",
  redistribution:"إعادة توزيع المخزون",credit:"إجراء ائتماني",operations:"تدخل تشغيلي",
};
const amount=z.number().finite().min(0).max(1e8);
const units=amount.int();
const share=z.number().min(0).max(1);
const label=z.string().trim().min(1).max(180);
const band=z.tuple([amount,amount,amount]).refine(([low,mid,high])=>low<=mid&&mid<=high,"رتّب التقديرات من الأدنى إلى الأعلى");
const alternative=z.object({
  kind:z.enum(["continue","transfer","offer","price","redistribution","credit","operations"]),
  name:label,executor:label,reference:label,assumption:label,
  measureDay:z.number().int().min(1).max(90),
  demand:band,price:amount,unitCost:amount,stock:units,inbound:units,
  arrivalDay:z.number().int().min(0).max(90),
  shelfLife:z.number().int().min(0).max(180),
  coldLoss:share,transport:amount,cooling:amount,intervention:amount,
  capacity:units,receivables:amount,collectionRate:share,creditLoss:share,
  donorLoss:amount,stockPool:label.optional(),recipient:label.optional(),poolUnits:units.optional(),
  customer:label.optional(),supplier:label.optional(),competitorPrice:amount.optional(),
  donorCoverage:donorCoverageInput.optional(),offerTerms:offerTermsInput.optional(),
  shiftQueue:shiftQueueInput.optional(),
  delayChance:share.default(0),delayDays:z.number().int().min(0).max(90).default(0),
});
export const labInput=z.object({
  horizon:z.number().int().min(1).max(90),cashBudget:amount,
  alternatives:z.array(alternative).min(2).max(7),
  contribution:contributionBridgeInput.optional(),
}).superRefine(({alternatives},ctx)=>{
  if(alternatives.filter(item=>item.kind==="continue").length!==1)
    ctx.addIssue({code:"custom",path:["alternatives"],message:"أدخل بديل استمرار واحدًا للمقارنة"});
  const protectedPools=new Map<string,string|undefined>();
  for(const item of alternatives){
    if(item.stockPool&&item.donorCoverage){
      const alias=item.stockPool.toLowerCase();
      const key=stockKey(item);
      if(protectedPools.has(alias)&&protectedPools.get(alias)!==key)
        ctx.addIssue({code:"custom",path:["alternatives"],message:"رمز المخزون المشترك يشير إلى أكثر من مانح أو صنف"});
      protectedPools.set(alias,key);
    }
  }
  for(const [i,item] of alternatives.entries()){
    if(item.offerTerms&&item.kind!=="offer")
      ctx.addIssue({code:"custom",path:["alternatives",i,"offerTerms"],message:"شروط الخصم والهدايا خاصة ببديل العرض"});
    if(item.donorCoverage&&(!item.recipient||!["transfer","redistribution"].includes(item.kind)))
      ctx.addIssue({code:"custom",path:["alternatives",i,"donorCoverage"],message:"حدّد الفرع المستلم لبديل نقل المخزون"});
    if(item.stockPool&&protectedPools.has(item.stockPool.toLowerCase())&&!item.donorCoverage)
      ctx.addIssue({code:"custom",path:["alternatives",i,"donorCoverage"],message:"وحّد بيانات حماية المانح لكل طلبات الرصيد المشترك"});
    if((item.stockPool===undefined)!==(item.recipient===undefined)&&!item.donorCoverage)
      ctx.addIssue({code:"custom",path:["alternatives",i],message:"أدخل معرّف المخزون والفرع المستلم معًا"});
  }
});

export type LabInput=z.infer<typeof labInput>;
type Alternative=LabInput["alternatives"][number];
function stockKey(row:Alternative) {
  const donor=row.donorCoverage;
  return donor?JSON.stringify(["donor",donor.branch.toLowerCase(),donor.sku.toLowerCase()]):
    row.stockPool?JSON.stringify(["pool",row.stockPool.toLowerCase()]):undefined;
}
const round=(value:number)=>Math.round(value*100)/100;

function period(item:Alternative, horizon:number, dailyDemand:number, arrivalDay=item.arrivalDay, baselineSales=0) {
  const gifts=Math.min(item.stock,item.offerTerms?.gifts??0);
  let initial=item.stock-gifts;
  let arrived=0;
  let backlog=0;
  let peakBacklog=0;
  let served=0;
  let expired=0;
  const inboundNet=Math.floor(item.inbound*(1-item.coldLoss));
  const inboundSpoilage=arrivalDay<horizon?item.inbound-inboundNet:0;
  for(let day=0;day<horizon;day++){
    if(day===arrivalDay)arrived=inboundNet;
    if(day>=item.shelfLife){
      expired+=initial;
      initial=0;
    }
    if(day>=arrivalDay+item.shelfLife){
      expired+=arrived;
      arrived=0;
    }
    backlog+=dailyDemand;
    peakBacklog=Math.max(peakBacklog,backlog);
    const shipped=Math.min(backlog,item.capacity,initial+arrived);
    const first=Math.min(initial,shipped);
    initial-=first;
    arrived-=shipped-first;
    backlog-=shipped;
    served+=shipped;
  }
  const giftCost=gifts*item.unitCost;
  const discount=item.offerTerms?discountCost(served,baselineSales,item.offerTerms):0;
  const cost=item.transport+item.cooling+item.intervention+giftCost;
  const lostCredit=item.receivables*item.creditLoss;
  const collection=item.receivables*item.collectionRate*(1-item.creditLoss);
  const waste=(expired+inboundSpoilage)*item.unitCost;
  const margin=served*(item.price-item.unitCost);
  const contribution=margin-discount-cost-waste-item.donorLoss-lostCredit;
  const workingCapital=item.inbound*item.unitCost+cost;
  return {contribution,cost,waste,margin,discount,giftCost,collection,lostCredit,workingCapital,served,backlog,peakBacklog,expired,inboundSpoilage};
}

const quantile=(values:number[],q:number)=>values[Math.floor((values.length-1)*q)];

export function simulateCaseLab(input:LabInput){
  let seed=247397;
  const draws=256;
  const baseline=input.alternatives.find(item=>item.kind==="continue")!;
  const random=()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed+.5)/4294967296;
  };
  const uniforms=Array.from({length:draws},()=>[random(),random()] as const);
  const demandFor=(item:Alternative,u:number)=>{
    const [low,mid,high]=item.demand;
    if(low===high)return low;
    const split=(mid-low)/(high-low);
    return u<split ? low+Math.sqrt(u*(high-low)*(mid-low)) :
      high-Math.sqrt((1-u)*(high-low)*(high-mid));
  };
  const sample=(item:Alternative,[demandDraw,delayDraw]:readonly [number,number],baselineSales=0)=>period(
    item,input.horizon,demandFor(item,demandDraw),item.arrivalDay+(delayDraw<item.delayChance?item.delayDays:0),baselineSales
  );
  const baselineSamples=uniforms.map(draw=>sample(baseline,draw));
  const baselineMiddle=period(baseline,input.horizon,baseline.demand[1]);
  const pools=new Map<string,Set<string>>();
  for(const row of input.alternatives){
    const key=stockKey(row);
    if(key&&row.recipient){
      const pool=pools.get(key)??new Set<string>();
      pool.add(row.recipient.toLowerCase());
      pools.set(key,pool);
    }
  }
  const options=input.alternatives.map((row,index)=>{
    const outcomes=uniforms.map((draw,i)=>sample(row,draw,baselineSamples[i].served));
    const samples=outcomes.map((outcome,i)=>outcome.contribution-baselineSamples[i].contribution).sort((a,b)=>a-b);
    const expectedImpact=round(samples.reduce((sum,value)=>sum+value,0)/draws);
    const middle=period(row,input.horizon,row.demand[1],row.arrivalDay,baselineMiddle.served);
    const key=stockKey(row);
    const contested=!!key&&(pools.get(key)?.size??0)>1;
    const donor=row.donorCoverage;
    const coverage=donor?{
      ...donor,before:donor.available/donor.dailyDemand,after:Math.max(0,donor.available-row.inbound)/donor.dailyDemand,
      transferable:Math.max(0,Math.floor(donor.available-donor.minimumDays*donor.dailyDemand)),
    }:null;
    const terms=row.offerTerms;
    const breakEven=terms?breakEvenOffer({
      reference:baselineMiddle.contribution,unitMargin:row.price-row.unitCost,baselineUnits:baselineMiddle.served,
      fixed:middle.cost+middle.waste+row.donorLoss+middle.lostCredit,
      capacity:period(row,input.horizon,1e9).served,terms,
    }):null;
    const affordable=middle.workingCapital<=input.cashBudget;
    const transfer=row.kind==="transfer"||row.kind==="redistribution";
    const operationalBlocker=transfer&&row.inbound===0?"zero-transfer":
      transfer&&(row.arrivalDay>=input.horizon||
        (row.delayChance===1&&row.arrivalDay+row.delayDays>=input.horizon))?"outside-horizon":
      coverage&&row.inbound>coverage.transferable?"donor-coverage":
      transfer&&row.poolUnits!==undefined&&row.inbound>row.poolUnits?"stock-pool-limit":
      terms&&terms.gifts>row.stock?"offer-gifts":null;
    const blockers=[
      ...(operationalBlocker?[operationalBlocker]:[]),
      ...(!affordable?["cash-limit" as const]:[]),
      ...(contested?["shared-stock" as const]:[]),
    ];
    return {
      index,kind:row.kind,name:row.name,executor:row.executor,reference:row.reference,
      assumption:row.assumption,measureDay:row.measureDay,contested,affordable,
      cost:round(middle.cost),capitalNeeded:round(middle.workingCapital),
      expectedImpact,blockers,operationalBlocker,coverage,breakEven,
      viability:row.kind==="continue"?"baseline":expectedImpact>0?"positive":expectedImpact<0?"negative":"neutral",
      expectedSales:round(outcomes.reduce((sum,outcome)=>sum+outcome.served,0)/draws),
      expectedContribution:round(outcomes.reduce((sum,outcome)=>sum+outcome.contribution,0)/draws),
      low:round(quantile(samples,.1)),central:round(quantile(samples,.5)),high:round(quantile(samples,.9)),
      lossProbability:round(samples.filter(value=>value<0).length/draws),
      donorLoss:row.donorLoss,details:middle,
      shiftQueue:row.shiftQueue?simulateShiftQueue(row.shiftQueue):null,
      customer:row.customer,supplier:row.supplier,delayChance:row.delayChance,delayDays:row.delayDays,
      priceGap:row.competitorPrice===undefined?null:round(row.price-row.competitorPrice),
      branches:[0,1,2].map(i=>({
        dailyDemand:row.demand[i],
        impact:round(period(row,input.horizon,row.demand[i],row.arrivalDay,
          period(baseline,input.horizon,baseline.demand[i]).served).contribution-
          period(baseline,input.horizon,baseline.demand[i]).contribution),
      })),
    };
  });
  const contested=input.alternatives.map((row,index)=>({row,index})).filter(({index})=>options[index].contested);
  const poolLimits=new Map<string,number>();
  const poolFacts=new Map<string,string>();
  let limitsKnown=true;
  for(const {row,index} of contested){
    const pool=stockKey(row)!;
    const safe=options[index].coverage?.transferable;
    const limit=safe===undefined?row.poolUnits:row.poolUnits===undefined?safe:Math.min(safe,row.poolUnits);
    const donor=row.donorCoverage;
    const facts=donor?JSON.stringify([donor.available,donor.dailyDemand,donor.minimumDays,row.poolUnits??null]):"";
    if(limit===undefined||(poolLimits.has(pool)&&(poolLimits.get(pool)!==limit||poolFacts.get(pool)!==facts))){
      limitsKnown=false;
    }else{
      poolLimits.set(pool,limit);
      poolFacts.set(pool,facts);
    }
  }
  let portfolio:{indices:number[];capital:number;impact:number;donorLoss:number;transport:number}|null=null;
  if(contested.length&&limitsKnown){
    let best={indices:[] as number[],capital:0,impact:0,donorLoss:0,transport:0};
    for(let mask=1;mask<(1<<contested.length);mask++){
      const bundle={indices:[] as number[],capital:0,impact:0,donorLoss:0,transport:0};
      const usage=new Map<string,number>(), branches=new Set<string>();
      let feasible=true;
      for(const [i,{row,index}] of contested.entries()){
        if(!(mask&(1<<i)))continue;
        const pool=stockKey(row)!,branch=row.recipient!.toLowerCase();
        const used=(usage.get(pool)??0)+row.inbound;
        if(options[index].operationalBlocker||branches.has(branch)||used>poolLimits.get(pool)!){
          feasible=false;
          break;
        }
        usage.set(pool,used);
        branches.add(branch);
        bundle.indices.push(index);
        bundle.capital+=options[index].capitalNeeded;
        bundle.impact+=options[index].expectedImpact;
        bundle.donorLoss+=row.donorLoss;
        bundle.transport+=row.transport;
      }
      if(feasible&&bundle.capital<=input.cashBudget&&bundle.impact>best.impact)best=bundle;
    }
    portfolio={...best,capital:round(best.capital),impact:round(best.impact),donorLoss:round(best.donorLoss),transport:round(best.transport)};
  }
  const eligible=options.filter(row=>!row.blockers.length&&(row.kind==="continue"||row.expectedImpact>0));
  const preferred=eligible.reduce<(typeof options)[number]|null>((best,row)=>!best||row.expectedImpact>best.expectedImpact?row:best,null);
  return {status:"OK",options,preferred:preferred?.index??null,sampleCount:draws,interval:[10,90],requiresPortfolio:contested.length>0,portfolio,contributionBridge:input.contribution?contributionBridge(input.contribution):null};
}
