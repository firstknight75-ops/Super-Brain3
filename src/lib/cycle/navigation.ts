import {featureForPath} from "../licensing/features.mjs";
import type {AppUser,PermissionKey,Role} from "../dcb/types";
import {allowed,mayOpenAccountManagement,mayReadCompanyMap,mayReadPortfolio,mayReadStrategy} from "../access/policy";
export const destinations:Record<string,[string,PermissionKey[]]>={
  "account-settings":["إعدادات",[]],me:["المطلوب مني",[]],"command-room":["غرفة القيادة",["pulse","dashboard"]],cases:["القضايا",["tasks","deviations","approvals","collection","inventory","pricing"]],
  raid:["سجل الحوكمة",[]],
  portfolio:["المحفظة الاستراتيجية",["pulse","dashboard"]],
  strategy:["الأهداف والمؤشرات الاستراتيجية",["pulse","dashboard"]],
  "company-map":["خريطة الشركة",["pulse","dashboard"]],
  "plan-kpis":["الميزانية وأهداف المبيعات",["pulse","dashboard"]],
  inventory:["المخزون والتحويلات",["inventory"]],collection:["التحصيل والائتمان",["collection"]],
  deviations:["مركز الانحرافات",["deviations","inventory","collection"]],ask:["اسألني",["ask"]],
  "field-execution":["متابعة التنفيذ",["tasks"]],offers:["العروض التجارية",["pricing"]],"mind-lab":["مختبر القرارات",["core"]],
  memory:["ذاكرة القرارات",["weekly"]],"weekly-report":["التقرير الأسبوعي",["weekly"]],reliability:["موثوقية البيانات",["reliability"]],settings:["إدارة الحسابات",["users_admin"]], "data-center":["مركز استيراد البيانات",["sources_admin"]],rules:["قواعد الاكتشاف",["rules_admin"]]
};

type DemoGroup = "today" | "operations" | "analysis" | "system";
type DemoPage = { title:string; group:DemoGroup; permission:PermissionKey; roles:Role[] };
export const demoPages = {
  reps: {title:"المندوبون والزيارات",group:"operations",permission:"reps",roles:["commercial"]},
  customers: {title:"دليل العملاء التجاري",group:"operations",permission:"customers",roles:["commercial","finance"]},
  group: {title:"العميل الموحد عبر الأقسام",group:"operations",permission:"group",roles:["gm","commercial","finance"]},
} satisfies Record<string,DemoPage>;

export type DemoScreen = keyof typeof demoPages;
export const retiredPages:Record<string,string>={
  "view-reliability":"/reliability","view-ask":"/ask","view-core":"/mind-lab","view-pricing":"/offers",
  "view-pulse":"/command-room","view-dashboard":"/command-room",
  "view-approvals":"/me","view-alerts":"/me","view-tasks":"/me",
  "view-deviations":"/deviations","view-inventory":"/inventory","view-collection":"/collection",
  "view-rules":"/rules","view-users":"/settings","view-sources":"/data-center","view-weekly":"/weekly-report",
};
export const demoEntries=Object.entries(demoPages) as [DemoScreen,DemoPage][];
export const demoScreenFor = (page:string):DemoScreen|undefined => {
  const key=page.slice(5);
  return page.startsWith("view-")&&Object.hasOwn(demoPages,key)?key as DemoScreen:undefined;
};
export function pageTitle(page:string) {
  const screen=demoScreenFor(page);
  return screen?demoPages[screen].title:Object.hasOwn(destinations,page)?destinations[page][0]:undefined;
}
export const canHidePage = (page:string) => page!=="me"&&page!=="account-settings"&&page!=="settings"&&!!pageTitle(page);

export function permittedPages(user:AppUser,demo:boolean):[string,string][] {
  const pages=Object.entries(destinations).filter(([key,[,permissions]])=>
    key==="offers"?["gm","finance","commercial"].includes(user.role)&&allowed(user,"pricing"):
    key==="settings"?mayOpenAccountManagement(user):
    key==="strategy"?mayReadStrategy(user):
    key==="portfolio"?mayReadPortfolio(user):
    key==="company-map"?mayReadCompanyMap(user):
    key==="raid"?user.active&&!user.cities?.length&&user.role!=="admin":
    user.active&&(!permissions.length||permissions.some(permission=>allowed(user,permission))));
  const result:[string,string][]=pages.map(([key,[title]])=>[key,title]);
  if(demo)for(const [screen,definition] of demoEntries){
    if((definition.roles.includes(user.role)||user.role==="sales")&&allowed(user,definition.permission))
      result.push(["view-"+screen,definition.title]);
  }
  return result.filter(([page])=>{
    const feature=featureForPath("/"+page);
    return !feature||!user.licenseFeatures||user.licenseFeatures.includes(feature);
  });
}


export const pageSections:Record<string,Record<string,string>>={
  "company-map":{"map-kpis":"الملخص التنفيذي","map-risks":"قائمة القضايا والمخاطر"},
};
export function contentVisible(user:AppUser|null|undefined,key:string){
  return !user?.hiddenPages?.includes("section:"+key);
}
export function visibilityTarget(page:string,section:unknown){
  if(section===undefined)return canHidePage(page)?{key:page,title:pageTitle(page)}:null;
  const sections=Object.hasOwn(pageSections,page)?pageSections[page]:undefined;
  return typeof section==="string"&&sections&&Object.hasOwn(sections,section)
    ?{key:"section:"+section,title:pageTitle(page)+" · "+sections[section]}:null;
}
export function visibilityCatalog(user:AppUser,demo:boolean){
  const licensed=new Set(permittedPages(user,true).map(([key])=>key));
  const rolePages=new Set(permittedPages({...user,licenseFeatures:undefined},true).map(([key])=>key));
  const pages:[string,string][]=[
    ...Object.entries(destinations).map(([key,[title]])=>[key,title] as [string,string]),
    ...demoEntries.map(([key,item])=>["view-"+key,item.title] as [string,string]),
  ];
  pages.push(["activation","تفعيل التطبيق"]);
  return pages.map(([key,title])=>({key,title,sections:pageSections[key],
    restriction:key==="activation" ? (user.role!=="gm" ? "متاحة لمالك الشركة أو المدير العام" : demo ? "متاحة في التشغيل التجاري" : "صفحة أساسية") :
      !rolePages.has(key)?"خارج صلاحية الحساب أو نطاقه":
      key.startsWith("view-")&&!demo?"متاحة في وضع العرض":
      !licensed.has(key)?"الميزة غير مفعلة في الترخيص":
      !canHidePage(key)?"صفحة أساسية":null}));
}
