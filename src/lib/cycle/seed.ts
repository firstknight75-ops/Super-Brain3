import { cities, daysFrom, raisedCaseEvent, karradaCaseId, roles, type Case, type Role, type State } from "./domain";

// dcb-isolation-allowed: legacy seed data (C8.5 item 18)
import { approvals, deviations, tasks as legacyTasks } from "../dcb/data";

const taskActions:Record<Exclude<Role,"finance">,string>={
  gm:"راجع كلفة الخطة وخط أساس القياس وأمّن التنسيق بين الأقسام.",
  sales:"نفّذ خطة الزيارات للحسابات ذات الأولوية وثبّت طلبات البيع.",
  operations:"تحقق من الرصيد والصلاحية وسعة الاستقبال، ثم وثّق الإجراء.",
  marketing:"تحقق من سعر المنافس واختبر العرض المصرّح ضمن الهامش.",
};
const basraActions:Record<Exclude<Role,"finance">,string>={
  gm:"راجع استعادة الإيراد في البصرة وسقف التدخل. اعتمد خطة الإنقاذ المشتركة.",
  sales:"زر الحسابات المتوقفة في المعقل، وابدأ بـ15 زيارة ذات أعلى قيمة معرّضة. اربط البيع بمرجع طلب.",
  operations:"اعزل الدفعة القريبة من الانتهاء. اختبر صلاحية البديل وسعة نقل كمية مؤهلة من أربيل.",
  marketing:"أعد تثبيت سعر المنافس للعبوة ذاتها. إن بقي الفرق اختبر عرضاً قصيراً على عينة موافق عليها.",
};
const evidence=(id:string,topic:Case["topic"],gap:number):Case["proofs"]=>{
  if(id==="D-BAS-01") return [
    {label:"توقف زيارات 42 عميلاً",metric:"42 حساباً بلا زيارة مثبتة",effect:18000000,source:"زيارة / VST-BAS-041",basis:"indicator"},
    {label:"خفض المنافس سعر العبوة المقارنة",metric:"خصم منافس 8٪",effect:12000000,source:"رصد سعر / MKT-BAS-019",basis:"indicator"},
    {label:"سحب دفعة من العرض لقرب الانتهاء",metric:"780 كرتوناً خارج الأهلية",effect:6000000,source:"جرد وصلاحية / STK-BAS-072",basis:"indicator"},
  ];
  const tag={sales:"كشف فواتير",stock:"دفتر مخزون",coverage:"كشف الزيارات",cash:"دفتر الذمم",offer:"قياس الحملة"}[topic];
  return [
    {label:topic==="cash"?"تأخرت تسويات حسابات رئيسية":topic==="coverage"?"مسارات البيع لم تكتمل":"ظهر فرق بين الخطة وسجل التشغيل",
      metric:`سجل ${tag}`,effect:Math.round(gap*.52),source:`${tag} / ${id}-A`,basis:"indicator"},
    {label:"التحقق الميداني مطلوب لبقية الفرق",metric:"مقارنة يومية من السجل",effect:0,source:`مراجعة / ${id}-B`,basis:"documented"},
  ];
};
type Input=Pick<Case,"id"|"title"|"city"|"zone"|"product"|"topic"|"baseline"|"actual"|"severity"|"budget"|"expected"> & {old:number;stage?:Case["stage"];offer?:Case["offer"];history?:number};
const inputs:Input[]=[
  {id:"D-BAS-01",title:"تراجع مبيعات العصير في البصرة",city:"البصرة",zone:"المعقل",product:"عصير البرتقال ٢٥٠ مل",topic:"sales",baseline:137000000,actual:89000000,severity:"red",budget:5000000,expected:13500000,old:2},
  {id:"D-MOS-02",title:"فجوة تغطية مسارات الموصل",city:"الموصل",zone:"الساحل الأيسر",product:"الأصناف الأساسية",topic:"coverage",baseline:82000000,actual:54500000,severity:"red",budget:2800000,expected:8200000,old:4},
  {id:"D-BGD-03",title:"تأخر تحصيل الجملة في بغداد",city:"بغداد",zone:"الكرادة",product:"ذمم عملاء الجملة",topic:"cash",baseline:66500000,actual:44900000,severity:"red",budget:1000000,expected:8400000,old:1},
  {id:"D-SUL-04",title:"مخزون مبرد قريب من انتهاء الصلاحية",city:"السليمانية",zone:"المركز",product:"لبن مبرد",topic:"stock",baseline:39000000,actual:28200000,severity:"amber",budget:900000,expected:4300000,old:10,stage:"impact"},
  {id:"D-NAJ-05",title:"زيارات فائتة في النجف",city:"النجف",zone:"الكوفة",product:"المزيج الأساسي",topic:"coverage",baseline:30500000,actual:23800000,severity:"amber",budget:650000,expected:2800000,old:2},
  {id:"D-ERB-06",title:"تبطؤ طلب صنف جديد في أربيل",city:"أربيل",zone:"عينكاوة",product:"ويفر فانيلا",topic:"sales",baseline:27000000,actual:22300000,severity:"amber",budget:570000,expected:1800000,old:1},
  {id:"O-BGD-01",title:"عرض حزمة الجملة في بغداد",city:"بغداد",zone:"الكرادة",product:"عصير البرتقال",topic:"offer",baseline:58000000,actual:58000000,severity:"green",budget:3400000,expected:3750000,old:0,
    offer:{channel:"جملة",increasedUnits:5500,contributionUnit:1300,directCost:2600000,discountCost:800000,passed:4,sample:6}},
  {id:"O-BAS-02",title:"اختبار عرض المفرد في البصرة",city:"البصرة",zone:"العشار",product:"عصير البرتقال",topic:"offer",baseline:36000000,actual:36000000,severity:"green",budget:3800000,expected:246000,old:0,
    offer:{channel:"مفرد",increasedUnits:3400,contributionUnit:1190,directCost:2600000,discountCost:1200000,passed:1,sample:4}},
  {id:"M-ERB-01",title:"استعادة منافذ أربيل المتوقفة",city:"أربيل",zone:"المركز",product:"عصير البرتقال",topic:"sales",baseline:48000000,actual:32000000,severity:"red",budget:2000000,expected:5500000,old:15,stage:"closed",history:8900000},
  {id:"M-BAS-02",title:"حملة مفرد سابقة في البصرة",city:"البصرة",zone:"العشار",product:"عصير البرتقال",topic:"offer",baseline:36000000,actual:36000000,severity:"amber",budget:3800000,expected:0,old:22,stage:"closed",history:2100000,
    offer:{channel:"مفرد",increasedUnits:2100,contributionUnit:1000,directCost:2600000,discountCost:1200000,passed:1,sample:4}},
];

export function seed(today:string):State {
  const cases=inputs.map((x):Case=>{
    const opened=daysFrom(today,-x.old);
    const history=x.history;
    const due=daysFrom(today,(x.stage==="closed"||x.stage==="impact")?-8:2);
    const tasks=(Object.keys(taskActions) as Array<Exclude<Role,"finance">>).map(role=>({role,action:(x.id==="D-BAS-01"?basraActions:taskActions)[role],owner:roles[role].person,due,
      ...(history!=null||x.stage==="impact"?{proof:`SYN-${x.id}-${role}`,completedAt:daysFrom(today,-7)}:{})}));
    return {
      id:x.id,title:x.title,city:x.city,zone:x.zone,product:x.product,topic:x.topic,opened,stage:x.stage||"proposed",
      version:1,baseline:x.baseline,actual:x.actual,previousActual:Math.min(x.baseline,x.actual+4200000),
      margin:.22,severity:x.severity,proofs:evidence(x.id,x.topic,x.baseline-x.actual),
      plan:x.topic==="offer"?"اعتمد اختباراً محدوداً بميزانية ومدة ومقارنة بعد التنفيذ.":"نفّذ خطة استعادة منسّقة بين المبيعات والعمليات والتسويق، ثم قِس الأثر من مرجع واحد.",
      alternative:x.topic==="offer"?"أجّل العرض واختبره على عينة أصغر.":"ابدأ بالحسابات الأعلى قيمة وأجّل توسيع الخطة حتى القياس الأول.",
      budget:x.budget,expected:x.expected,duration:7,tasks,offer:x.offer,
      log: history!=null?[{action:"أُغلق بدليل قياس",actor:"رافد حسن",at:daysFrom(today,-2),note:`دليل / SYN-${x.id}`}]:x.id==="D-MOS-02"?
        [{action:raisedCaseEvent,actor:"المدير التجاري",at:opened,note:"راجع فجوة التغطية في الموصل."}]:[],
      measures:history!=null?[{offset:7,actual:history,source:`SYN-${x.id}`,at:daysFrom(today,-2)}]:[],
      ...(history!=null?{assignedAt:daysFrom(today,-10),closedAt:daysFrom(today,-2)}:x.stage==="impact"?{assignedAt:daysFrom(today,-8)}:{}),
    };
  });
  const visits=Array.from({length:102},(_,i)=>{
    const city=i<17?"البصرة":cities[Math.floor((i-17)/17)].name;
    const value=430000+((i*193003)%2100000);
    const last=i===0?9:3+(i*7)%13;
    const debt=i===0?4200000:100000+(i*381007)%5100000;
    const risk=Math.round(value*(last>8?.7:.33)+debt*.12);
    return {id:`V-${String(i+1).padStart(2,"0")}`,city,customer:i===0?"أسواق الميناء":`منفذ ${i+1} · ${city}`,
      debt,last,risk,value,rep:"أحمد الساعدي",reason:`آخر زيارة قبل ${last} أيام. راجع توفر العصير والذمة قبل تقديم العرض.`,
      script:"هل بقي نقص بالصنف أو مشكلة توريد؟ ثبّت طلب إعادة التوريد. إذا اعترض على السعر، ارفع طلب عرض للمراجعة مع دليل المنافس."};
  });
  return {cases:[...cases,linkedKarrada(today)],visits,requests:{}};
}

export function linkedKarrada(today:string):Case {
  const deviation=deviations.find(x=>x.id==="DV-001")!;
  const approval=approvals.find(x=>x.id==="AP-001")!;
  const task=legacyTasks.find(x=>x.id==="TK-101")!;
  return {
    id:karradaCaseId,title:deviation.title,city:"بغداد",zone:"الكرادة",product:task.product||"عصير X",topic:"sales",
    opened:daysFrom(today,-deviation.daysOpen),stage:"proposed",version:1,
    baseline:400000,actual:0,previousActual:0,margin:0,severity:deviation.severity==="yellow"?"amber":deviation.severity,
    proofs:[{label:deviation.rootCause,metric:deviation.rootCauseProof,effect:0,source:approval.powerbiRef,basis:"documented"}],
    plan:approval.solution,alternative:deviation.solutions[1].label,budget:approval.cost,
    expected:360000,duration:7,measureKind:"daily-sales",
    legacy:{deviation:deviation.id,approval:approval.id,task:task.id,reportedCost:deviation.costToDate,reportedWeekCost:deviation.costIfContinues},
    tasks:[
      {role:"gm",owner:roles.gm.person,action:"راجع كلفة الإنقاذ والتزم بشرط عودة المبيعات إلى 90٪ من الهدف.",due:today},
      {role:"sales",owner:task.assignee,action:"زر الحسابات الاثني عشر وسجّل فواتير المبيعات اليومية.",due:today},
      {role:"operations",owner:roles.operations.person,action:"أكد جاهزية مخزون العصير والمندوب البديل.",due:daysFrom(today,1)},
      {role:"marketing",owner:roles.marketing.person,action:"أثبت تطبيق العرض المعتمد وراجع استجابة المتاجر.",due:daysFrom(today,1)},
    ],log:[],measures:[],
  };
}
