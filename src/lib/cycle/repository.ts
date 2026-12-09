import {portfolioSchema} from "../portfolio/storage";
import {raidMigration} from "@/lib/raid/migration";
import {validDecisionIQD} from "./money";
import {DatabaseSync, type SQLInputValue} from "node:sqlite";
import {createHash, randomUUID} from "node:crypto";
import {dirname, basename, join, resolve} from "node:path";
import {mkdirSync} from "node:fs";
import {apply,CycleError} from "./actions";
import {TransitionRejection} from "./transitions";
import {caseLabForecast,dateInBaghdad,daysFrom,schedule, karradaCaseId, type Case, type State} from "./domain";
import {linkedKarrada, seed} from "./seed";
import {schema, columns} from "./schema";
import {overdueNotices, sweepOverdue} from "./overdue";
import {accountList} from "@/lib/access/server";

type Table = keyof typeof columns;
const children = {tasks:"case_tasks", proofs:"case_proofs", measures:"case_measures", offer:"offers", legacy:"case_legacy", log:"decision_log"} as const;
let connection: DatabaseSync | undefined;
function put(db:DatabaseSync, table:Table, row:object, parent?:string, seq=0) {
  const values:SQLInputValue[]=[];
  const names:string[]=[];
  if(parent){names.push("case_id","seq"); values.push(parent,seq);}
  for(const name of columns[table]){
    names.push(name);
    const value=Reflect.get(row,name);
    values.push(typeof value==="boolean"?Number(value):value??null);
  }
  const update=names.filter(n=>n!=="id").map(n=>`"${n}"=excluded."${n}"`).join(",");
  const conflict=parent?"":` ON CONFLICT(id) DO UPDATE SET ${update}`;
  db.prepare(`INSERT INTO ${table} (${names.map(n=>'"'+n+'"')}) VALUES (${names.map(()=>"?")})${conflict}`).run(...values);
}
function saveCase(db:DatabaseSync,c:Case,actor?:string,fingerprint?:string){
  db.prepare("INSERT OR IGNORE INTO products(name) VALUES(?)").run(c.product);
  db.prepare("INSERT OR IGNORE INTO regions(city,zone) VALUES(?,?)").run(c.city,c.zone);
  if(c.topic==="cash"&&c.subjectId)db.prepare("INSERT OR IGNORE INTO customers(code) VALUES(?)").run(c.subjectId);
  put(db,"cases",c);
  for(const offset of c.windows??[])db.prepare("INSERT OR IGNORE INTO case_windows VALUES(?,?)").run(c.id,offset);
  db.prepare("UPDATE cases SET product_id=(SELECT id FROM products WHERE name=?),region_id=(SELECT id FROM regions WHERE city=? AND zone=?),customer_id=(SELECT id FROM customers WHERE code=?) WHERE id=?").run(c.product,c.city,c.zone,c.topic==="cash"?c.subjectId??null:null,c.id);
  for(const [key,table] of Object.entries(children)){
    const value=Reflect.get(c,key);
    const rows=Array.isArray(value)?value:value?[value]:[];
    let start=0;
    if(table==="decision_log")start=Number(db.prepare("SELECT count(*) AS n FROM decision_log WHERE case_id=?").get(c.id)?.n);
    else db.prepare(`DELETE FROM ${table} WHERE case_id=?`).run(c.id);
    rows.slice(start).forEach((row,i)=>put(db,table,table==="decision_log"?{...row,actor_id:actor,payload_hash:fingerprint,event_id:randomUUID()}:row,c.id,start+i));
  }
}
function readRows(db:DatabaseSync,table:Table){
  return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(r=>Object.fromEntries(Object.entries(r).filter(([,v])=>v!==null)));
}
function load(db:DatabaseSync):State {
  const cases=readRows(db,"cases");
  const index=new Map(cases.map(c=>[c.id,c]));
  for(const [key,table] of Object.entries(children)){
    const single=key==="offer"||key==="legacy";
    if(!single) for(const c of cases) Reflect.set(c,key,[]);
    for(const {case_id,seq,...row} of readRows(db,table)){
      const c=index.get(case_id)!;
      if(single)Reflect.set(c,key,row);else {const rows=Reflect.get(c,key); if(Array.isArray(rows))rows.push(row);}
    }
  }
  for(const {case_id,id,date,source,rule} of db.prepare("SELECT d.case_id,d.id,d.date,d.source,p.rule FROM detections d LEFT JOIN detection_policy p ON p.detection_id=d.id ORDER BY d.date DESC").all()){
    const c=index.get(case_id)!;
    if(!Array.isArray(c.detections))Reflect.set(c,"detections",[]);
    const rows=Reflect.get(c,"detections");if(Array.isArray(rows))rows.push({id,date,source,rule:rule?JSON.parse(String(rule)):undefined,status:c.stage==="rejected"?"ignored":"case_created"});
  }
  for(const {case_id,offset} of db.prepare("SELECT * FROM case_windows ORDER BY offset").all()){
    const c=index.get(case_id)!;if(!Array.isArray(c.windows))Reflect.set(c,"windows",[]);
    const windows=Reflect.get(c,"windows");if(Array.isArray(windows))windows.push(offset);
  }
  for(const {case_id,date,value,source} of db.prepare("SELECT * FROM case_metrics ORDER BY date").all()){
    const c=index.get(case_id); if(!c)continue;
    if(!Array.isArray(c.metrics))Reflect.set(c,"metrics",[]);
    const metrics=Reflect.get(c,"metrics");if(Array.isArray(metrics))metrics.push({date,value,source});
  }
  const mode=db.prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value;
  const evidencePeriods=new Map(db.prepare("SELECT reference,start_day,end_day FROM accepted_measure_period").all().map(row=>[row.reference,row]));
  const casePeriods=new Map(db.prepare("SELECT case_id,period_days FROM case_periods").all().map(row=>[row.case_id,row.period_days]));
  const approvals=db.prepare(`SELECT case_id,run_id,snapshot FROM (
    SELECT case_id,run_id,snapshot,row_number() OVER(PARTITION BY case_id ORDER BY version DESC) AS priority
    FROM approved_choices) WHERE priority=1`).all();
  for(const item of approvals){
    const c=index.get(item.case_id);
    if(c)Reflect.set(c,"approval",{...JSON.parse(String(item.snapshot)),runId:item.run_id});
  }
  const followups=db.prepare(`SELECT case_id,id,snapshot FROM (
    SELECT case_id,id,snapshot,row_number() OVER(
      PARTITION BY case_id,json_extract(snapshot,'$.result.approvedRunId') ORDER BY rowid DESC
    ) AS priority
    FROM scenario_runs WHERE operation='case_lab_followup'
  ) WHERE priority=1`).all();
  for(const item of followups){
    const c=index.get(item.case_id);
    const approval=c&&Reflect.get(c,"approval") as Case["approval"];
    if(!c||!approval?.runId)continue;
    const snapshot=JSON.parse(String(item.snapshot));
    if(snapshot.result?.approvedRunId!==approval.runId)continue;
    const forecast=caseLabForecast({...snapshot,operation:"case_lab",runId:String(item.id)});
    if(forecast)Reflect.set(c,"labFollowup",forecast);
  }
  const runs=db.prepare(`SELECT id,case_id,operation,created,case_version,origin,source_revision,current_revision,has_source,alternative_name FROM (
    SELECT r.id,r.case_id,r.operation,r.created,r.case_version,
      json_extract(r.snapshot,'$.provenance.origin') AS origin,
      CASE WHEN r.operation='case_lab' THEN json_extract(r.snapshot,'$.result.selected.name') END AS alternative_name,
      json_extract(r.snapshot,'$.provenance.sourceRevision') AS source_revision,
      coalesce(v.revision,0) AS current_revision,
      i.case_id IS NOT NULL AS has_source,
      row_number() OVER(PARTITION BY r.case_id ORDER BY r.rowid DESC) AS priority
    FROM scenario_runs r LEFT JOIN scenario_source_revision v USING(case_id,operation)
    LEFT JOIN scenario_inputs i USING(case_id,operation)
    WHERE r.operation<>'case_lab_followup'
  ) WHERE priority<=12 ORDER BY case_id,priority`).all();
  const runsByCase=new Map<unknown,NonNullable<Case["runs"]>>();
  for(const r of runs){
    const c=index.get(r.case_id);
    if(!c)continue;
    const sameCaseVersion=r.case_version===c.version;
    const staleReason=!sameCaseVersion?"case-changed":
      r.source_revision!==null&&r.source_revision!==r.current_revision?"source-changed":
      r.origin==="observation-derived"&&r.has_source?"source-replaced":
      !r.origin?"legacy-origin-unknown":undefined;
    const list=runsByCase.get(r.case_id)??[];
    list.push({id:String(r.id),operation:String(r.operation),created:String(r.created),
      origin:(r.origin??undefined) as NonNullable<Case["runs"]>[number]["origin"],
      current:!staleReason,sameCaseVersion,staleReason,
      alternativeName:typeof r.alternative_name==="string"?r.alternative_name:undefined});
    runsByCase.set(r.case_id,list);
  }
  const correctionsByCase=new Map<unknown,NonNullable<Case["correctionHistory"]>>();
  for(const row of db.prepare("SELECT case_id,version,data FROM correction_archive ORDER BY case_id,version").all()){
    const entries=correctionsByCase.get(row.case_id)??[];
    entries.push({version:Number(row.version),measures:JSON.parse(String(row.data))});
    correctionsByCase.set(row.case_id,entries);
  }
  for(const c of cases){
    Reflect.set(c,"periodDays",casePeriods.get(c.id));
    Reflect.set(c,"runs",runsByCase.get(c.id)??[]);
    Reflect.set(c,"correctionHistory",correctionsByCase.get(c.id)??[]);
    const measures=Reflect.get(c,"measures") as unknown as Case["measures"];
    for(const measure of measures){
      const period=evidencePeriods.get(measure.source);
      measure.evidencePeriod=period?.start_day && period.end_day
        ? {status:"documented",start:String(period.start_day),end:String(period.end_day),timezone:"Asia/Baghdad"}
        : {status:"missing-period"};
    }
    const tasks=Reflect.get(c,"tasks") as unknown as {completedAt?:string}[];
    Reflect.set(c,"measurementStart",mode==="live"?(tasks.length&&tasks.every(t=>t.completedAt)?tasks.map(t=>t.completedAt!).sort().at(-1):undefined):c.assignedAt);
  }
  const visits=readRows(db,"visits").map(v=>v.assigned===undefined?v:{...v,assigned:Boolean(v.assigned)});
  return {cases,visits,requests:{},notifications:overdueNotices(db)} as unknown as State;
}
export function db(){
  if(connection)return connection;
  const cwd=process.cwd();
  const root=basename(cwd)==="standalone"&&basename(dirname(cwd))===".next"?resolve(cwd,"../.."):cwd;
  const path=process.env.SEZAR_CYCLE_DB||join(root,"runtime","decision-cycle.sqlite");
  mkdirSync(dirname(path),{recursive:true});
  const d=new DatabaseSync(path);
  try{
    d.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
    let seededDemo=false;
    if(!d.prepare("SELECT name FROM sqlite_master WHERE name='metadata'").get()){
      d.exec(schema);
      const legacy=d.prepare("SELECT name FROM sqlite_master WHERE name='cycle_state'").get();
      const demo=!!legacy||process.env.SEZAR_DEMO==="1";
      const today=dateInBaghdad();
      const state:State=legacy?JSON.parse(String(d.prepare("SELECT data FROM cycle_state WHERE id=1").get()?.data)):
        demo?seed(today):{cases:[],visits:[],requests:{}};
      if(legacy&&!state.cases.some(c=>c.id===karradaCaseId))state.cases.push(linkedKarrada(today));
      state.cases.forEach(c=>saveCase(d,c));
      state.visits.forEach(v=>put(d,"visits",v));
      for(const [id,value] of Object.entries(state.requests))d.prepare("INSERT INTO requests VALUES (?,?)").run(id,digest(value));
      d.prepare("INSERT INTO metadata VALUES ('mode',?)").run(demo?"demo":"live");
      seededDemo=demo&&!legacy;
      if(legacy)d.exec("DROP TABLE cycle_state");
    }
    d.exec(`
      ${raidMigration}
      ${portfolioSchema}
      CREATE TABLE IF NOT EXISTS strategy_revisions(
        version INTEGER PRIMARY KEY, payload TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS live_rules(id TEXT PRIMARY KEY,threshold REAL NOT NULL,days INTEGER NOT NULL,enabled INTEGER NOT NULL,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS live_rule_audit(id TEXT,version INTEGER,actor TEXT,at TEXT,details TEXT,PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS intake_batches(id TEXT PRIMARY KEY,dataset TEXT NOT NULL,actor TEXT NOT NULL,created TEXT NOT NULL,rows INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS intake_register(dataset TEXT NOT NULL,record_key TEXT NOT NULL,batch_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(dataset,record_key));
      CREATE TABLE IF NOT EXISTS evidence_periods(reference TEXT PRIMARY KEY REFERENCES source_evidence(reference),start_day TEXT NOT NULL,end_day TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS case_periods(case_id TEXT PRIMARY KEY REFERENCES cases(id),period_days INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS transition_rejections(id INTEGER PRIMARY KEY AUTOINCREMENT,case_id TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,from_stage TEXT NOT NULL,reason TEXT NOT NULL,attempted_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS transition_rejections_case ON transition_rejections(case_id,attempted_at DESC);
      CREATE INDEX IF NOT EXISTS transition_rejections_actor ON transition_rejections(actor,attempted_at DESC);
      CREATE TRIGGER IF NOT EXISTS case_periods_range_insert BEFORE INSERT ON case_periods
        WHEN NEW.period_days IS NULL OR NEW.period_days < 1 OR NEW.period_days > 366
        BEGIN SELECT RAISE(ABORT,'case_periods.period_days خارج النطاق'); END;
      CREATE TRIGGER IF NOT EXISTS case_periods_range_update BEFORE UPDATE OF period_days ON case_periods
        WHEN NEW.period_days IS NULL OR NEW.period_days < 1 OR NEW.period_days > 366
        BEGIN SELECT RAISE(ABORT,'case_periods.period_days خارج النطاق'); END;
      CREATE TABLE IF NOT EXISTS correction_archive(case_id TEXT NOT NULL REFERENCES cases(id),version INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(case_id,version));
      CREATE TABLE IF NOT EXISTS scenario_runs(id TEXT PRIMARY KEY,case_id TEXT NOT NULL REFERENCES cases(id),case_version INTEGER NOT NULL,operation TEXT NOT NULL,actor TEXT NOT NULL,created TEXT NOT NULL,snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approved_choices(case_id TEXT NOT NULL REFERENCES cases(id),version INTEGER NOT NULL,run_id TEXT,snapshot TEXT NOT NULL,PRIMARY KEY(case_id,version));
      CREATE TABLE IF NOT EXISTS accepted_measure_period(
        reference TEXT PRIMARY KEY REFERENCES used_references(reference),start_day TEXT,end_day TEXT
      );
      CREATE TABLE IF NOT EXISTS decision_authorization(
        request_id TEXT PRIMARY KEY,case_id TEXT REFERENCES cases(id),action TEXT NOT NULL,
        actor TEXT NOT NULL, at TEXT NOT NULL, context TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observation_location_seen(
        topic TEXT NOT NULL,subject TEXT NOT NULL,city TEXT NOT NULL,zone TEXT NOT NULL,
        first_day TEXT NOT NULL,PRIMARY KEY(topic,subject,city,zone)
      );
      CREATE TABLE IF NOT EXISTS funded_case_impact(
        case_id TEXT PRIMARY KEY REFERENCES cases(id),
        reference TEXT NOT NULL UNIQUE REFERENCES source_evidence(reference),
        work_id TEXT NOT NULL, kr_id TEXT NOT NULL,
        funding_id TEXT NOT NULL REFERENCES raid_item(id),
        impact REAL NOT NULL, end_day TEXT NOT NULL,
        share REAL NOT NULL DEFAULT 1, basis TEXT NOT NULL DEFAULT 'legacy',
        rationale TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS funded_case_impact_no_update BEFORE UPDATE ON funded_case_impact
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER IF NOT EXISTS funded_case_impact_no_delete BEFORE DELETE ON funded_case_impact
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER IF NOT EXISTS funded_impact_share_insert BEFORE INSERT ON funded_case_impact
        WHEN NEW.share IS NULL OR NEW.share <= 0 OR NEW.share > 1
        BEGIN SELECT RAISE(ABORT,'funded_case_impact.share خارج النطاق'); END;
      CREATE TRIGGER IF NOT EXISTS funded_impact_basis_insert BEFORE INSERT ON funded_case_impact
        WHEN NEW.basis IS NULL OR NEW.basis NOT IN ('direct','shared','allocated','estimated')
        BEGIN SELECT RAISE(ABORT,'funded_case_impact.basis غير معروف أو محجوز للسجلات السابقة'); END;
      CREATE TRIGGER IF NOT EXISTS funded_impact_direct_full BEFORE INSERT ON funded_case_impact
        WHEN NEW.basis='direct' AND NEW.share<>1
        BEGIN SELECT RAISE(ABORT,'الأثر المباشر يعني نسبة 1'); END;
      CREATE TABLE IF NOT EXISTS funded_impact_share(
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        work_id TEXT NOT NULL, kr_id TEXT NOT NULL,
        funding_id TEXT NOT NULL,
        reference TEXT NOT NULL,
        impact REAL NOT NULL, end_day TEXT NOT NULL,
        share REAL NOT NULL, basis TEXT NOT NULL,
        rationale TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
        version INTEGER NOT NULL,
        UNIQUE(case_id,work_id,version)
      );
      CREATE TRIGGER IF NOT EXISTS funded_share_no_update BEFORE UPDATE ON funded_impact_share
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER IF NOT EXISTS funded_share_no_delete BEFORE DELETE ON funded_impact_share
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER IF NOT EXISTS funded_share_range BEFORE INSERT ON funded_impact_share
        WHEN NEW.share IS NULL OR NEW.share <= 0 OR NEW.share > 1
        BEGIN SELECT RAISE(ABORT,'funded_impact_share.share خارج النطاق'); END;
      CREATE TRIGGER IF NOT EXISTS funded_share_basis BEFORE INSERT ON funded_impact_share
        WHEN NEW.basis IS NULL OR NEW.basis NOT IN ('direct','shared','allocated','estimated','legacy')
        BEGIN SELECT RAISE(ABORT,'funded_impact_share.basis غير معروف'); END;
      CREATE TRIGGER IF NOT EXISTS funded_share_direct_full BEFORE INSERT ON funded_impact_share
        WHEN NEW.basis='direct' AND NEW.share<>1
        BEGIN SELECT RAISE(ABORT,'الأثر المباشر يعني نسبة 1'); END;
      CREATE TRIGGER IF NOT EXISTS funded_share_total BEFORE INSERT ON funded_impact_share
        WHEN (SELECT COALESCE(SUM(s.share),0) FROM funded_impact_share s
              WHERE s.case_id=NEW.case_id AND s.work_id<>NEW.work_id
                AND s.version=(SELECT MAX(t.version) FROM funded_impact_share t
                               WHERE t.case_id=s.case_id AND t.work_id=s.work_id)) + NEW.share > 1.0000001
        BEGIN SELECT RAISE(ABORT,'مجموع حصص أثر القضية يتجاوز 100٪'); END;
      CREATE TABLE IF NOT EXISTS task_notifications(
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL REFERENCES cases(id),
        task_seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        owner TEXT NOT NULL,
        action TEXT NOT NULL,
        due TEXT NOT NULL,
        days_late INTEGER NOT NULL,
        level INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        escalated_at TEXT,
        resolved_at TEXT,
        UNIQUE(case_id, task_seq)
      );
      CREATE INDEX IF NOT EXISTS task_notifications_open ON task_notifications(case_id, task_seq) WHERE resolved_at IS NULL;
      CREATE TABLE IF NOT EXISTS notification_recipients(
        notification_id TEXT NOT NULL REFERENCES task_notifications(id),
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY(notification_id, account_id, kind)
      );
      -- سجل تمارين الاستيراد داخل زوج القواعد الحيّ، ليُنسخ ويُستعاد مع القضايا.
      CREATE TABLE IF NOT EXISTS import_runs(
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        at TEXT NOT NULL,
        rows INTEGER NOT NULL CHECK(rows >= 0),
        valid INTEGER NOT NULL CHECK(valid >= 0),
        rejected INTEGER NOT NULL CHECK(rejected >= 0),
        reject_reason TEXT NOT NULL DEFAULT '',
        checks TEXT NOT NULL DEFAULT '[]',
        integrity_errors TEXT NOT NULL DEFAULT '[]',
        verdict TEXT NOT NULL CHECK(verdict IN ('accepted','rejected','held')),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS import_runs_created_at ON import_runs(created_at DESC);
      CREATE TABLE IF NOT EXISTS observation_revisions(
        topic TEXT NOT NULL, subject TEXT NOT NULL, date TEXT NOT NULL, version INTEGER NOT NULL,
        baseline REAL NOT NULL, actual REAL NOT NULL, source TEXT NOT NULL, fingerprint TEXT NOT NULL,
        reason TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(topic,subject,date,version)
      );
      CREATE TRIGGER IF NOT EXISTS observation_revisions_no_update BEFORE UPDATE ON observation_revisions
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER IF NOT EXISTS observation_revisions_no_delete BEFORE DELETE ON observation_revisions
        BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TABLE IF NOT EXISTS detection_policy(
        detection_id TEXT PRIMARY KEY REFERENCES detections(id), rule TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scenario_source_revision(
        case_id TEXT NOT NULL,operation TEXT NOT NULL,revision INTEGER NOT NULL,
        PRIMARY KEY(case_id,operation),
        FOREIGN KEY(case_id,operation) REFERENCES scenario_inputs(case_id,operation)
      );
      CREATE TRIGGER IF NOT EXISTS scenario_source_insert AFTER INSERT ON scenario_inputs BEGIN
        INSERT INTO scenario_source_revision VALUES(NEW.case_id,NEW.operation,1);
      END;
      CREATE TRIGGER IF NOT EXISTS scenario_source_update AFTER UPDATE OF source,input ON scenario_inputs
      WHEN OLD.source IS NOT NEW.source OR OLD.input IS NOT NEW.input BEGIN
        INSERT INTO scenario_source_revision VALUES(NEW.case_id,NEW.operation,1)
        ON CONFLICT(case_id,operation) DO UPDATE SET revision=revision+1;
      END;

    `);
    if(!d.prepare("PRAGMA table_info(case_tasks)").all().some(x=>x.name==="ownerId"))d.exec("ALTER TABLE case_tasks ADD COLUMN ownerId TEXT");
    if(!d.prepare("PRAGMA table_info(task_notifications)").all().some(x=>x.name==="assignee_id"))d.exec("ALTER TABLE task_notifications ADD COLUMN assignee_id TEXT");
    if(!d.prepare("PRAGMA table_info(scenario_runs)").all().some(x=>x.name==="input_fingerprint"))d.exec("ALTER TABLE scenario_runs ADD COLUMN input_fingerprint TEXT");
    if(!d.prepare("PRAGMA table_info(scenario_runs)").all().some(x=>x.name==="origin"))d.exec("ALTER TABLE scenario_runs ADD COLUMN origin TEXT");
    if(String(d.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='scenario_runs_input'").get()?.sql??"").includes("WHERE"))d.exec("DROP INDEX scenario_runs_input");
    const runIndex=String(d.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='scenario_runs_input'").get()?.sql??"");
    if(runIndex&&!runIndex.includes("origin"))d.exec("DROP INDEX scenario_runs_input");
    const impactColumns=d.prepare("PRAGMA table_info(funded_case_impact)").all().map(x=>String(x.name));
    if(!impactColumns.includes("share"))d.exec("ALTER TABLE funded_case_impact ADD COLUMN share REAL NOT NULL DEFAULT 1");
    if(!impactColumns.includes("basis"))d.exec("ALTER TABLE funded_case_impact ADD COLUMN basis TEXT NOT NULL DEFAULT 'legacy'");
    // Each legacy single-work attribution becomes version 1 of the share ledger,
    // so old cases keep their recorded share and can gain further works later.
    d.exec(`INSERT OR IGNORE INTO funded_impact_share
      (id,case_id,work_id,kr_id,funding_id,reference,impact,end_day,share,basis,rationale,actor,at,version)
      SELECT 'legacy-'||case_id,case_id,work_id,kr_id,funding_id,reference,impact,end_day,share,basis,rationale,actor,at,1
      FROM funded_case_impact`);
    const caseColumns=d.prepare("PRAGMA table_info(cases)").all().map(x=>String(x.name));
    if(caseColumns.includes("topic")&&caseColumns.includes("subjectId")&&caseColumns.includes("city")&&caseColumns.includes("zone"))
      // active_subject: فهرس فريد على (topic,subjectId,city,zone) للقضايا النشطة.
      // ملاحظة: 'closed'/'rejected' مستبعدة — الإغلاق/الرفض يحرّر المفتاح،
      // لذا يمكن إعادة استخدام subject (نفس الموضوع+المدينة+المنطقة) بعد الإغلاق.
      // retry (impact→approved) لا تُخرج من الفهرس (impact غير terminal).
      d.exec("DROP INDEX IF EXISTS active_subject; CREATE UNIQUE INDEX IF NOT EXISTS active_subject ON cases(topic,subjectId,city,zone) WHERE subjectId IS NOT NULL AND stage NOT IN ('closed','rejected');");
    d.exec("DROP INDEX IF EXISTS scenario_runs_input");
    d.exec(`UPDATE OR IGNORE scenario_runs SET input_fingerprint=json_extract(snapshot,'$.provenance.inputFingerprint')
      WHERE input_fingerprint IS NULL AND json_extract(snapshot,'$.provenance.inputFingerprint') IS NOT NULL;`);
    d.exec(`UPDATE OR IGNORE scenario_runs SET origin=json_extract(snapshot,'$.provenance.origin')
      WHERE origin IS NULL AND json_extract(snapshot,'$.provenance.origin') IS NOT NULL;`);
    d.exec("CREATE UNIQUE INDEX IF NOT EXISTS scenario_runs_input ON scenario_runs(case_id,case_version,operation,actor,origin,input_fingerprint);");
    if(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='case_measures'").get())
      d.exec("CREATE UNIQUE INDEX IF NOT EXISTS case_measures_case_offset ON case_measures(case_id,\"offset\");");
    if(seededDemo)seedDemoReference(d,dateInBaghdad());
    d.exec("COMMIT");connection=d;return d;
  }catch(e){d.close();throw e;}
}
function digest(text:string){return createHash("sha256").update(text).digest("hex");}
function current(d:DatabaseSync,state:State){
  const mode=d.prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value;
  const exempt=mode==="demo"&&d.prepare("SELECT value FROM metadata WHERE key='demo.exemptProofSeparation'").get()?.value==="true";
  return {today:dateInBaghdad(),mode,demoExemptProofSeparation:exempt,cases:state.cases,visits:state.visits,notifications:state.notifications??[]};
}
export function readState(){
  const d=db();d.exec("BEGIN IMMEDIATE");
  try{// كل قراءة تُشغّل كنس المتأخرات؛ مفتاح (case_id, task_seq) يمنع أي تكرار.
    sweepOverdue(d,dateInBaghdad(),new Date().toISOString(),accountList().users);
    const result=current(d,load(d));d.exec("COMMIT");return result;}catch(e){d.exec("ROLLBACK");throw e;}
}
/** Mode of the fiscal database: demo for seeded workbooks, live for company records. */
export function cycleMode(){
  return db().prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value as string|undefined;
}
// الشاشات تكنس المتأخرات عند كل قراءة؛ لكن الإشعار والتصعيد يجب أن يصلا حتى لو لم يفتح أحدٌ شاشة،
// فيستدعي المجدول هذا المدخل. الكنس نفسه idempotent، فإعادة التشغيل أو التقاطع لا تُكرِّر صفًا.
export function sweepOverdueNow(){
  const d=db();d.exec("BEGIN IMMEDIATE");
  try{const result=sweepOverdue(d,dateInBaghdad(),new Date().toISOString(),accountList().users);d.exec("COMMIT");return result;}
  catch(e){d.exec("ROLLBACK");throw e;}
}
export function transact(command:Record<string,unknown>){
  const d=db();d.exec("BEGIN IMMEDIATE");
  try{
    const state=load(d);
    const request=String(command.request);
    const {authorization,...originalCommand}=command;
    const fingerprint=digest(JSON.stringify(originalCommand));
    const prior=d.prepare("SELECT fingerprint FROM requests WHERE id=?").get(request);
    if(prior)state.requests[request]=prior.fingerprint===fingerprint?JSON.stringify(command):"conflict";
    const mode=d.prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value;
    const exempt=mode==="demo"&&d.prepare("SELECT value FROM metadata WHERE key='demo.exemptProofSeparation'").get()?.value==="true";
    const isLab=["case_lab","manufacturing"].includes(state.cases.find(c=>c.id===command.id)?.approval?.operation??"");
    const enforce=isLab||!exempt;
    if(!prior&&(command.action==="proof"||command.action==="measure")&&enforce){
      const record=d.prepare("SELECT * FROM source_evidence WHERE reference=? AND case_id=? AND kind=?").get(String(command.source),String(command.id),String(command.action));
      if(!record||record.provider===command.accountId||(command.action==="proof"?record.role!==command.role:record.actual!==command.actual))throw new CycleError(422,"المرجع لا يطابق مستنداً مستقلاً مسجلاً لهذه القضية والإجراء.");
    }
    if(!prior&&(command.action==="proof"||command.action==="measure")){
      const ref=String(command.source??"").trim();
      if(d.prepare("SELECT 1 FROM used_references WHERE reference=?").get(ref))throw new CycleError(422,"استُخدم المرجع في دورة سابقة.");
      if(state.cases.some(c=>c.id===command.id))d.prepare("INSERT INTO used_references VALUES(?,?)").run(ref,String(command.id));
    }
    const selectedCase=state.cases.find(c=>c.id===command.id);
    if(!prior&&selectedCase&&command.action==="approve"){
      const runId=typeof command.runId==="string"&&command.runId?command.runId:null;
      const run=runId?d.prepare("SELECT * FROM scenario_runs WHERE id=? AND case_id=? AND case_version=?")
        .get(runId,selectedCase.id,selectedCase.version):undefined;
      if(runId&&!run)throw new CycleError(409,"أعد حساب السيناريو بعد آخر تعديل للقضية.");
      if(!runId&&selectedCase.runs?.some(r=>r.sameCaseVersion))throw new CycleError(422,"اختر نتيجة المختبر التي تريد اعتمادها.");
      if(run){
        if(run.operation==="case_lab_followup")throw new CycleError(422,"تحديث التوقع لا يُعتمد بدل اللقطة المجمّدة.");
        if(run.operation==="case_lab"){
          const selected=JSON.parse(String(run.snapshot)).result?.selected;
          if(!selected||selected.measureDay!==schedule(selectedCase).at(-1)||!selected.affordable||selected.contested||selected.blockers?.length)
            throw new CycleError(409,"لم يعد بديل المختبر صالحًا للاعتماد.");
        }
        const {approvedBudget,approvedTarget}=command;
        if(!validDecisionIQD(approvedBudget)||!validDecisionIQD(approvedTarget,1))
          throw new CycleError(422,"ثبّت الميزانية وهدف القياس للنتيجة المعتمدة.");
        if(run.operation==="manufacturing"){
          const selected=JSON.parse(String(run.snapshot)).result?.selected;
          if(!selected||selected.blockers?.length)
            throw new CycleError(409,"اختر بديل تصنيع قابلاً للتنفيذ.");
          if(approvedBudget<selected.cost)
            throw new CycleError(422,"الميزانية المعتمدة أقل من تكلفة البديل المختار.");
        }
        selectedCase.budget=approvedBudget;
        selectedCase.expected=approvedTarget;
      }
      const snapshot={...run?JSON.parse(String(run.snapshot)):{},operation:run?.operation,
        approvalAudit:authorization,approvedAt:new Date().toISOString(),
        approvalBasis:runId?selectedCase.runs?.find(entry=>entry.id===runId)?.staleReason??"current-or-unlisted":"plan-only",
        plan:selectedCase.plan,expected:selectedCase.expected,budget:selectedCase.budget,windows:selectedCase.windows,
        baseline:selectedCase.baseline,actual:selectedCase.actual,margin:selectedCase.margin,periodDays:selectedCase.periodDays};
      d.prepare("INSERT INTO approved_choices VALUES(?,?,?,?)").run(selectedCase.id,selectedCase.version+1,runId,JSON.stringify(snapshot));
      selectedCase.approval={...snapshot,runId:runId??undefined};
    }
    if(!prior&&selectedCase&&command.action==="retry"){
      d.prepare("INSERT INTO correction_archive VALUES(?,?,?)").run(selectedCase.id,selectedCase.version,JSON.stringify(selectedCase.measures));
    }
    if(!prior&&selectedCase&&command.action==="measure"){
      const referenceForMeasure=String(command.source??"").trim();
      const period=d.prepare("SELECT start_day,end_day FROM evidence_periods WHERE reference=?").get(referenceForMeasure);
      if(["case_lab","manufacturing"].includes(selectedCase.approval?.operation??"")){
        const origin=selectedCase.approval.provenance?.references??[];
        const forecastReference=d.prepare(`SELECT 1 FROM scenario_runs r,
          json_each(r.snapshot,'$.provenance.references') ref
          WHERE r.case_id=? AND r.operation='case_lab_followup' AND ref.value=? LIMIT 1`)
          .get(selectedCase.id,referenceForMeasure);
        if(!period||origin.includes(referenceForMeasure)||forecastReference)
          throw new CycleError(422,"أرفق دليلًا مستقلًا عن مدخلات المختبر ويحتوي على فترة موثقة.");
      }
      if(!period&&(process.env.SEZAR_REQUIRE_MEASURE_PERIOD==="1"||process.env.SEZAR_COMMERCIAL==="1")&&current(d,state).mode==="live")
        throw new CycleError(422,"فترة مستند القياس مطلوبة.");
      if(period&&selectedCase.measurementStart&&
        (typeof command.offset!=="number"||!Number.isInteger(command.offset)||command.offset<1||command.offset>365||
        period.start_day!==selectedCase.measurementStart||period.end_day!==daysFrom(selectedCase.measurementStart,command.offset)))
        throw new CycleError(422,"فترة المستند لا تطابق نافذة القياس من تاريخ التنفيذ.");
      const reference=String(command.source??"").trim();
      if(d.prepare("SELECT 1 FROM used_references WHERE reference=?").get(reference))
        d.prepare("INSERT INTO accepted_measure_period VALUES(?,?,?)").run(reference,period?.start_day??null,period?.end_day??null);
    }
    apply(state,command,dateInBaghdad(),new Date().toISOString());
    if(!prior){
      const c=state.cases.find(c=>c.id===command.id);
      if(c){
        saveCase(d,c,String(command.accountId),fingerprint);
        if(command.action==="set-period"&&typeof c.periodDays==="number")
          d.prepare("INSERT INTO case_periods VALUES(?,?) ON CONFLICT(case_id) DO UPDATE SET period_days=excluded.period_days").run(c.id,c.periodDays);
        if(command.action==="retry"){
          const carryMeasurement=c.approval?.operation==="case_lab"
            ? {operation:"case_lab",provenance:c.approval.provenance} : {};
          const snapshot={...carryMeasurement,plan:c.plan,expected:c.expected,budget:c.budget,windows:c.windows,
            baseline:c.baseline,actual:c.actual,margin:c.margin,periodDays:c.periodDays};
          d.prepare("INSERT INTO approved_choices VALUES(?,?,NULL,?)").run(c.id,c.version,JSON.stringify(snapshot));
        }
      }
      else state.visits.filter(v=>v.id===command.id||v.city===command.city).forEach(v=>put(d,"visits",v));
      d.prepare("INSERT INTO requests VALUES (?,?)").run(request,fingerprint);
      if(authorization)d.prepare("INSERT INTO decision_authorization VALUES(?,?,?,?,?,?)").run(
        request,selectedCase?.id??null,String(command.action),String(command.accountId),new Date().toISOString(),JSON.stringify(authorization));
    }
    const result=current(d,state);d.exec("COMMIT");return result;
     }catch(e){
     try{d.exec("ROLLBACK");}catch{}
     if(e instanceof TransitionRejection){
       const r=e as {details:{caseId:string;actor:string;action:string;fromStage:string;reason:string};status:number};
       try{d.prepare("INSERT INTO transition_rejections(case_id,actor,action,from_stage,reason,attempted_at) VALUES(?,?,?,?,?,?)").run(r.details.caseId,r.details.actor,r.details.action,r.details.fromStage,r.details.reason,new Date().toISOString());}catch(logErr){console.error("rejection log failed",logErr);}
     }
     throw e;
   }
}
export {saveCase};

/** بيانات عرض مرجعية: مدة قياس لكل قضية مفتوحة، وهدف استراتيجي بمؤشرات يدوية. تُزرع في وضع DEMO فقط. */
function seedDemoReference(d:DatabaseSync,today:string){
  const periods:Record<string,number>={"D-BAS-01":30,"D-MOS-02":30,"D-BGD-03":30,"D-SUL-04":14,"D-NAJ-05":30,"D-ERB-06":30};
  const put=d.prepare("INSERT OR IGNORE INTO case_periods VALUES(?,?)");
  for(const [id,days] of Object.entries(periods))if(d.prepare("SELECT 1 FROM cases WHERE id=?").get(id))put.run(id,days);
  if(d.prepare("SELECT 1 FROM strategy_revisions").get())return;
  const year=today.slice(0,4),id=()=>randomUUID();
  const manual=(unit:string,actual:number|null,day:string|null,reference:string)=>({mode:"manual" as const,unit,actual,day,reference});
  const doc={
    vision:"أن نكون الخيار الأول في التوزيع المبرّد في العراق. (بيانات عرض)",
    mission:"قرار تجاري موثّق وقابل للقياس في كل مدينة. (بيانات عرض)",
    objectives:[
      {id:id(),title:"استعادة المبيعات في الجنوب",owner:"المدير التجاري",start:year+"-01-01",end:year+"-12-31",metrics:[
        {id:id(),title:"إيراد البصرة الشهري (مليون د.ع)",kind:"kr" as const,direction:"increase" as const,baseline:89,target:137,source:manual("مليون د.ع",112,today,"DEMO-KR-BAS")},
        {id:id(),title:"نسبة الحسابات المزارة",kind:"kpi" as const,direction:"increase" as const,baseline:58,target:90,source:manual("٪",71,today,"DEMO-KPI-VISIT")}]},
      {id:id(),title:"تحسين التحصيل",owner:"المدير المالي",start:year+"-01-01",end:year+"-12-31",metrics:[
        {id:id(),title:"متوسط أيام التحصيل",kind:"kr" as const,direction:"decrease" as const,baseline:62,target:40,source:manual("يوم",51,today,"DEMO-KR-DSO")}]},
    ],
  };
  d.prepare("INSERT INTO strategy_revisions(version,payload,actor,at) VALUES (1,?,?,?)").run(JSON.stringify(doc),"demo",today);
}
