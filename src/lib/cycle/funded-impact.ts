import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AccessError } from "@/lib/access/server";
import { mayReadCase } from "@/lib/access/policy";
import type { AppUser } from "@/lib/dcb/types";
import { finalWindow, measurementValue } from "./domain";
import { db, readState } from "./repository";
import type { StrategyDocument } from "./strategy";
import { impactBasisInput } from "./strategy-portfolio";

export const impactInput=z.object({
  workId:z.string().uuid(), fundingId:z.string().uuid(), caseId:z.string().trim().min(1).max(180),
  rationale:z.string().trim().min(12).max(600),
  share:z.number().gt(0).lte(1), basis:impactBasisInput,
  // A repeat of the same case+work is refused unless the caller records a
  // correction; the earlier row stays in the ledger as the previous version.
  correct:z.boolean().optional(),
}).refine(item=>item.basis!=="direct"||item.share===1,{path:["share"],
  message:"الأثر الكامل المنسوب مباشرة يعني نسبة 1."});
type Funding={id:string;title:string;krId:string;workId:string};
type Impact={
  caseId:string;workId:string;fundingId:string;krId:string;reference:string;impact:number;share:number;basis:string;endDay:string;rationale:string;version:number;
};

export function acceptedFunding():Funding[]{
  return db().prepare(`SELECT i.id,i.title,i.node_id AS krId,project.value AS workId
    FROM raid_item i JOIN raid_source s ON s.item_id=i.id, json_each(s.snapshot,'$.ids') project
    WHERE i.status='accepted' AND s.run_id IS NOT NULL ORDER BY i.created_at DESC`).all() as Funding[];
}

export function fundedImpact(user:AppUser){
  const impacts=db().prepare(`SELECT s.case_id AS caseId,s.work_id AS workId,s.funding_id AS fundingId,s.kr_id AS krId,
    s.reference,s.impact,s.share,s.basis,s.end_day AS endDay,s.rationale,s.version
    FROM funded_impact_share s WHERE s.version=(SELECT MAX(t.version) FROM funded_impact_share t
      WHERE t.case_id=s.case_id AND t.work_id=s.work_id) ORDER BY s.end_day DESC`).all() as Impact[];
  if(!impacts.length)return impacts;
  const visible=new Set(readState().cases.filter(record=>mayReadCase(user,record)).map(record=>record.id));
  return impacts.filter(item=>visible.has(item.caseId));
}

export function recordFundedImpact(user:AppUser,input:z.infer<typeof impactInput>,document:StrategyDocument){
  const {caseId,workId,fundingId,rationale,share,basis}=input;
  const state=readState();
  const record=state.cases.find(item=>item.id===caseId&&mayReadCase(user,item));
  const measure=record?.measures.at(-1);
  const work=document.portfolio?.work.find(item=>item.id===workId);
  const objective=document.objectives.find(item=>item.metrics.some(metric=>metric.id===work?.resultId));
  const metric=objective?.metrics.find(item=>item.id===work?.resultId);
  if(!record||!measure||!objective||!metric||!work)throw new AccessError(422,"راجع القضية والعمل والنتيجة المرتبطة به.");
  if(state.mode!=="live"||record.stage!=="closed"||record.measureKind==="daily-sales"||
    measure.offset!==finalWindow(record)||measure.evidencePeriod?.status!=="documented")
    throw new AccessError(422,"اختر قضية حية مغلقة بقياس نهائي موثق للمساهمة الصافية.");
  const {start,end}=measure.evidencePeriod;
  if(start<objective.start||end>objective.end)
    throw new AccessError(422,"فترة دليل القضية تقع خارج فترة الهدف الاستراتيجي.");
  const d=db();
  d.exec("BEGIN IMMEDIATE");
  try{
    const latest=d.prepare("SELECT payload FROM strategy_revisions ORDER BY version DESC LIMIT 1").get();
    const current=latest&&JSON.parse(String(latest.payload)) as StrategyDocument|undefined;
    if(!current?.portfolio?.work.some(item=>item.id===workId&&item.resultId===work.resultId)||
      !current.objectives.some(item=>item.id===objective.id&&item.start===objective.start&&item.end===objective.end))
      throw new AccessError(409,"تغيّرت المحفظة أو فترة الهدف. أعد تحميلها.");
    if(!acceptedFunding().some(item=>item.id===fundingId&&item.workId===workId&&item.krId===work.resultId))
      throw new AccessError(422,"اختر اعتماد تمويل مكتملًا يشمل العمل والنتيجة.");
    if(!d.prepare(`SELECT 1 FROM source_evidence WHERE case_id=? AND kind='measure'
      AND reference=? AND actual=?`).get(record.id,measure.source,measure.actual))
      throw new AccessError(422,"مرجع القياس المستقل غير مسجل للقضية.");
    const prior=d.prepare(`SELECT version FROM funded_impact_share WHERE case_id=? AND work_id=?
      ORDER BY version DESC LIMIT 1`).get(record.id,workId) as {version:number}|undefined;
    if(prior&&!input.correct)
      throw new AccessError(409,"سبق إسناد هذه القضية لهذا العمل. صحّح الإسناد لإنشاء نسخة جديدة.");
    // The ledger is versioned per (case, work): a correction appends a version and
    // the earlier share stays readable. The total guard lives in a database
    // trigger so two writers cannot together exceed 100%.
    const used=d.prepare(`SELECT COALESCE(SUM(s.share),0) AS total FROM funded_impact_share s
      WHERE s.case_id=? AND s.work_id<>? AND s.version=(SELECT MAX(t.version) FROM funded_impact_share t
        WHERE t.case_id=s.case_id AND t.work_id=s.work_id)`).get(record.id,workId) as {total:number};
    if(used.total+share>1.0000001)
      throw new AccessError(422,"مجموع حصص أثر القضية يتجاوز 100٪. عدّل إسناد الأعمال الأخرى أولًا.");
    d.prepare(`INSERT INTO funded_impact_share
      (id,case_id,work_id,kr_id,funding_id,reference,impact,end_day,share,basis,rationale,actor,at,version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),record.id,workId,work.resultId,
      fundingId,measure.source,measurementValue(record,measure.actual),end,share,basis,rationale,
      user.id,new Date().toISOString(),Number(prior?.version??0)+1);
    d.exec("COMMIT");
  }finally{if(d.isTransaction)d.exec("ROLLBACK");}
}
