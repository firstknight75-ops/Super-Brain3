import type {DatabaseSync} from "node:sqlite";
import {CycleError} from "./actions";
import {observationRuleDefaults} from "./observation-policy";
export function getRules(db:DatabaseSync){
  const saved=db.prepare("SELECT * FROM live_rules").all();
  return observationRuleDefaults.map(r=>{
    const row=saved.find(x=>x.id===r.id);
    return {...r,threshold:row?Number(row.threshold):r.threshold,days:row?Number(row.days):r.days,
      enabled:row?Boolean(row.enabled):true,version:row?Number(row.version):0};
  });
}
export function updateRule(db:DatabaseSync,input:Record<string,unknown>,actor:string){
  const r=getRules(db).find(x=>x.id===input.id);
  const {threshold,days,enabled,version}=input;
  if(!r||typeof threshold!=="number"||!Number.isFinite(threshold)||threshold<0||threshold>r.max||
      typeof days!=="number"||!Number.isInteger(days)||days<1||days>(r.id==="sales"?30:1)||typeof enabled!=="boolean")
    throw new CycleError(422,"راجع حدود القاعدة وعدد الأيام.");
  if(version!==r.version)throw new CycleError(409,"تغيّرت القاعدة. أعد تحميلها.");
  db.prepare("INSERT INTO live_rules VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET threshold=excluded.threshold,days=excluded.days,enabled=excluded.enabled,version=excluded.version")
    .run(r.id,threshold,days,Number(enabled),r.version+1);
  db.prepare("INSERT INTO live_rule_audit VALUES(?,?,?,?,?)").run(r.id,r.version+1,actor,new Date().toISOString(),JSON.stringify({threshold,days,enabled}));
  return getRules(db);
}
