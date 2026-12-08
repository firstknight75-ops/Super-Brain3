import {commercialHandoff,raisedCaseEvent} from "./domain";
import {validDecisionIQD} from "./money";
import {schedule,finalWindow, daysFrom, measureMet, roles, terminal, type Case, type Role, type State } from "./domain";
import { findTransition, TransitionRejection, type CaseAction } from "./transitions";

export class CycleError extends Error {
  constructor(public status:number, message:string) { super(message); }
}
function need(check:unknown,message:string,status=422):asserts check {
  if(!check) throw new CycleError(status,message);
}
function note(value:unknown,name:string) {
  need(typeof value==="string"&&value.trim().length>0&&value.trim().length<=250,`أدخل ${name} بحد أقصى 250 محرفاً.`);
  return value.trim();
}
function integer(value:unknown, max:number) {
  need(validDecisionIQD(value,0,max),"راجع المبلغ المدخل.");
  return value;
}
function only(role:Role,allowed:Role) { need(role===allowed,`الإجراء من اختصاص ${roles[allowed].label} في العرض.`,403); }
function reject(caseId:string,actor:string,action:string,fromStage:State["cases"][number]["stage"],reason:"wrong-stage"|"wrong-role"|"guard-failed"|"version-conflict",status:number,message:string):never {
  throw new TransitionRejection({caseId,actor,action,fromStage,reason},status,message);
}

function event(c:Case,actor:string,at:string,action:string,detail:string) {
  c.log.push({actor,at,action,note:detail}); c.version++;
}
export function apply(state:State, command:Record<string,unknown>,today:string,at:string) {
  const role=command.role;
  need(typeof role==="string"&&Object.hasOwn(roles,role),"اختر منظور عرض معروف.",403);
  const actor=role as Role;
  const actorName=typeof command.actorLabel==="string"?command.actorLabel:roles[actor].person;
  const action=note(command.action,"الإجراء");
  const request=command.request;
  need(typeof request==="string"&&/^[a-f0-9-]{36}$/i.test(request),"معرّف الطلب غير صالح.");
  const encoded=JSON.stringify(command);
  if(Object.hasOwn(state.requests,request)) {
    need(state.requests[request]===encoded,"معرّف الطلب مرتبط بإجراء مختلف.",409);
    return state;
  }
  if(action==="visits-assign") {
    only(actor,"sales");
    const city=note(command.city,"المدينة");
    const list=state.visits.filter(row=>row.city===city).sort((a,b)=>b.risk-a.risk||a.id.localeCompare(b.id)).slice(0,15);
    need(list.length>0,"لا توجد زيارات مجدولة لهذه المدينة.");
    list.forEach(row=>{ row.assigned=true; });
  } else if(action==="visit-proof") {
    only(actor,"sales");
    const row=state.visits.find(x=>x.id===command.id);
    need(row?.assigned,"كلّف الزيارة أولاً.",409);
    need(!row.sold,"وثّق الأثر من قبل.",409);
    const sold=integer(command.sold,1e11);
    row.proof=note(command.source,"مرجع الزيارة أو الفاتورة");
    row.sold=sold;
    if(sold===0) row.noSale=note(command.reason,"سبب عدم البيع");
    else delete row.noSale;
  } else {
    const c=state.cases.find(x=>x.id===command.id);
    need(c,"القضية غير موجودة.",404);
    const caseId=String(command.id);
    const accountId=typeof command.accountId==="string"?command.accountId:"";
    if(c.version!==command.version) reject(caseId,actor,action,c.stage,"version-conflict",409,"تغيرت القضية. حدّثها قبل إرسال الإجراء.");
    const transition=findTransition(action as CaseAction,c.stage);
    if(!transition) reject(caseId,actor,action,c.stage,"wrong-stage",409,"الإجراء غير مسموح في هذه المرحلة.");
    if(!transition.roles(actor,accountId,c)) reject(caseId,actor,action,c.stage,"wrong-role",403,"لا تملك صلاحية هذا الإجراء.");
    if(action==="raise-case"){
      need(!commercialHandoff(c),"القضية مرفوعة بالفعل.",409);
      event(c,actorName,at,raisedCaseEvent,note(command.note,"ملخص الرفع"));
    }else if(action==="request-opinion"){
      need(c.stage==="proposed","خرجت القضية من مرحلة المراجعة.",409);
      event(c,actorName,at,"طلب رأي المالية",note(command.note,"سؤال المالك"));
    } else if(action==="finance-review"){
      need(c.stage==="proposed","انتهت مراجعة المقترح.",409);
      const review=note(command.note,"الرأي المالي");
      if(c.offer&&command.recommendation!==undefined){
        need(command.recommendation==="approve"||command.recommendation==="revise","اختر نتيجة المراجعة المالية.");
        event(c,actorName,at,"رأي المالية",(command.recommendation==="approve"?"موافقة مالية: ":"إعادة للمراجعة: ")+review);
      }else event(c,actorName,at,"رأي المالية",review);
    } else if(action==="approve"||action==="reject"||action==="change"){
      need(c.stage==="proposed","القضية خرجت من مرحلة المراجعة.",409);
      if(action==="approve") {
        if(c.offer) need(!state.cases.some(prior=>prior.id!==c.id&&prior.stage==="closed"&&prior.city===c.city&&prior.product===c.product&&prior.offer?.channel===c.offer?.channel&&prior.measures.length&&prior.measures.at(-1)!.actual<prior.budget),"هناك عرض مماثل انتهى بخسارة. عدّل الاستهداف قبل الاعتماد.");
        c.stage="approved"; c.approvedAt=today;
        event(c,actorName,at,"اعتماد الخطة",c.plan);
      } else if(action==="reject") {
        c.stage="rejected";event(c,actorName,at,"رفض الخطة",note(command.note,"سبب الرفض"));
      } else {
        c.plan=note(command.note,"الخطة المعدلة");event(c,actorName,at,"تعديل الخطة",c.plan);
      }
    } else if(action==="assign") {
      need(c.stage==="approved"||c.stage==="assigned","اعتمد الخطة أولاً.",409);
      const reassign=c.stage==="assigned";
      const entries=command.tasks;
      need(Array.isArray(entries)&&entries.length===c.tasks.length,"حدّد مكلفاً وموعداً لكل إجراء.");
      for(const task of c.tasks) {
        const t=entries.find(x=>x?.role===task.role);
        task.owner=note(t?.owner,"اسم المكلف");
        task.ownerId=typeof t?.ownerId==="string"?t?.ownerId:undefined;
        need(task.owner.length<=90,"اسم المكلف يتجاوز 90 محرفاً.");
        const due=t?.due;
        need(typeof due==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(due)&&due>=today&&due<=daysFrom(today,90),"موعد التكليف يجب أن يقع خلال 90 يوماً قادمة.");
        const parsed=new Date(due+"T00:00:00Z");
        need(Number.isFinite(+parsed)&&parsed.toISOString().slice(0,10)===due,"موعد التكليف غير صالح.");
        task.due=due;
      }
      c.assignedAt=today;c.stage="assigned"; event(c,actorName,at,reassign?"إعادة تكليف التنفيذ":"تكليف التنفيذ",c.tasks.map(x=>x.owner+" · "+x.due).join("، "));
    } else if(action==="proof") {
      need(c.stage==="assigned","لا توجد مهمة مفتوحة لإثبات التنفيذ.",409);
      const task=c.tasks.find(x=>x.role===actor);
      if(!task||task.proof) reject(caseId,actor,action,c.stage,"guard-failed",409,"أُثبت تنفيذ هذا الإجراء من قبل.");
      // task-ownership (moved from route)
      if(task.ownerId&&task.ownerId!==accountId&&(actor!=="sales"||process.env.SEZAR_COMMERCIAL==="1"))
        reject(caseId,actor,action,c.stage,"wrong-role",403,"الإثبات من صلاحية الحساب المكلّف بهذه المهمة.");
      const ref=note(command.source,"مرجع التنفيذ");
      if(state.cases.some(item=>item.tasks.some(t=>t.proof===ref)||item.measures.some(m=>m.source===ref)))
        reject(caseId,actor,action,c.stage,"guard-failed",409,"استُستخدم هذا المرجع سابقاً.");
      task.proof=ref;task.completedAt=today;
      if(c.tasks.every(x=>x.proof))c.stage="impact";
      event(c,actorName,at,"إثبات التنفيذ",task.proof);
    } else if(action==="measure") {
      need(c.stage==="impact"&&c.measurementStart,"أكمل التنفيذ قبل قياس الأثر.",409);
      const offset=command.offset;
      need(typeof offset==="number"&&schedule(c).includes(offset),"نافذة القياس غير صالحة.");
      if(!(today>=daysFrom(c.measurementStart,offset))) reject(caseId,actor,action,c.stage,"guard-failed",409,"يوم القياس لم يحن بعد.");
      const prev=c.measures.at(-1);
      if(prev&&!(offset>prev.offset)) reject(caseId,actor,action,c.stage,"guard-failed",409,"اختر نافذة أحدث من القياس المسجل.");
      const source=note(command.source,"مرجع دليل الأثر");
      if(state.cases.some(item=>item.tasks.some(t=>t.proof===source)||item.measures.some(m=>m.source===source)))
        reject(caseId,actor,action,c.stage,"guard-failed",409,"استخدم مرجع قياس مستقل وغير مكرر.");
      const min=["case_lab","manufacturing"].includes(c.approval?.operation??"")?-1e13:0;
      need(validDecisionIQD(command.actual,min),"راجع قيمة الأثر المسجلة.");
      const actual=command.actual;
      c.measures.push({offset,actual,source,at});
      event(c,actorName,at,"قياس الأثر",`${offset} أيام · ${source} · ${actual}`);
      if(offset===finalWindow(c)&&measureMet(c,actual)) {
        c.stage="closed";c.closedAt=today;event(c,actorName,at,"إغلاق بالأثر",c.measureKind==="daily-sales"?"بلغت المبيعات اليومية 90٪ من الهدف في نافذة القياس النهائية":"تحقق الأثر الصافي المستهدف في نافذة القياس النهائية");
      } else if(offset===finalWindow(c)) {
        event(c,actorName,at,"الأثر دون المستهدف","أبقِ القضية مفتوحة وحدد دورة معالجة جديدة");
      }
    } else if(action==="retry") {
      need(c.stage==="impact"&&c.measures.at(-1)?.offset===finalWindow(c),"أكمل القياس النهائي أولاً.",409);
      const oldMeasures=c.measures.map(x=>`${x.offset}:${x.actual} (${x.source})`).join("، ");
      c.plan=note(command.note,"خطة التصحيح");
      c.stage="approved";c.approvedAt=today;delete c.assignedAt;delete c.measurementStart;
      c.measures=[];c.tasks.forEach(task=>{delete task.proof;delete task.completedAt;});
      event(c,actorName,at,"فتح دورة تصحيح",oldMeasures+" | "+c.plan);
    } else if(action==="stop") {
      need(c.topic==="offer"&&(c.stage==="impact"||c.stage==="assigned"),"العرض غير جارٍ.",409);
      c.stage="rejected";event(c,actorName,at,"إيقاف العرض",note(command.note,"سبب الإيقاف"));
    } else if(action==="set-period") {
      need(actor==="gm"||(typeof command.accountId==="string"&&c.tasks.some(t=>t.ownerId===command.accountId)),"مدة الرصد من صلاحية مالك القضية أو الإدارة.",403);
      need(!terminal(c),"القضية مغلقة؛ لا تُعدّل مدة رصدها.",409);
      const days=command.periodDays;
      need(typeof days==="number"&&Number.isInteger(days)&&days>=1&&days<=366,"حدّد مدة الرصد من 1 إلى 366 يوماً.");
      c.periodDays=days;
      event(c,actorName,at,"تثبيت مدة الرصد",`${days} يوماً · مدة رصد لا فترة موثّقة بتاريخ ومرجع`);
    } else throw new CycleError(422,"الإجراء غير معروف.");
  }
  state.requests[request]=encoded;
  const keys=Object.keys(state.requests);
  if(keys.length>500)delete state.requests[keys[0]];
  return state;
}
