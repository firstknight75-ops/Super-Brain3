import type {Topic} from "./domain";

// Values from the original live observation policy.
export const observationPolicy = {
  version:"observation/v1",
  initialDuration:7,
  stockRedBelow:7,
  cashRedAbove:1.2,
  defaultMeasureWindows:[1,3,7],
} as const;

export const observationRuleDefaults=[
  {id:"sales",title:"هبوط المبيعات",threshold:30,max:100,days:2,unit:"%"},
  {id:"stock",title:"اقتراب انتهاء الصلاحية",threshold:14,max:365,days:1,unit:"يوم"},
  {id:"cash",title:"تجاوز سقف الائتمان",threshold:0,max:1000,days:1,unit:"%"},
  {id:"coverage",title:"انقطاع التغطية",threshold:0,max:365,days:1,unit:"يوم فوق حد الرصد"},
  {id:"offer",title:"تجاوز العرض لمساهمته",threshold:0,max:1e9,days:1,unit:"د.ع"},
];

export function observationSeverity(topic:Topic,actual:number,baseline:number) {
  return topic==="sales"||topic==="stock"&&actual<observationPolicy.stockRedBelow||
    topic==="cash"&&actual>baseline*observationPolicy.cashRedAbove?"red":"amber";
}
