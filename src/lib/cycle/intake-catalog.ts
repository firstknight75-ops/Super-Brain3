type Field={key:string;type:"text"|"number"|"date"|"json";required:boolean};
type Template={label:string;fields:Field[];keys:string[];target:"observation"|"evidence"|"register";tag?:string};
function fields(spec:string):Field[]{
  return spec.split(" ").map(token=>{
    const [key,type]=token.replace(/\?$/,"").split(":");
    return {key,type:(type??"text") as Field["type"],required:!token.endsWith("?")};
  });
}
function dataset(label:string,keys:string,spec:string,target:Template["target"]="register",tag?:string):Template {
  return {label,keys:keys.split(" "),fields:fields(spec),target,tag};
}
const observations="subject date:date source title product city zone baseline:number actual:number previousIQD:number targetIQD:number actualIQD:number periodDays:number margin:number plan alternative budget:number expected:number owner scenario:json?";
const observation=(label:string,tag:string,extra="")=>dataset(label,"subject date",observations+extra,"observation",tag);
export const catalog:Record<string,Template>={
  sales:observation("رصد المبيعات","sales"),
  stock:observation("رصد المخزون والصلاحية","stock"," quantity:number"),
  cash:observation("رصد المديونية والائتمان","cash"),
  coverage:observation("رصد التغطية","coverage"),
  offer:observation("رصد اقتصاديات العروض","offer"," offer:json?"),
  proof:dataset("إثبات التنفيذ","reference","caseId reference role","evidence","proof"),
  measure:dataset("قياس الأثر","reference","caseId reference actual:number periodStart:date periodEnd:date","evidence","measure"),
  products:dataset("الأصناف","code","code name category unit source"),
  customers:dataset("العملاء","code","code name city channel creditLimit:number? source"),
  branches:dataset("الفروع والمخازن","code","code name city zone source"),
  vendors:dataset("الموردون","code","code name leadDays:number? source"),
  supplierDeliveries:dataset("تسليمات الموردين", "document line",
    "document line vendor branch product due:date received:date ordered:number delivered:number rejected:number source"),
  invoices:dataset("فواتير المبيعات والمرتجعات","document line","document line date:date customer product branch quantity:number revenue:number source"),
  salesTargets:dataset("أهداف المبيعات الشهرية","month branch product","month:date branch product targetUnits:number targetRevenue:number source"),
  budgets:dataset("الميزانية الشهرية المعتمدة","month branch product","month:date branch product budgetExpense:number source"),
  expenses:dataset("المصروفات الفعلية","document line","document line date:date branch product expense:number source"),
  plans:dataset("خطط المبيعات والميزانية","plan branch product date","plan date:date periodDays:number branch product units:number budget:number source"),
  costs:dataset("التكاليف","date branch product","date:date branch product unitCost:number source"),
  pricing:dataset("الأسعار","date branch product channel","date:date branch product channel price:number source"),
  collections:dataset("التحصيل","document","document date:date customer invoice? amount:number source"),
  receivables:dataset("أعمار الذمم","date document","date:date document customer due:date balance:number source"),
  batches:dataset("دفعات المخزون","date branch product batch","date:date branch product batch expiry:date available:number source"),
  transfers:dataset("حركات التحويل","document line","document line date:date from to product units:number cost:number source"),
  campaigns:dataset("الحملات","code date branch product","code date:date branch product discount:number giftCost:number activation:number sold:number source"),
  visits:dataset("زيارات التغطية","reference","reference date:date customer branch outcome source"),
  competition:dataset("المنافسون والسوق","date city competitor product","date:date city competitor product price:number? observation source"),
  logistics:dataset("النقل والسعات","from to vehicle","from to vehicle capacity:number fixedCost:number etaDays:number source"),
  scenarios:dataset("مدخلات مختبر القرار","caseId operation reference","caseId operation reference input:json source"),
};
export const scenarioOperations=["transfer","pricing","demand","expiry","comparison","portfolio","portfolio_batch"];
