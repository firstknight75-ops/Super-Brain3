import {z} from "zod";

const amount=z.number().finite().min(0).max(1e8);
const share=z.number().min(0).max(1);
const source=z.string().trim().min(1).max(180);

export const donorCoverageInput=z.object({
  branch:source,sku:source,available:amount.int(),dailyDemand:amount.positive(),
  minimumDays:z.number().int().min(0).max(365),source,
});

export const offerTermsInput=z.object({
  discount:amount,scope:z.enum(["all","incremental"]),gifts:amount.int(),
});

const bridgePeriod=z.object({
  units:amount.int(),price:amount,discount:share,purchase:amount,
  freight:amount,service:amount,source,
  exchangeRate:amount.positive().optional(),
});

export const contributionBridgeInput=z.object({
  plan:bridgePeriod,actual:bridgePeriod,
}).refine(({plan,actual})=>(plan.exchangeRate===undefined)===(actual.exchangeRate===undefined),
  "أدخل صرف الفترتين معًا عند استخدام كلفة شراء بعملة أجنبية.");

type OfferTerms=z.infer<typeof offerTermsInput>;
export function discountCost(sold:number, baselineUnits:number, terms:OfferTerms) {
  return terms.discount*(terms.scope==="all"?sold:Math.max(0,sold-baselineUnits));
}

export function breakEvenOffer({reference,unitMargin,baselineUnits,fixed,capacity,terms}:{
  reference:number;unitMargin:number;baselineUnits:number;fixed:number;capacity:number;terms:OfferTerms;
}) {
  const net=(sold:number)=>sold*unitMargin-discountCost(sold,baselineUnits,terms)-fixed;
  const saleCapacity=Math.floor(capacity);
  const additional=(units:number)=>Math.max(0,units-Math.floor(baselineUnits));
  const split=terms.scope==="incremental"?Math.floor(baselineUnits):0;
  const segments=terms.scope==="all"?[{first:0,last:Infinity,slope:unitMargin-terms.discount}]:[
    {first:0,last:split,slope:unitMargin},
    {first:split+1,last:Infinity,slope:unitMargin-terms.discount},
  ];
  for(const {first,last,slope} of segments){
    const difference=reference-net(first);
    const required=difference<=0?first:slope>0?first+Math.ceil(difference/slope-1e-9):Infinity;
    if(Number.isFinite(required)&&required<=last&&net(required)+1e-7>=reference){
      return {requiredUnits:required,additionalUnits:additional(required),capacity:saleCapacity,
        status:required<=saleCapacity?"reachable" as const:"capacity-limit" as const};
    }
  }
  return {requiredUnits:null,additionalUnits:null,capacity:saleCapacity,status:"margin-limit" as const};
}

export function contributionBridge({plan,actual}:z.infer<typeof contributionBridgeInput>){
  const planRate=plan.exchangeRate??1, actualRate=actual.exchangeRate??1;
  const margin=(row:typeof plan)=>row.price*(1-row.discount)-row.purchase*(row.exchangeRate??1)-row.freight-row.service;
  const planned=plan.units*margin(plan), observed=actual.units*margin(actual), delta=observed-planned;
  const drivers=[
    ["volume",(actual.units-plan.units)*margin(plan)],
    ["price",actual.units*(actual.price-plan.price)*(1-plan.discount)],
    ["discount",-actual.units*actual.price*(actual.discount-plan.discount)],
    ["purchase",-actual.units*(actual.purchase-plan.purchase)*planRate],
    ["exchange",-actual.units*actual.purchase*(actualRate-planRate)],
    ["freight",-actual.units*(actual.freight-plan.freight)],
    ["service",-actual.units*(actual.service-plan.service)],
  ] as const;
  return {planned,observed,delta,drivers:drivers.map(([key,value])=>({key,value})),
    sources:{plan:plan.source,actual:actual.source},usesExchange:plan.exchangeRate!==undefined};
}
