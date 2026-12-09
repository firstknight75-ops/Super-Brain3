import {z} from "zod";
import {departments,strategicPortfolio} from "./strategy-portfolio";
import {daysFrom} from "./domain";

export const linkedMetrics={units:"وحدات المبيعات",revenue:"إيراد المبيعات",expense:"المصروفات الفعلية"} as const;
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&daysFrom(v,0)===v);
const value=z.number().finite().min(-1e13).max(1e13);
const label=z.string().trim().min(1).max(180);
const key=z.string().uuid();

export function endOfMonth(month:string){
  const date=new Date(month+"-01T00:00:00.000Z");
  date.setUTCMonth(date.getUTCMonth()+1,0);
  return date.toISOString().slice(0,10);
}

const strategyMetric=z.object({
  id:key,title:label,kind:z.enum(["kr","kpi"]),direction:z.enum(["increase","decrease"]),
  baseline:value,target:value,
  departments:z.array(departments).max(6).optional(),
  source:z.discriminatedUnion("mode",[
    z.object({mode:z.literal("manual"),unit:label,actual:value.nullable(),day:day.nullable(),reference:z.string().trim().max(180),libraryId:z.string().trim().max(180).optional()}),
    z.object({mode:z.literal("monthly"),metric:z.enum(["units","revenue","expense"]),
      month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),branch:z.string().trim().max(180),product:z.string().trim().max(180)}),
  ]),
});
const objective=z.object({
  id:key,title:label,owner:label,start:day,end:day,metrics:z.array(strategyMetric).max(20),
});

export const strategyDocument=z.object({
  vision:z.string().trim().max(1200),mission:z.string().trim().max(1200),objectives:z.array(objective).max(50),
  portfolio:strategicPortfolio.optional(),
}).superRefine((document,ctx)=>{
  const ids=new Set<string>();
  const results=new Map<string,{start:string;end:string}>();
  const issue=(path:(string|number)[],message:string)=>ctx.addIssue({code:"custom",path,message});
  for(const [i,item] of document.objectives.entries()){
    const path=["objectives",i];
    if(ids.has(item.id))issue(path,"معرّف الهدف مكرر.");
    ids.add(item.id);
    if(item.start>item.end)issue(path,"نهاية الهدف تسبق بدايته.");
    for(const [j,metric] of item.metrics.entries()){
      const field=[...path,"metrics",j];
      if(ids.has(metric.id))issue(field,"معرّف القياس مكرر.");
      ids.add(metric.id);
      if(metric.kind==="kr")results.set(metric.id,item);
      if(metric.direction==="increase"?metric.target<=metric.baseline:metric.target>=metric.baseline)
        issue(field,"المستهدف يجب أن يتغير عن خط الأساس في الاتجاه المحدد.");
      const source=metric.source;
      if(source.mode==="manual"&&source.actual!==null&&(!source.day||!source.reference||source.day<item.start||source.day>item.end))
        issue(field,"القراءة اليدوية تحتاج مرجعًا وتاريخًا داخل فترة الهدف.");
      if(source.mode==="monthly"){
        const first=source.month+"-01";
        if(/^\d{4}-(0[1-9]|1[0-2])$/.test(source.month)&&(first<item.start||endOfMonth(source.month)>item.end))
          issue(field,"يجب أن يقع شهر المؤشر بكامله داخل فترة الهدف.");
      }
    }
  }
  const work=new Map<string,{resultId:string}>();
  for(const [i,item] of (document.portfolio?.work??[]).entries()){
    const path=["portfolio","work",i];
    const result=results.get(item.resultId);
    if(ids.has(item.id))issue(path,"معرّف العمل مكرر.");
    ids.add(item.id);
    work.set(item.id,item);
    if(!result)issue(path,"اربط العمل بنتيجة رئيسية موجودة. أعد ربط المشاريع قبل حذف نتيجتها.");
    if(item.estimate!==null&&!item.estimateSource)issue(path,"أدخل مرجع تقدير الأثر.");
    if(item.secondary&&(item.secondary.resultId===item.resultId||!results.has(item.secondary.resultId)||!item.estimateSource))
      issue(path,"الأثر الثانوي يحتاج نتيجة رئيسية أخرى ومرجع تقدير.");
    if(item.observation&&(!result||!day.safeParse(item.observation.day).success||
      item.observation.day<result.start||item.observation.day>result.end||item.observation.reference===item.estimateSource))
      issue(path,"القياس التشغيلي يحتاج تاريخًا ضمن فترة النتيجة ومرجعًا مختلفًا عن التقدير.");
  }
  const pairs=new Set<string>();
  for(const [i,pair] of (document.portfolio?.synergies??[]).entries()){
    const first=work.get(pair.first),second=work.get(pair.second);
    const key=[pair.first,pair.second].sort().join("|");
    if(!first||!second||pair.first===pair.second||first.resultId!==second.resultId||pairs.has(key))
      issue(["portfolio","synergies",i],"التآزر يحتاج مشروعين مختلفين لنفس النتيجة دون تكرار الزوج.");
    pairs.add(key);
  }

});

export type StrategyDocument=z.infer<typeof strategyDocument>;
export type StrategyObjective=StrategyDocument["objectives"][number];
export type StrategyMetric=StrategyObjective["metrics"][number];
export type Rag="green"|"amber"|"red"|"unknown";
export const ragLabels:Record<Rag,string>={green:"على المسار",amber:"يحتاج متابعة",red:"متأخر عن المسار",unknown:"غير مُقيّم"};
export type MetricReading={actual:number|null;asOf:string|null;reference:string;unit:string;start:string;end:string};
export type Progress={percent:number|null;pace:number;rag:Rag};

const clamp=(value:number)=>Math.min(100,Math.max(0,value));
const dayMs=86400000;
export function expectedPace(start:string,end:string,today:string){
  const span=(Date.parse(end)-Date.parse(start))/dayMs+1;
  const elapsed=(Date.parse(today)-Date.parse(start))/dayMs+1;
  return clamp(elapsed/span*100);
}

function progressStatus(percent:number|null,pace:number,today:string,end:string):Progress {
  if(percent===null||pace===0)return {percent,pace,rag:"unknown"};
  if(today>=end&&percent<100)return {percent,pace,rag:"red"};
  return {percent,pace,rag:percent>=pace?"green":pace-percent>=20?"red":"amber"};
}

export function metricProgress(metric:StrategyMetric,reading:MetricReading,today:string):Progress {
  const percent=reading.actual===null?null:clamp((reading.actual-metric.baseline)/(metric.target-metric.baseline)*100);
  return progressStatus(percent,expectedPace(reading.start,reading.end,today),today,reading.end);
}

export function objectiveProgress(item:StrategyObjective,results:Progress[],today:string):Progress {
  const pace=expectedPace(item.start,item.end,today);
  if(!results.length||results.some(result=>result.percent===null||result.rag==="unknown"))return {percent:null,pace,rag:"unknown"};
  // Each KR has equal weight. Compare each KR against its own measurement window.
  const percent=results.reduce((sum,result)=>sum+(result.percent??0),0)/results.length;
  const resultPace=results.reduce((sum,result)=>sum+result.pace,0)/results.length;
  return {...progressStatus(percent,resultPace,today,item.end),pace:resultPace};
}
