import {manufacturingInput,manufacturingScenario} from "@/lib/cycle/manufacturing-scenario";
import {caseLabForecast,schedule} from "@/lib/cycle/domain";
import {labInput,simulateCaseLab} from "@/lib/cycle/case-lab";
import {demandEvidence} from "@/lib/cycle/demand-evidence";
import type {ScenarioSource} from "@/lib/cycle/scenario-provenance";
import {runScenario} from "@/lib/cycle/scenario-runs";
import {bodyOf,failed,requirePrincipal,respond} from "@/lib/access/server";
import {mayReadCase} from "@/lib/access/policy";
import {db,readState} from "@/lib/cycle/repository";
import {decisionCorePost} from "@/lib/decision-core/server";
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}){
  try{
    if(request.headers.get("sec-fetch-site")==="cross-site")return respond({error:"افتح الحساب من صفحة التطبيق."},403);
    const u=requirePrincipal(request,"core"),{id}=await params;
    const c=readState().cases.find(c=>c.id===id&&mayReadCase(u,c));
    if(!c)return respond({error:"القضية غير متاحة."},404);
    const op=new URL(request.url).searchParams.get("operation")??"";
    if(op==="manufacturing"){
      const parsed=manufacturingInput.safeParse(await bodyOf(request,32*1024));
      if(!parsed.success)return respond({error:"راجع حقل بيانات التصنيع · "+parsed.error.issues[0].path.join(" / ")},422);
      const result=manufacturingScenario(c.id,parsed.data);
      if(!result.selected||result.selected.blockers.length)
        return respond({error:"اختر بديلاً قابلاً للتنفيذ."},422);
      return runScenario(request,async()=>respond({operation:op,engine:result.engine,
        data_reference:parsed.data.source,result}),{record:c,actor:u,input:parsed.data,
        source:{origin:"manual",references:[parsed.data.source]}});
    }
    if(op==="case_lab"){
      const body=await bodyOf(request,32*1024);
      const parsed=labInput.safeParse(body);
      if(!parsed.success)return respond({error:"راجع المدخلات: "+parsed.error.issues[0].path.join(" / ")+" · "+parsed.error.issues[0].message},422);
      const input=parsed.data;
      const result=simulateCaseLab(input);
      if(body.selectedIndex===undefined)return respond({result});
      const selected=typeof body.selectedIndex==="number"&&Number.isInteger(body.selectedIndex)
        ? result.options[body.selectedIndex] : undefined;
      if(!selected)return respond({error:"اختر بديلًا من نتيجة المحاكاة."},422);
      const approved=caseLabForecast(c.approval);
      const followup=body.followup===true;
      if(followup&&(!approved||selected.name!==approved.name||selected.kind!==approved.kind))
        return respond({error:"اختر البديل نفسه كما ورد في القرار المعتمد لتحديث توقعه."},422);
      if(!followup&&selected.blockers.length)
        return respond({error:"اختر بديلًا بلا قيد مانع. راجع الكمية وموعد الوصول والسيولة وتغطية المانح."},422);
      const requiredDays=followup&&approved?approved.days:schedule(c).at(-1);
      if(selected.measureDay!==requiredDays||input.horizon!==selected.measureDay)
        return respond({error:"يجب أن يطابق أفق المحاكاة ويوم القياس نافذة القضية النهائية: "+requiredDays},422);
      return await runScenario(request,async()=>respond({
        operation:followup?"case_lab_followup":op,engine:"case-lab/v3",data_reference:selected.reference,
        result:{...result,selected,...(followup?{approvedRunId:approved?.runId}:{})},
      }),{record:c,actor:u,source:{origin:"manual",references:input.alternatives.flatMap(row=>
        row.donorCoverage?[row.reference,row.donorCoverage.source]:[row.reference]).concat(
        input.contribution?[input.contribution.plan.source,input.contribution.actual.source]:[])},
        input:{...input,selectedIndex:selected.index}});
    }
    let scenario=db().prepare(`SELECT i.source,i.input,r.revision FROM scenario_inputs i
      LEFT JOIN scenario_source_revision r USING(case_id,operation) WHERE i.case_id=? AND i.operation=?`).get(id,op);
    let source:ScenarioSource={origin:"registered-source",sourceRevision:Number(scenario?.revision??0)};
    if(op==="demand")source={...source,quantityUnit:"unverified",quantitySeries:"unverified"};
    if(!scenario&&op==="demand"&&c.topic==="sales"&&c.metrics?.length&&(c.periodDays??1)===1){
      const rows=c.metrics,start=rows[0].date,end=rows.at(-1)!.date;
      const days=Math.floor((Date.parse(end)-Date.parse(start))/86400000)+1;
      if(days>0&&days<=730){
        const history=Array<number|null>(days).fill(null);
        for(const row of rows)history[Math.floor((Date.parse(row.date)-Date.parse(start))/86400000)]=row.value;
        source={origin:"observation-derived",quantityUnit:"unverified",quantitySeries:"unverified",
          period:{start,end,timezone:"Asia/Baghdad"},references:[...new Set(rows.map(row=>row.source))]};
        scenario={source:c.id+" · "+start+" / "+end,input:JSON.stringify({start,history,horizon:c.duration})};
      }
    }
    if(!scenario)return respond({error:"لا توجد مدخلات موثقة لهذه المحاكاة. أرفق سجل الطلب بالوحدات أو قيود المسارات أو مدخلات التسعير مع رصد المصدر."},422);
    const input=JSON.parse(String(scenario.input));
    const evidence=op==="demand"&&source.origin==="registered-source"?demandEvidence(input):undefined;
    if(evidence)source={...source,...evidence};
    if(op==="demand"&&!evidence&&(process.env.SEZAR_REQUIRE_VERIFIED_DEMAND_UNIT==="1"||process.env.SEZAR_COMMERCIAL==="1"))
      return respond({error:"وحدة سجل الطلب غير مثبتة.",input_basis:source},422);
    const workerRequest=new Request(request.url,{method:"POST",headers:{"content-type":"application/json"},signal:request.signal,
      body:JSON.stringify({operation:op,input_mode:"manual",reference:String(scenario.source),input})});
    return await runScenario(workerRequest,decisionCorePost,{record:c,actor:u,source,input,decorate(reply){
      const result=reply.result as {status:string;levels?:number[];daily?:number[][]};
      const last=c.metrics?.at(-1);
      const index=result.levels?.indexOf(.5)??-1;
      let projection;
      if(op==="demand"&&c.topic==="sales"&&c.periodDays===1&&last&&last.value>0&&result.status==="OK"&&index>=0&&result.daily){
        const unitPrice=c.actual/last.value;
        const daily=result.daily.map(row=>Math.max(0,c.baseline-row[index]*unitPrice)*c.margin);
        projection={days:daily.length,exposure:daily.reduce((sum,n)=>sum+n,0),budget:c.budget,source:last.source,
          unitPrice,margin:c.margin,basis:"compatibility-unverified"};
      }
      return {...reply,scenario_input:input,...(op==="demand"?{input_basis:source}:{}),...(projection?{projection}:{})};
    }});
  }catch(e){return failed(e);}
}
