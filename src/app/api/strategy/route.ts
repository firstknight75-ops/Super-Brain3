import {workGate} from "@/lib/portfolio/storage";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {bodyOf,failed,requirePrincipal,respond} from "@/lib/access/server";
import {mayEditPortfolio,mayEditStrategy,mayReadStrategy} from "@/lib/access/policy";
import {allocateStrategicPortfolio,allocationInput,emptyPortfolio,strategicPortfolio} from "@/lib/cycle/strategy-portfolio";
import {dateInBaghdad} from "@/lib/cycle/domain";
import {measuredObjectives} from "@/lib/portfolio/metrics";
import {acceptedFunding,fundedImpact,impactInput,recordFundedImpact} from "@/lib/cycle/funded-impact";
import type {AppUser} from "@/lib/dcb/types";
import {db} from "@/lib/cycle/repository";
import {strategyDocument,type StrategyDocument} from "@/lib/cycle/strategy";

const update=z.object({version:z.number().int().min(0),document:strategyDocument});
const portfolioUpdate=z.object({version:z.number().int().min(0),portfolio:strategicPortfolio});
const empty:StrategyDocument={vision:"",mission:"",objectives:[]};

function latest(){
  return db().prepare("SELECT version,payload,at FROM strategy_revisions ORDER BY version DESC LIMIT 1").get();
}

function view(user:AppUser){
  const editable=mayEditStrategy(user),editablePortfolio=mayEditPortfolio(user);
  const revision=latest();
  const document=revision?JSON.parse(String(revision.payload)) as StrategyDocument:empty;
  const today=dateInBaghdad();
  const objectives=measuredObjectives(document,today);
  return {document,objectives,editable,editablePortfolio,funding:acceptedFunding(),caseImpact:fundedImpact(user),version:Number(revision?.version??0),updatedAt:revision?.at??null,today};
}

export type StrategyView=ReturnType<typeof view>;

export function GET(request:Request){
  try{
    const user=requirePrincipal(request);
    if(!mayReadStrategy(user))return respond({error:"عرض الاستراتيجية يتطلب صلاحية قيادة على مستوى الشركة."},403);
    return respond(view(user));
  }catch(error){return failed(error);}
}

export async function POST(request:Request){
  try{
    const user=requirePrincipal(request);
    if(!mayReadStrategy(user))return respond({error:"هذه الصلاحية غير متاحة للحساب."},403);
    const body=await bodyOf(request,512*1024);
    const revision=latest();
    const previous:StrategyDocument=revision?JSON.parse(String(revision.payload)):empty;
    if(body.action==="funded-impact"){
      if(!mayEditStrategy(user))return respond({error:"إسناد الأثر المالي للمدير العام."},403);
      const input=impactInput.safeParse(body);
      if(!input.success)return respond({error:"راجع القضية واعتماد التمويل وأساس إسناد الأثر."},422);
      recordFundedImpact(user,input.data,previous);
      return respond(view(user));
    }
    if(body.action==="allocate"){
      const parsed=allocationInput.safeParse(body);
      if(!parsed.success)return respond({error:"راجع النتيجة والميزانية وساعات العمل وخفض الميزانية."},422);
      const {resultId,secondaryId}=parsed.data;
      const results=previous.objectives.flatMap(item=>item.metrics.filter(metric=>metric.kind==="kr"));
      if(!results.some(metric=>metric.id===resultId)||
        secondaryId!==null&&(secondaryId===resultId||!results.some(metric=>metric.id===secondaryId)))
        return respond({error:"اختر نتيجة رئيسية موجودة، ونتيجة أخرى إن أردت مقارنة الأثر الثانوي."},422);
      const allocation=allocateStrategicPortfolio(previous.portfolio??emptyPortfolio,parsed.data);
      if(!allocation)return respond({error:"تجاوزت المحفظة حد التشغيل (100 عمل لكل نتيجة). راجع الأعمال المرشحة."},422);
      if(!mayEditStrategy(user)||!allocation.base.items.length&&!allocation.reduced.items.length)
        return respond({...allocation,runId:null});
      const runId=randomUUID();
      const capture=(plan:typeof allocation.base)=>({...plan,ids:plan.items.map(item=>item.id)});
      db().prepare("INSERT INTO raid_portfolio_run(id,kr_id,payload,actor,at) VALUES (?,?,?,?,?)")
        .run(runId,resultId,JSON.stringify({strategyVersion:Number(revision?.version??0),request:parsed.data,
          result:{base:capture(allocation.base),reduced:capture(allocation.reduced)}}),user.id,new Date().toISOString());
      return respond({...allocation,runId});
    }
    const portfolioEdit=body.action==="portfolio";
    if(portfolioEdit?!mayEditPortfolio(user):!mayEditStrategy(user))
      return respond({error:portfolioEdit?"تعديل المحفظة للمدير العام أو المدير التجاري المخوّل.":"تعديل الاستراتيجية من صلاحية المدير العام."},403);
    const parsed=portfolioEdit?portfolioUpdate.safeParse(body):update.safeParse(body);
    if(!parsed.success){
      const issue=parsed.error.issues[0];
      return respond({error:"راجع الحقول. "+issue.message,field:issue.path},422);
    }
    const {version}=parsed.data;
    const candidate="portfolio" in parsed.data?{...previous,portfolio:parsed.data.portfolio}
      :{...parsed.data.document,portfolio:previous.portfolio};
    const validated=strategyDocument.safeParse(candidate);
    if(!validated.success)return respond({error:validated.error.issues[0].message},422);
    const document=validated.data;
    if(!portfolioEdit&&previous.portfolio?.work.length){
      const oldMetrics=new Map(previous.objectives.flatMap(item=>item.metrics).map(metric=>[metric.id,metric]));
      const measures=new Set(previous.portfolio.work.flatMap(item=>item.secondary?[item.resultId,item.secondary.resultId]:[item.resultId]));
      const unit=(metric:StrategyDocument["objectives"][number]["metrics"][number])=>metric.source.mode==="manual"
        ?metric.source.unit:metric.source.metric==="units"?"وحدة":"د.ع";
      if(document.objectives.some(item=>item.metrics.some(metric=>{
        const old=oldMetrics.get(metric.id);
        return old&&measures.has(metric.id)&&(old.direction!==metric.direction||unit(old)!==unit(metric));
      })))return respond({error:"إعادة تعريف وحدة أو اتجاه نتيجة مرتبطة تحتاج نقل الأعمال إلى نتيجة أخرى أولاً."},422);
    }
    const today=dateInBaghdad();
    if(document.objectives.some(item=>item.metrics.some(metric=>metric.source.mode==="manual"&&
      metric.source.actual!==null&&metric.source.day!==null&&metric.source.day>today))||
      document.portfolio?.work.some(item=>item.observation&&item.observation.day>today))
      return respond({error:"تاريخ القياس اليدوي لا يمكن أن يكون في المستقبل."},422);
    const d=db();
    d.exec("BEGIN IMMEDIATE");
    try{
      if(version!==Number(latest()?.version??0))
        return respond({error:"تم حفظ نسخة أحدث. أعد تحميلها قبل تعديل الاستراتيجية."},409);
      const results=new Set(document.objectives.flatMap(o=>o.metrics.filter(m=>m.kind==="kr").map(m=>m.id)));
      const work=new Map(document.portfolio?.work.map(item=>[item.id,item.resultId])??[]);
      const attributed=[...d.prepare("SELECT work_id,kr_id FROM funded_impact_share").all(),
        ...d.prepare("SELECT work_id,kr_id FROM funded_case_impact").all()];
      if(attributed.some(row=>work.get(String(row.work_id))!==row.kr_id))
        return respond({error:"حافظ على رابط العمل الذي يحمل أثرًا ممولًا موثقًا ونتيجته."},409);
      const pending=d.prepare(`SELECT DISTINCT n.id,n.kind,n.parent_id FROM governance_node n
        JOIN raid_item i ON i.node_id=n.id WHERE i.status IN ('open','submitted')`).all();
      if(pending.some(node=>node.kind==="kr"?!results.has(String(node.id)):work.get(String(node.id))!==node.parent_id))
        return respond({error:"أغلق بنود الحوكمة المفتوحة قبل حذف النتيجة أو حذف العمل أو نقله."},409);
      const gate=workGate(d,previous,document);
      if(gate)return respond({error:gate},409);
      d.prepare("INSERT INTO strategy_revisions(version,payload,actor,at) VALUES (?,?,?,?)")
        .run(version+1,JSON.stringify(document),user.id,new Date().toISOString());
      d.exec("COMMIT");
    }finally{if(d.isTransaction)d.exec("ROLLBACK");}
    return respond(view(user));
  }catch(error){return failed(error);}
}
