import {createOfferProposal} from "@/lib/cycle/offer-proposal";
import {actionPermission,effectiveCycleRole} from "@/lib/access/cycle-commands";
import { AccessError, executionAccount, findSalesAccount, bodyOf, failed, requirePrincipal, respond } from "@/lib/access/server";
import { allowed, assignedSales, caseReadKeys, mayReadCase } from "@/lib/access/policy";
import { CycleError } from "@/lib/cycle/actions";
import { TransitionRejection } from "@/lib/cycle/transitions";
import { readState, transact } from "@/lib/cycle/repository";
import type { AppUser } from "@/lib/dcb/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function visible(user: AppUser, state: ReturnType<typeof readState>) {
  const canSeeLab=allowed(user,"core")||allowed(user,"approvals");
  const cases=state.cases.filter(record => mayReadCase(user, record)).map(record=>{
    if(canSeeLab)return record;
    const runs=record.runs?.filter(run=>run.operation!=="case_lab");
    if(record.approval?.operation!=="case_lab")return {...record,runs,labFollowup:undefined};
    const {operation,approvedAt,budget,expected}=record.approval;
    return {...record,runs,labFollowup:undefined,approval:{operation,approvedAt,budget,expected}};
  });
  const readable=new Set(cases.map(record=>record.id));
  return {
    ...state,
    cases,
    // Each notice reaches only its assignee, plus the escalation owner once escalated.
    notifications:(state.notifications??[]).filter(notice=>readable.has(notice.caseId)&&(notice.recipientIds??[]).includes(user.id))
      .map(notice=>{const visible={...notice};delete visible.recipientIds;return visible;}),
    visits: allowed(user, "reps") ? state.visits.filter(v=>!user.cities?.length||user.cities.includes(v.city)) : [],
  };
}
export function GET(request: Request) {
  try {
    const user = requirePrincipal(request);
    if (![...caseReadKeys, "reps" as const].some(key => allowed(user, key))) throw new AccessError(403, "سجل القرار غير متاح لحسابك.");
    return respond(visible(user, readState()));
  } catch (error) { return failed(error); }
}
export async function POST(request: Request) {
  try {
    const data = await bodyOf(request);
    if(data.action==="offer-propose"){
      const actor=requirePrincipal(request,"pricing");
      createOfferProposal(actor,data);
      return respond(visible(actor,readState()));
    }
    const key = actionPermission(data.action);
    const user = requirePrincipal(request, key);
    if (key !== "reps") {
      const record = readState().cases.find(item => item.id === data.id);
      if (!record || !mayReadCase(user, record)) throw new AccessError(404, "القضية غير متاحة لحسابك.");
    }
    if(key==="reps"&&user.cities?.length){
      const city=data.action==="visits-assign"?data.city:readState().visits.find(v=>v.id===data.id)?.city;
      if(typeof city!=="string"||!user.cities.includes(city))throw new AccessError(403,"المدينة خارج نطاق الحساب.");
    }
    if(user.role==="sales"&&data.action==="proof"){
      const c=readState().cases.find(c=>c.id===data.id);
      if(!c||!assignedSales(user,c))throw new AccessError(403,"الإجراء مكلّف لحساب مبيعات آخر.");
    }
    if(data.action==="assign"&&Array.isArray(data.tasks)){
      const state=readState();
      const live=state.mode==="live";
      const record=state.cases.find(item=>item.id===data.id);
      data.tasks=data.tasks.map((t:unknown)=>{
        if(!t||typeof t!=="object")return t;
        const row=t as Record<string,unknown>;
        const owner=typeof row.owner==="string"?row.owner.trim():"";
        if(live&&process.env.SEZAR_COMMERCIAL==="1"){
          const assignee=executionAccount(owner);
          const role=row.role==="operations"||row.role==="marketing"?"commercial":row.role;
          if(!assignee||assignee.role!==role||!allowed(assignee,"tasks")||
            (assignee.cities?.length&&(!record||!assignee.cities.includes(record.city))))
            throw new AccessError(422,"اختر اسم دخول حساب فعّال يملك صلاحية تنفيذ المهمة في مدينة القضية.");
          return {role:row.role,owner,due:row.due,ownerId:assignee.id};
        }
        const account=row.role==="sales"?findSalesAccount(owner):null;
        if(live&&row.role==="sales"&&!account)throw new AccessError(422,"اكتب اسم دخول حساب مبيعات فعّال.");
        return {role:row.role,owner,due:row.due,ownerId:account?.id};
      });
    }
    if(data.action==="reassign"&&typeof data.taskRole==="string"){
      const state=readState();
      const record=state.cases.find(item=>item.id===data.id);
      const task=record?.tasks.find(item=>item.role===data.taskRole);
      if(!record||!task)throw new AccessError(404,"المهمة غير موجودة.");
      const owner=typeof data.owner==="string"?data.owner.trim():"";
      if(state.mode==="live"&&process.env.SEZAR_COMMERCIAL==="1"){
        const assignee=executionAccount(owner);
        const role=task.role==="operations"||task.role==="marketing"?"commercial":task.role;
        if(!assignee||assignee.role!==role||!allowed(assignee,"tasks")||
          (assignee.cities?.length&&!assignee.cities.includes(record.city)))
          throw new AccessError(422,"اختر اسم دخول حساب فعّال يملك صلاحية تنفيذ المهمة في مدينة القضية.");
        data.ownerId=assignee.id;
      } else {
        const account=task.role==="sales"?findSalesAccount(owner):null;
        if(state.mode==="live"&&task.role==="sales"&&!account)throw new AccessError(422,"اكتب اسم دخول حساب مبيعات فعّال.");
        if(account)data.ownerId=account.id;
      }
    }
    if(data.action==="change"&&user.role==="commercial"&&readState().cases.find(item=>item.id===data.id)?.topic==="offer")
      throw new AccessError(403,"ارفع بديل العرض كمقترح جديد ليبقى سجل المراجعة واضحًا.");
    if(data.action==="finance-review"&&user.role!=="finance")throw new AccessError(403,"المراجعة من اختصاص المالية.");
    const role = effectiveCycleRole(user,key,data);
    if (!role) throw new AccessError(403, "هذا الإجراء خارج مسؤوليات دور الحساب.");
    return respond(visible(user, transact({ ...data, role, actorLabel: user.name, accountId: user.id, authorization:{accountId:user.id,accountRole:user.role,effectiveRole:role,permission:key,cities:user.cities??[],requestId:data.request} })));
  } catch (error) {
    if (error instanceof TransitionRejection) return respond({ error: error.message }, error.status);
    if (error instanceof CycleError) return respond({ error: error.message }, error.status);
    return failed(error);
  }
}
