import type {contributionBridge} from "./case-lab-economics";
import {observationPolicy} from "./observation-policy";
import type {RunProvenance,ScenarioOrigin} from "./scenario-provenance";
export const roles = {
  gm:{label:"الإدارة", person:"رافد حسن"}, sales:{label:"المبيعات", person:"أحمد الساعدي"},
  finance:{label:"المالية", person:"المدير المالي"},
  operations:{label:"العمليات", person:"سارة كاظم"}, marketing:{label:"التسويق", person:"ريم علي"},
} as const;
export type Role = keyof typeof roles;
export type Stage = "proposed"|"approved"|"assigned"|"impact"|"closed"|"rejected";
export const stages: Record<Stage,string> = {proposed:"بانتظار القرار",approved:"معتمد · ينتظر التكليف",assigned:"قيد التنفيذ",
  impact:"بانتظار قياس الأثر",closed:"أُغلق بالأثر",rejected:"مرفوض"};
export type Topic = "sales"|"stock"|"coverage"|"cash"|"offer";
export const topics: Record<Topic,string> = {sales:"المبيعات",stock:"المخزون",coverage:"التغطية",cash:"التحصيل",offer:"العروض"};
export type Task = {role:Role; action:string; owner:string;ownerId?:string; due:string; proof?:string; completedAt?:string};
export type OverdueNotice = {id:string; caseId:string; taskSeq:number; role:Role; owner:string; action:string; due:string;
  daysLate:number; level:1|2|3; createdAt:string; escalatedAt?:string; recipientIds?:string[]; title:string};
export type Proof = {label:string; metric:string; effect:number; source:string; basis:"documented"|"indicator"};
export type Measure = {offset:number; actual:number; source:string; at:string; evidencePeriod?:{status:"documented";start:string;end:string;timezone:"Asia/Baghdad"}|{status:"missing-period"}};
export type Event = {action:string; actor:string; at:string; note:string};
export type CaseLabForecast = {
  runId:string; name:string; kind:string; impact:number; sales?:number; low:number; high:number;
  days:number; reference:string; at:string; blockers:string[];
  sourceFingerprint?:string;
};
export function caseLabForecast(approval:Case["approval"]):CaseLabForecast|undefined {
  if(approval?.operation!=="case_lab"||!approval.runId)return;
  const selected=approval.result?.selected as Record<string,unknown>|undefined;
  if(!selected||typeof selected.name!=="string"||typeof selected.kind!=="string"||
    typeof selected.expectedImpact!=="number"||typeof selected.measureDay!=="number"||
    typeof selected.low!=="number"||typeof selected.high!=="number")return;
  return {runId:approval.runId,name:selected.name,kind:selected.kind,impact:selected.expectedImpact,
    sales:typeof selected.expectedSales==="number"?selected.expectedSales:undefined,days:selected.measureDay,
    low:selected.low,high:selected.high,reference:approval.reference??"",at:approval.provenance?.recordedAt??approval.approvedAt??"",
    blockers:Array.isArray(selected.blockers)?selected.blockers.filter((value):value is string=>typeof value==="string"):[],
    sourceFingerprint:approval.provenance?.inputFingerprint,
  };
}
export type Case = {labFollowup?:CaseLabForecast;periodDays?:number; measurementStart?:string;runs?:{id:string;operation:string;created:string;current:boolean;sameCaseVersion:boolean;alternativeName?:string;origin?:ScenarioOrigin;staleReason?:string}[]; approval?:{provenance?:RunProvenance;input?:unknown;approvalAudit?:unknown;approvedAt?:string;approvalBasis?:string;runId?:string;reference?:string;operation?:string;result?:Record<string,unknown> & {contributionBridge?:ReturnType<typeof contributionBridge>};plan?:string;expected?:number;budget?:number};correctionHistory?:{version:number;measures:Measure[]}[];detections?:{id:string;date:string;source:string;status:string;rule?:unknown}[];windows?:number[];metrics?:{date:string;value:number;source:string}[];subjectId?:string; detectionId?:string; id:string; title:string; city:string; zone:string; product:string; topic:Topic; opened:string;
  stage:Stage; version:number; baseline:number; actual:number; previousActual:number; margin:number;
  severity:"red"|"amber"|"green"; proofs:Proof[]; plan:string; alternative:string; budget:number;
  expected:number; duration:number; tasks:Task[]; log:Event[]; measures:Measure[]; approvedAt?:string; assignedAt?:string; closedAt?:string;
  measureKind?:"daily-sales"; legacy?:{deviation:string; approval:string; task:string; reportedCost:number; reportedWeekCost:number};
  offer?:{channel:string; increasedUnits:number; contributionUnit:number; directCost:number; discountCost:number; passed:number; sample:number}};
export const raisedCaseEvent="رفع القضية للإدارة";
export function commercialHandoff(record:Case){
  return record.log.find(event=>event.action===raisedCaseEvent||event.action==="رفع مقترح عرض"||event.action==="رفع مقترح تسعير");
}
export type Visit = {id:string; city:string; customer:string; debt:number; last:number; risk:number; value:number; rep:string;
  reason:string; script:string; assigned?:boolean; proof?:string; sold?:number; noSale?:string};
export type State = {cases:Case[]; visits:Visit[]; requests:Record<string,string>; notifications?:OverdueNotice[]};
export const dateInBaghdad = (now:Date=new Date()) => new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Baghdad"}).format(now);
export function daysFrom(from:string,count:number) {
  const d=new Date(from.slice(0,10)+"T12:00:00Z"); d.setUTCDate(d.getUTCDate()+count);return d.toISOString().slice(0,10);
}
export function age(c:Case,today:string) {
  return Math.max(0,Math.floor((Date.parse(today)-Date.parse(c.opened))/86400000));
}
export const loss=(c:Case)=>Math.max(0,c.baseline-c.actual);
export const dailyContributionGap=(c:Case)=>c.periodDays ? loss(c)*c.margin/c.periodDays : null;
export const compareDailyContributionLegacy=(a:Case,b:Case)=>(dailyContributionGap(b)??0)-(dailyContributionGap(a)??0);
export const projectedGap=(c:Case,days:number)=>c.periodDays ? loss(c)*days/c.periodDays : null;
export const netLoss=(c:Case)=>Math.round(loss(c)*c.margin);
export const terminal=(c:Case)=>["closed","rejected"].includes(c.stage);
export const urgent=(c:Case,today:string)=>!terminal(c)&&(c.severity==="red"||age(c,today)>=3);
export const objective=(c:Case)=>c.expected;
export function displayOutcome(c:Case) {
  const recent=c.measures.at(-1);
  return recent?measurementValue(c,recent.actual):undefined;
}
export const compareCases=(a:Case,b:Case)=>loss(b)-loss(a)||a.opened.localeCompare(b.opened)||a.id.localeCompare(b.id);
export function offerNet(o:NonNullable<Case["offer"]>) { return o.increasedUnits*o.contributionUnit-o.directCost-o.discountCost; }

export const cities=[
  {name:"الموصل",x:39,y:15,shops:6900,sales:84,coverage:57,cash:74,rivals:8,zones:["الساحل الأيسر","الساحل الأيمن","الحمدانية"]},
  {name:"أربيل",x:62,y:23,shops:8100,sales:103,coverage:91,cash:94,rivals:3,zones:["المركز","عينكاوة","كسنزان"]},
  {name:"السليمانية",x:77,y:36,shops:6000,sales:93,coverage:86,cash:92,rivals:4,zones:["المركز","بختياري","رانية"]},
  {name:"بغداد",x:55,y:52,shops:15000,sales:101,coverage:87,cash:82,rivals:5,zones:["الكرادة","المنصور","مدينة الصدر"]},
  {name:"النجف",x:48,y:70,shops:5800,sales:88,coverage:76,cash:85,rivals:4,zones:["المركز","الكوفة","الحيدرية"]},
  {name:"البصرة",x:77,y:86,shops:8200,sales:65,coverage:72,cash:68,rivals:9,zones:["المعقل","العشار","الزبير"]},
] as const;

export function zoneSize(total:number,zone:number) { return Math.floor(total/3)+(zone<total%3?1:0); }
export function outlet(cityIndex:number,zone:number,number:number) {
  const id=`IQ-${cityIndex+1}-${zone+1}-${String(number+1).padStart(4,"0")}`;
  return {id,name:`نقطة بيع ${number+1} · ${cities[cityIndex].zones[zone]}`,
    route:number%2===0?"مفرد":"جملة",last:2+(number*7+cityIndex)%17,
    monthly:250000+(number*97111+cityIndex*71007)%4800000};
}

export const measurementValue=(c:Case,actual:number)=>(c.approval?.operation==="case_lab"||c.approval?.operation==="manufacturing")||c.measureKind==="daily-sales"?actual:actual-c.budget;
export const measureMet=(c:Case,actual:number)=>measurementValue(c,actual)>0&&measurementValue(c,actual)>=c.expected;

export const karradaCaseId="D-KAR-LEGACY";
export const legacyCaseIds:Readonly<Record<string,string>>={
  "DV-001":karradaCaseId,"AP-001":karradaCaseId,"TK-101":karradaCaseId,"ES-001":karradaCaseId,
};

export const schedule=(c:Case):readonly number[]=>c.windows??observationPolicy.defaultMeasureWindows;
export const finalWindow=(c:Case)=>schedule(c).at(-1)!;
