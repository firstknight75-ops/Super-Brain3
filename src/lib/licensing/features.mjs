export const features = {
  strategy:"الاستراتيجية والمؤشرات",
  governance:"الحوكمة",
  laboratory:"مختبر القرارات",
  financials:"الميزانية والتحصيل",
  geography:"خريطة الشركة",
  ingestion:"استيراد البيانات والرصد",
  reporting:"التقارير وذاكرة القرارات",
};

export const serviceGroups = {
  management: {title:"الإدارة والرقابة", features:["strategy","governance","reporting"]},
  commercial: {title:"التجارة والقرار", features:["laboratory","financials","geography"]},
  data: {title:"ربط البيانات", features:["ingestion"]},
};

const paths = {
  strategy:["/strategy","/api/strategy","/portfolio","/api/portfolio"],
  governance:["/raid","/api/raid"],
  laboratory:["/mind-lab","/api/decision-core"],
  financials:["/plan-kpis","/collection","/api/plan-kpis"],
  geography:["/company-map","/api/company-map"],
  ingestion:["/data-center","/api/intake","/api/observations","/api/import-runs","/api/factory-data","/api/factory-shifts","/api/factory-operations","/api/factory-analysis"],
  reporting:["/weekly-report","/memory"],
};

export function featureForPath(pathname){
  const path=pathname.replace(/^\/index(?=\/|$)/,"").replace(/\/$/,"")||"/";
  if(/^\/api\/cases\/[^/]+\/scenario$/.test(path))return "laboratory";
  return Object.keys(paths).find(feature=>paths[feature].some(prefix=>path===prefix||path.startsWith(prefix+"/")));
}
