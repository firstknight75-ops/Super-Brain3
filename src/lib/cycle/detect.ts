import {observationPolicy,observationSeverity} from "./observation-policy";
import {createHash,randomUUID} from "node:crypto";
import {db,saveCase} from "./repository";
import {getRules} from "./live-rules";
import {CycleError} from "./actions";
import {daysFrom, topics, type Case, type Topic} from "./domain";
function field(r:Record<string,unknown>,key:string){
  const v=r[key]; if(typeof v!=="string"||!v.trim()||v.length>250)throw new CycleError(422,"راجع الحقل "+key);
  return v.trim();
}
function amount(r:Record<string,unknown>,key:string){
  const v=r[key];if(typeof v!=="number"||!Number.isFinite(v)||v<0||v>1e13)throw new CycleError(422,"راجع قيمة "+key);return v;
}
const followupTasks={
  sales:[],
  stock:[{role:"operations",action:"تحقق من الدفعة والبديل وسعة النقل وسجّل إجراء المخزون."}],
  cash:[{role:"finance",action:"راجع أعمار الذمم والتعرّض الائتماني وسجّل التسوية أو تعديل السقف."}],
  coverage:[{role:"operations",action:"راجع خطة التغطية وتحقق من تنفيذ الزيارات على المسار."}],
  offer:[{role:"marketing",action:"تحقق من الاستهداف والخصم والهدايا وسجّل تكلفة التنفيذ."}],
} as const;

export function observe(r:Record<string,unknown>,actor:string,today:string,inTransaction=false){
  const topic=field(r,"topic") as Topic,subject=field(r,"subject"),date=field(r,"date"),source=field(r,"source");
  if(!Object.hasOwn(topics,topic)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||daysFrom(date,0)!==date||date>today)throw new CycleError(422,"راجع المجال وتاريخ الرصد.");
  const baseline=amount(r,"baseline"),actual=amount(r,"actual");
  const d=db();if(!inTransaction)d.exec("BEGIN IMMEDIATE");
  try{
    d.exec("CREATE TABLE IF NOT EXISTS observations(topic TEXT, subject TEXT,date TEXT, baseline REAL, actual REAL, source TEXT, fingerprint TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(topic,subject,date))");
    const columns=d.prepare("PRAGMA table_info(observations)").all().map(item=>String(item.name));
    if(!columns.includes("version"))d.exec("ALTER TABLE observations ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
    const old=d.prepare("SELECT * FROM observations WHERE topic=? AND subject=? AND date=?").get(topic,subject,date);
    const fingerprint=createHash("sha256").update(JSON.stringify(r)).digest("hex");
    const reason=typeof r.correction==="string"?r.correction.trim():"";
    const changed=!!old&&(Number(old.actual)!==actual||Number(old.baseline)!==baseline||String(old.source)!==source);
    if(old&&old.fingerprint===fingerprint){
      // Resending the identical record is one observation; it has no new effect.
    }else if(old&&changed){
      if(reason.length<12)
        throw new CycleError(409,"يوجد رصد مختلف لهذا اليوم. أرسل تصحيحًا موثقًا بسبب من 12 حرفًا على الأقل ليُحفظ كإصدار.");
      {
      const at=new Date().toISOString();
      const prior=Number(d.prepare("SELECT MAX(version) AS version FROM observation_revisions WHERE topic=? AND subject=? AND date=?")
        .get(topic,subject,date)?.version??0);
      if(!prior)d.prepare("INSERT INTO observation_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(topic,subject,date,1,old.baseline,old.actual,old.source,old.fingerprint,"الرصد الأصلي",actor,at);
      const version=Math.max(prior,1)+1;
      d.prepare("INSERT INTO observation_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(topic,subject,date,version,baseline,actual,source,fingerprint,reason,actor,at);
      d.prepare("UPDATE observations SET baseline=?,actual=?,source=?,fingerprint=?,version=? WHERE topic=? AND subject=? AND date=?")
        .run(baseline,actual,source,fingerprint,version,topic,subject,date);
      d.prepare("UPDATE detections SET baseline=?,actual=? WHERE topic=? AND subject=? AND date=?").run(baseline,actual,topic,subject,date);
      const city=typeof r.city==="string"?r.city.trim():"",zone=typeof r.zone==="string"?r.zone.trim():"";
      const affected=new Set(d.prepare("SELECT DISTINCT case_id FROM detections WHERE topic=? AND subject=? AND date=?")
        .all(topic,subject,date).map(item=>String(item.case_id)));
      const active=d.prepare("SELECT id FROM cases WHERE topic=? AND subjectId=? AND city=? AND zone=? AND stage NOT IN ('closed','rejected')")
        .get(topic,subject,city,zone);
      if(active)affected.add(String(active.id));
      for(const caseId of affected){
        d.prepare("INSERT INTO case_metrics(case_id,date,value,source) VALUES(?,?,?,?) ON CONFLICT(case_id,date) DO UPDATE SET value=excluded.value,source=excluded.source")
          .run(caseId,date,actual,source);
        const last=d.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM decision_log WHERE case_id=?").get(caseId) as {seq:number}|undefined;
        const seq=Number(last?.seq??0)+1;
        d.prepare("INSERT INTO decision_log(case_id,seq,action,actor,at,note,actor_id,event_id) VALUES(?,?,?,?,?,?,?,?)")
          .run(caseId,seq,"تصحيح رصد",actor,at,`${date}: القيمة ${old.actual} ← ${actual} (إصدار ${version}) · ${reason}`,actor,randomUUID());
      }
      }
    }else if(old){
      throw new CycleError(409,"يوجد رصد مختلف لهذا اليوم: نفس التاريخ بعنوان نطاق أو حقول مختلفة.");
    }else{
      d.prepare("INSERT INTO observations(topic,subject,date,baseline,actual,source,fingerprint,version) VALUES(?,?,?,?,?,?,?,1)")
        .run(topic,subject,date,baseline,actual,source,fingerprint);
    }

    if(!old&&d.prepare("SELECT 1 FROM observations WHERE topic=? AND subject=? AND date>?").get(topic,subject,date))throw new CycleError(409,"أرسل الرصد بترتيب التاريخ.");
    // Collect new source scopes without changing legacy matching or merging case history.
    const city=typeof r.city==="string" ? r.city.trim() : "";
    const zone=typeof r.zone==="string" ? r.zone.trim() : "";
    if(!city||!zone)throw new CycleError(422,"راجع المدينة والمنطقة.");
    // Gate is commercial-mode only by design: in commercial mode, a subject code reused
    // across different (city,zone) is rejected (409) to prevent cross-branch case merging.
    // In demo/non-commercial mode the gate is skipped so that ambiguous source keys can be
    // recorded and later surfaced by evaluate-decisions.mjs (ambiguousSourceKeys). This is a
    // deliberate pair with the diagnostic; removing the gate (making the check mandatory
    // everywhere, as originally proposed in C3) would prevent ambiguous keys from ever being
    // recorded in demo mode and would kill the diagnostic + its test coverage.
    // Example ambiguous key: subject "FORK" recorded first in البصرة/المركز then in
    // بغداد/المركز -> rejected in commercial mode, allowed+flagged in demo mode.
    if(process.env.SEZAR_COMMERCIAL==="1"&&city&&zone&&d.prepare(`SELECT 1 FROM observation_location_seen
      WHERE topic=? AND subject=? AND (city<>? OR zone<>?) LIMIT 1`).get(topic,subject,city,zone))
      throw new CycleError(409,"رمز الموضوع مستخدم في نطاق آخر. خصص رمزًا ثابتًا لكل فرع أو منطقة.");
    if(city&&city.length<=250&&zone&&zone.length<=250)
      d.prepare("INSERT OR IGNORE INTO observation_location_seen VALUES(?,?,?,?,?)").run(topic,subject,city,zone,date);
    const rule=getRules(d).find(item=>item.id===topic)!;
    const lookup=d.prepare("SELECT actual,baseline FROM observations WHERE topic=? AND subject=? AND date=?");
    const trigger=rule.enabled && (topic==="sales"?
      Array.from({length:rule.days},(_,offset)=>lookup.get(topic,subject,daysFrom(date,-offset)))
        .every(row=>row&&Number(row.baseline)>0&&Number(row.actual)<Number(row.baseline)*(1-rule.threshold/100)):
      topic==="stock"?actual<rule.threshold&&amount(r,"quantity")>baseline:
      topic==="cash"?actual>baseline*(1+rule.threshold/100):
      topic==="coverage"?actual>=baseline+rule.threshold:actual-baseline>rule.threshold);
    let caseId=d.prepare("SELECT case_id FROM detections WHERE topic=? AND subject=? AND date=?").get(topic,subject,date)?.case_id;
    if(trigger&&!caseId){
      const detection=randomUUID();
      caseId=d.prepare("SELECT id FROM cases WHERE topic=? AND subjectId=? AND city=? AND zone=? AND stage NOT IN ('closed','rejected')").get(topic,subject,city,zone)?.id;
      if(!caseId){
        const margin=amount(r,"margin");if(margin>1)throw new CycleError(422,"الهامش بين صفر وواحد.");
        const id="D-"+randomUUID();
        const c:Case={id,subjectId:subject,detectionId:detection,title:field(r,"title"),product:field(r,"product"),city:field(r,"city"),zone:field(r,"zone"),topic,stage:"proposed",opened:date,version:1,
          baseline:amount(r,"targetIQD"),actual:amount(r,"actualIQD"),previousActual:amount(r,"previousIQD"),margin,severity:"amber",plan:field(r,"plan"),alternative:field(r,"alternative"),budget:amount(r,"budget"),expected:amount(r,"expected"),duration:observationPolicy.initialDuration,
          proofs:[{label:topics[topic],metric:actual+" / "+baseline,effect:0,source,basis:"documented"}],tasks:[{role:"sales",owner:field(r,"owner"),action:field(r,"plan"),due:daysFrom(today,1)},
            ...followupTasks[topic].map(task=>({...task,owner:"",due:daysFrom(today,1)}))],measures:[],log:[{actor,at:new Date().toISOString(),action:"اكتشاف انحراف",note:source}]};
        const settings=process.env.SEZAR_MEASURE_WINDOWS;
        if(settings){
          const offsets=JSON.parse(settings)[topic];
          if(offsets!==undefined){
            if(!Array.isArray(offsets)||!offsets.length||offsets.length>10||offsets.some((v,i)=>!Number.isInteger(v)||v<1||v>365||(i&&v<=offsets[i-1])))throw new CycleError(422,"راجع إعداد نوافذ القياس لهذا المجال.");
            c.windows=offsets;
          }
        }
        if(topic==="offer"&&r.offer&&typeof r.offer==="object"){
          const o=r.offer as Record<string,unknown>;
          c.offer={channel:field(o,"channel"),increasedUnits:amount(o,"units"),contributionUnit:amount(o,"contribution"),directCost:amount(o,"directCost"),discountCost:amount(o,"discountCost"),passed:0,sample:0};
        }
        c.severity=observationSeverity(topic,actual,baseline);
        saveCase(d,c,actor);caseId=id;
      }
      d.prepare("INSERT INTO detections VALUES(?,?,?,?,?,?,?,?)").run(detection,topic,subject,date,source,baseline,actual,caseId);
      d.prepare("INSERT INTO detection_policy VALUES(?,?)").run(detection,JSON.stringify({policyVersion:observationPolicy.version,...rule}));
    }
    const active=caseId??d.prepare("SELECT id FROM cases WHERE topic=? AND subjectId=? AND city=? AND zone=? AND stage NOT IN ('closed','rejected')").get(topic,subject,city,zone)?.id;
    if(active){
      if(r.periodDays!==undefined){
        const periodDays=amount(r,"periodDays");
        if(!Number.isInteger(periodDays)||periodDays<1||periodDays>366)throw new CycleError(422,"حدّد فترة مالية من 1 إلى 366 يوماً.");
        if(!old)d.prepare("INSERT INTO case_periods VALUES(?,?) ON CONFLICT(case_id) DO UPDATE SET period_days=excluded.period_days").run(active,periodDays);
      }
      d.prepare("INSERT OR IGNORE INTO case_metrics SELECT ?,date,actual,source FROM observations WHERE topic=? AND subject=? AND date<=? ORDER BY date DESC LIMIT 730").run(active,topic,subject,date);
      if(!old && r.actualIQD!==undefined&&r.targetIQD!==undefined){
        d.prepare("UPDATE cases SET previousActual=actual,actual=?,baseline=?,version=version+1 WHERE id=? AND opened<?").run(amount(r,"actualIQD"),amount(r,"targetIQD"),active,date);
      }
    }
    if(active&&r.scenario){
      const scenario=r.scenario as Record<string,unknown>;
      if(!["transfer","pricing","demand","expiry","comparison","portfolio","portfolio_batch"].includes(String(scenario.operation))||!scenario.input||typeof scenario.input!=="object"||Array.isArray(scenario.input))throw new CycleError(422,"راجع مدخلات السيناريو.");
      d.prepare("INSERT INTO scenario_inputs VALUES(?,?,?,?) ON CONFLICT(case_id,operation) DO UPDATE SET input=excluded.input, source=excluded.source").run(active,String(scenario.operation),source,JSON.stringify(scenario.input));
    }
    const version=Number(d.prepare("SELECT version FROM observations WHERE topic=? AND subject=? AND date=?")
      .get(topic,subject,date)?.version??1);
    if(!inTransaction)d.exec("COMMIT");
    return {source,date,caseId:caseId??null,version,corrected:changed};
  }catch(e){if(!inTransaction)d.exec("ROLLBACK");throw e;}
}
