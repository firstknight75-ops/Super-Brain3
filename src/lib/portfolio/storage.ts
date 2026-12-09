import type {DatabaseSync} from "node:sqlite";
import type {StrategyDocument} from "../cycle/strategy";

export const portfolioSchema=`
CREATE TABLE IF NOT EXISTS portfolio_unit (id TEXT PRIMARY KEY,name TEXT NOT NULL,parent TEXT REFERENCES portfolio_unit(id));
CREATE UNIQUE INDEX IF NOT EXISTS portfolio_unit_name ON portfolio_unit(COALESCE(parent,''),name);
CREATE TABLE IF NOT EXISTS portfolio_role_unit (role TEXT PRIMARY KEY REFERENCES functional_role(id),unit TEXT NOT NULL REFERENCES portfolio_unit(id));
CREATE TABLE IF NOT EXISTS portfolio_plan (work TEXT PRIMARY KEY, parent TEXT, unit TEXT REFERENCES portfolio_unit(id), start TEXT, due TEXT);
CREATE TABLE IF NOT EXISTS portfolio_activity (
 id TEXT PRIMARY KEY,work TEXT NOT NULL,label TEXT NOT NULL,kind TEXT NOT NULL,due TEXT NOT NULL,
 role TEXT REFERENCES functional_role(id),state TEXT NOT NULL,proof TEXT NOT NULL DEFAULT '',updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS portfolio_activity_work ON portfolio_activity(work);
CREATE TABLE IF NOT EXISTS portfolio_dependency (before TEXT NOT NULL,after TEXT NOT NULL,why TEXT NOT NULL,PRIMARY KEY(before,after));
CREATE TABLE IF NOT EXISTS portfolio_benefit (
 id TEXT PRIMARY KEY,work TEXT NOT NULL,label TEXT NOT NULL,unit TEXT NOT NULL,due TEXT NOT NULL,
 baseline REAL NOT NULL,target REAL NOT NULL,direction TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS portfolio_reading (
 entity TEXT NOT NULL,kind TEXT NOT NULL,day TEXT NOT NULL,actual REAL NOT NULL,reference TEXT NOT NULL,
 actor TEXT NOT NULL, PRIMARY KEY(entity,kind,day));
CREATE TABLE IF NOT EXISTS portfolio_event (
 seq INTEGER PRIMARY KEY,entity TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS portfolio_seen(user TEXT NOT NULL,alert TEXT NOT NULL,PRIMARY KEY(user,alert));
CREATE TABLE IF NOT EXISTS portfolio_board(user TEXT NOT NULL,view TEXT NOT NULL,unit TEXT,widgets TEXT NOT NULL,PRIMARY KEY(user,view));
CREATE TABLE IF NOT EXISTS portfolio_snapshot(day TEXT PRIMARY KEY,at TEXT NOT NULL,metrics TEXT NOT NULL);
`;

export function workGate(d:DatabaseSync,previous:StrategyDocument,next:StrategyDocument){
  const before=new Map(previous.portfolio?.work.map(w=>[w.id,w])??[]);
  const after=new Map(next.portfolio?.work.map(w=>[w.id,w])??[]);
  const activities=d.prepare("SELECT id,work,state FROM portfolio_activity").all();
  const edges=d.prepare("SELECT before,after FROM portfolio_dependency").all();
  const plans=d.prepare("SELECT work,parent FROM portfolio_plan").all();
  const tracked=(id:string)=>activities.some(a=>a.work===id)||plans.some(p=>p.work===id||p.parent===id)||
    edges.some(e=>e.before===id||e.after===id)||!!d.prepare("SELECT 1 FROM portfolio_benefit WHERE work=? LIMIT 1").get(id);
  const oldMetrics=new Map(previous.objectives.flatMap(o=>o.metrics.map(m=>[m.id,m] as const)));
  const newMetrics=new Map(next.objectives.flatMap(o=>o.metrics.map(m=>[m.id,m] as const)));
  const measured=d.prepare("SELECT DISTINCT entity FROM portfolio_reading WHERE kind='metric'").all();
  for(const {entity} of measured){
    const old=oldMetrics.get(String(entity)),current=newMetrics.get(String(entity));
    if(!old)continue;
    if(!current||old.source.mode!=="manual"||current.source.mode!=="manual"||
      old.source.unit!==current.source.unit||old.direction!==current.direction)
      return "حافظ على تعريف ووحدة واتجاه المؤشر صاحب القراءات التاريخية.";
  }
  for(const plan of plans){
    const parent=plan.parent&&after.get(String(plan.parent));
    const child=after.get(String(plan.work));
    if(parent&&child&&parent.resultId!==child.resultId)
      return "أبقِ العمل والعمل الأعلى مرتبطين بالنتيجة نفسها أو فك الارتباط قبل نقله.";
  }
  const done=(id:string)=>after.get(id)?.status==="complete"||activities.some(a=>a.id===id&&a.state==="done");
  for(const item of before.values()){
    const current=after.get(item.id);
    if((!current||current.kind!==item.kind)&&tracked(item.id))return "يوجد سجل تنفيذ مرتبط بهذا العمل. فك الارتباطات قبل حذف العمل أو تغيير نوعه.";
    if(item.status==="complete"&&current?.status!=="complete"&&
      edges.some(e=>e.before===item.id&&done(String(e.after))))return "هناك بند مكتمل يعتمد على هذا العمل.";
  }
  for(const item of after.values()){
    if(item.status!=="complete")continue;
    if(activities.some(a=>a.work===item.id&&a.state!=="done")||
      edges.some(e=>e.after===item.id&&!done(String(e.before)))||
      plans.some(p=>p.parent===item.id&&after.get(String(p.work))?.status!=="complete"))
      return "أكمل الأنشطة والأعمال التابعة والتبعيات قبل إغلاق العمل.";
  }
  return null;
}
