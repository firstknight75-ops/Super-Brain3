import {randomUUID} from "node:crypto";
import {z} from "zod";
import {AccessError,accountList} from "@/lib/access/server";
import {mayEditStrategy,mayReadStrategy,mayReadCase} from "@/lib/access/policy";
import {dateInBaghdad,daysFrom} from "@/lib/cycle/domain";
import {db,readState} from "@/lib/cycle/repository";
import {distributionDepartments} from "@/lib/cycle/strategy-portfolio";
import type {StrategyDocument} from "@/lib/cycle/strategy";
import type {AppUser} from "@/lib/dcb/types";
import {raidKinds,scopes} from "./scopes";


const id=z.string().uuid();
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>Number.isFinite(Date.parse(v))&&daysFrom(v,0)===v);
const label=z.string().trim().min(1).max(180);
const note=z.string().trim().min(8).max(1000);
const scope=z.enum(scopes);
const currency=z.enum(["IQD","USD"]);
const amount=z.number().int().min(0).max(1e12);
export const raidCommand=z.discriminatedUnion("action",[
  z.object({action:z.literal("role"),name:label,department:label}),
  z.object({action:z.literal("holder"),roleId:id,userId:label,starts:day,ends:day}),
  z.object({action:z.literal("end-holder"),id}),
  z.object({action:z.literal("owner"),nodeId:label,scope,roleId:id}),
  z.object({action:z.literal("delegate"),nodeId:label,scope,toRole:id,starts:day,ends:day,cap:amount.nullable(),currency:currency.nullable(),reason:note}),
  z.object({action:z.literal("revoke"),id,reason:note}),
  z.object({action:z.literal("create"),nodeId:label,scope,kind:z.enum(raidKinds),title:label,
    detail:note,due:day,executorRole:id.nullable(),amount:amount.nullable(),currency:currency.nullable(),
    source:z.discriminatedUnion("type",[
      z.object({type:z.literal("portfolio"),runId:id,variant:z.enum(["base","reduced"])}),
      z.object({type:z.literal("task"),caseId:label,taskRole:z.enum(["gm","sales","operations","marketing","finance"])}),
    ]).optional()}),
  z.object({action:z.literal("submit"),id,reason:note}),
  z.object({action:z.literal("participant"),id,kind:z.enum(["C","I"]),roleId:id}),
  z.object({action:z.literal("withdraw"),id,kind:z.enum(["C","I"]),roleId:id,reason:note}),
  z.object({action:z.literal("reply"),id,roleId:id,reason:note}),
  z.object({action:z.literal("seen"),id,roleId:id}),
  z.object({action:z.literal("exception"),id,reason:note}),
  z.object({action:z.literal("decide"),id,accepted:z.boolean(),reason:note}),
]);
type Command=z.infer<typeof raidCommand>;
type Scope=z.infer<typeof scope>;
type Item={
  id:string;nodeId:string;kind:typeof raidKinds[number];scope:Scope;title:string;detail:string;
  due:string;executorRole:string|null;amount:number|null;currency:"IQD"|"USD"|null;
  status:"open"|"submitted"|"accepted"|"rejected";createdAt:string;actor:string;
};
type Node={id:string;kind:"kr"|"project";title:string;parentId:string|null;legacyOwner:string;active:number};
type Role={id:string;name:string;department:string};
type Holder={id:string;roleId:string;userId:string;starts:string;ends:string};
type Delegate={id:string;node_id:string;scope:Scope;from_role:string;to_role:string;starts:string;ends:string;cap:number|null;currency:string|null;revoked_at:string|null};
function requireCurrentFunding(snapshot:Record<string,unknown>){
  const current=db().prepare("SELECT max(version) AS version FROM strategy_revisions").get()?.version;
  check(snapshot.strategyVersion===current,"تغيّرت الاستراتيجية أو المحفظة. أعد احتساب حزمة التمويل.",409);
}
function check(condition:unknown,message:string,status=422):asserts condition{
  if(!condition)throw new AccessError(status,message);
}
const holderAt=(roleId:string,today:string)=>db().prepare("SELECT id,user_id FROM role_holder WHERE role_id=? AND starts<=? AND ends>?")
  .get(roleId,today,today);
function activeUser(userId:string,accounts:AppUser[]){
  // The source workspace is company-wide. City-scoped accounts would need per-node data partitioning.
  return accounts.find(u=>u.id===userId&&u.active&&!u.cities?.length&&u.role!=="admin");
}
export function syncGovernanceNodes(){
  const d=db();
  const latest=d.prepare("SELECT payload FROM strategy_revisions ORDER BY version DESC LIMIT 1").get();
  const strategy=latest?JSON.parse(String(latest.payload)) as StrategyDocument:null;
  const records=strategy?.objectives.flatMap(o=>o.metrics.filter(m=>m.kind==="kr").map(m=>({id:m.id,title:m.title,owner:o.owner})))??[];
  const active=new Set(records.map(r=>r.id));
  const save=d.prepare(`INSERT INTO governance_node VALUES (?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title,parent_id=excluded.parent_id,legacy_owner=excluded.legacy_owner,active=excluded.active
    WHERE kind=excluded.kind`);
  d.prepare("UPDATE governance_node SET active=0 WHERE active=1").run();
  for(const r of records)save.run(r.id,"kr",r.title,null,r.owner,1);
  for(const work of strategy?.portfolio?.work??[]){
    if(active.has(work.resultId))
      save.run(work.id,"project",work.title,work.resultId,distributionDepartments[work.department],1);
  }

}
function ownership(nodeId:string,scope:Scope,today:string,accounts:AppUser[],cost?:{amount:number;currency:string}){
  const node=db().prepare("SELECT parent_id FROM governance_node WHERE id=?").get(nodeId);
  const parent=node?.parent_id as string|null;
  const authority=(id:string)=>db().prepare("SELECT role_id FROM raid_owner WHERE node_id=? AND scope=?").get(id,scope)?.role_id as string|undefined;
  const explicit=authority(nodeId);
  const base=explicit??(parent?authority(parent):undefined);
  const assignmentNode=explicit?nodeId:parent;
  const rule=base&&assignmentNode?db().prepare(`SELECT * FROM delegation
    WHERE node_id IN (?,?) AND scope=? AND from_role=? AND revoked_at IS NULL AND starts<=? AND ends>?
    ORDER BY (node_id=?) DESC LIMIT 1`).get(nodeId,assignmentNode,scope,base,today,today,nodeId) as Delegate|undefined:undefined;
  const expired=!!base&&!!assignmentNode&&!!db().prepare(`SELECT 1 FROM delegation WHERE node_id IN (?,?)
    AND scope=? AND from_role=? AND revoked_at IS NULL AND ends<=? LIMIT 1`).get(nodeId,assignmentNode,scope,base,today);
  const exceeds=rule&&rule.cap!==null&&cost&&(cost.currency!==rule.currency||cost.amount>rule.cap);
  const roleId=(exceeds?base:rule?.to_role??base)??null;
  const holder=roleId?holderAt(roleId,today):undefined;
  const user=holder&&activeUser(String(holder.user_id),accounts);
  return {roleId,baseRole:base??null,userId:user?.id??null,holderId:user?String(holder?.id):null,
    source:rule&&!exceeds?"delegated":explicit?"explicit":base?"inherited":"missing",
    delegationId:rule&&!exceeds?rule.id:null,delegationEnds:rule&&!exceeds?rule.ends:null,expired,
    outsideCap:!!exceeds};
}
function amountOf(item:Item){
  return item.amount===null||item.currency===null?undefined:{amount:item.amount,currency:item.currency};
}
function financialPair(item:Item,today:string,users:AppUser[]){
  const a=ownership(item.nodeId,item.scope,today,users,amountOf(item));
  const r=item.executorRole?holderAt(item.executorRole,today):undefined;
  return {a,r};
}
function audit(actor:string,action:string,payload:unknown,itemId:string|null=null){
  db().prepare("INSERT INTO raid_audit(item_id,action,actor,at,payload) VALUES (?,?,?,?,?)")
    .run(itemId,action,actor,new Date().toISOString(),JSON.stringify(payload));
}

export async function raidView(actor:AppUser){
  const d=db(),today=dateInBaghdad(),users=accountList().users;
  const editable=mayEditStrategy(actor);
  const company=mayReadStrategy(actor);
  d.exec("BEGIN IMMEDIATE");
  try{syncGovernanceNodes();d.exec("COMMIT");}finally{if(d.isTransaction)d.exec("ROLLBACK");}
  const nodeList=d.prepare("SELECT id,kind,title,parent_id AS parentId,legacy_owner AS legacyOwner,active FROM governance_node").all() as Node[];
  const roleList=d.prepare("SELECT id,name,department FROM functional_role").all() as Role[];
  const holderList=d.prepare("SELECT id,role_id AS roleId,user_id AS userId,starts,ends FROM role_holder").all() as Holder[];
  const itemList=d.prepare(`SELECT id,node_id AS nodeId,kind,scope,title,detail,due,executor_role AS executorRole,
    amount,currency,status,created_at AS createdAt,actor FROM raid_item`).all() as Item[];
  const myRoles=new Set(holderList.filter(h=>activeUser(actor.id,users)&&h.userId===actor.id&&h.starts<=today&&h.ends>today).map(h=>h.roleId));
  const participants=d.prepare("SELECT * FROM raid_participant").all();
  const canReceive=!!activeUser(actor.id,users);
  const addressed=(itemId:string)=>canReceive&&participants.some(p=>p.item_id===itemId&&p.addressed_user===actor.id&&
    (p.kind==="C"?!!p.requested_at:!!p.notified_at));
  const rows=itemList.map(item=>{
    const {a,r}=financialPair(item,today,users);
    return {...item,accountability:a,financialConflict:item.scope==="budget_approval"&&!!a.userId&&a.userId===r?.user_id};
  })
    .filter(i=>company||i.accountability.userId===actor.id||i.executorRole&&myRoles.has(i.executorRole)||addressed(i.id));
  const visible=company?nodeList:nodeList.filter(n=>rows.some(i=>i.nodeId===n.id));
  const log=d.prepare("SELECT seq,item_id AS itemId,action,actor,at,payload FROM raid_audit ORDER BY seq DESC LIMIT 100").all()
    .filter(r=>editable||r.itemId&&rows.some(i=>i.id===r.itemId));
  const readableCases=new Set(readState().cases.filter(c=>mayReadCase(actor,c)).map(c=>c.id));
  const sources=d.prepare("SELECT item_id AS itemId,run_id AS runId,variant,case_id AS caseId,task_role AS taskRole,snapshot FROM raid_source")
    .all().filter(source=>rows.some(i=>i.id===source.itemId)&&(source.caseId===null||readableCases.has(String(source.caseId))));
  return {today,editable,actorId:actor.id,sources,nodes:visible,roles:roleList,holders:editable?holderList:[],
    accounts:editable?users.filter(u=>activeUser(u.id,users)).map(u=>({id:u.id,name:u.name,username:u.username})):[],
    assignments:editable?d.prepare("SELECT * FROM raid_owner").all():[],
    delegations:editable?d.prepare("SELECT * FROM delegation ORDER BY starts DESC").all():[],
    participants:participants.filter(p=>rows.some(i=>i.id===p.item_id&&(editable||i.accountability.userId===actor.id||canReceive&&p.addressed_user===actor.id))),
    items:rows,log,myRoles:[...myRoles]};
}

export function applyRaid(actor:AppUser,c:Command){
  const d=db(), today=dateInBaghdad(), users=accountList().users, editable=mayEditStrategy(actor);
  const requireManager=()=>check(editable,"الإعداد من صلاحية المدير العام.",403);
  const findRole=(id:string)=>check(d.prepare("SELECT 1 FROM functional_role WHERE id=?").get(id),"الدور الوظيفي غير موجود.");
  const findNode=(id:string)=>check(d.prepare("SELECT 1 FROM governance_node WHERE id=? AND active=1").get(id),"اختر نتيجة أو مشروعاً نشطاً.");
  const taskLink=c.action==="create"&&c.source?.type==="task"?c.source:null;
  const linkedCase=taskLink?readState().cases.find(record=>record.id===taskLink.caseId&&mayReadCase(actor,record)):null;
  d.exec("BEGIN IMMEDIATE");
  try{
    syncGovernanceNodes();
    if(c.action==="role"){
      requireManager();
      check(!d.prepare("SELECT 1 FROM functional_role WHERE name=?").get(c.name),"اسم الدور مسجل بالفعل.",409);
      d.prepare("INSERT INTO functional_role VALUES (?,?,?)").run(randomUUID(),c.name,c.department);
    }else if(c.action==="holder"){
      requireManager();findRole(c.roleId);
      check(activeUser(c.userId,users),"اختر حساباً نشطاً على مستوى الشركة.");
      check(c.ends>c.starts&&c.ends>today,"راجع تواريخ شغل الدور.");
      check(!d.prepare("SELECT 1 FROM role_holder WHERE role_id=? AND starts<? AND ends>?").get(c.roleId,c.ends,c.starts),"الفترة تتداخل مع شاغل آخر للدور.",409);
      d.prepare("INSERT INTO role_holder VALUES (?,?,?,?,?)").run(randomUUID(),c.roleId,c.userId,c.starts,c.ends);
    }else if(c.action==="end-holder"){
      requireManager();
      const binding=d.prepare("SELECT starts,ends FROM role_holder WHERE id=?").get(c.id);
      check(binding&&String(binding.starts)<today&&String(binding.ends)>today,"يمكن إنهاء التكليف الجاري بعد يوم بدايته.");
      d.prepare("UPDATE role_holder SET ends=? WHERE id=?").run(today,c.id);
    }else if(c.action==="owner"){
      requireManager();findRole(c.roleId);findNode(c.nodeId);
      const current=d.prepare("SELECT role_id FROM raid_owner WHERE node_id=? AND scope=?").get(c.nodeId,c.scope);
      if(current?.role_id!==c.roleId){
        const child=d.prepare("SELECT 1 FROM governance_node WHERE parent_id=?").get(c.nodeId);
        const inFlight=d.prepare(`SELECT 1 FROM raid_item WHERE scope=? AND status IN ('open','submitted')
          AND (node_id=? OR node_id IN (SELECT id FROM governance_node WHERE parent_id=?)) LIMIT 1`).get(c.scope,c.nodeId,c.nodeId);
        check(!inFlight,"توجد بنود مفتوحة في هذا النطاق. استخدم تفويضاً مؤقتاً قبل تغيير المالك.",409);
        if(child)check(!d.prepare(`SELECT 1 FROM delegation WHERE scope=? AND revoked_at IS NULL AND ends>?
          AND (node_id=? OR node_id IN (SELECT id FROM governance_node WHERE parent_id=?))`).get(c.scope,today,c.nodeId,c.nodeId),"ألغ التفويض الساري قبل تعديل المالك.",409);
        else check(!d.prepare("SELECT 1 FROM delegation WHERE node_id=? AND scope=? AND revoked_at IS NULL AND ends>?").get(c.nodeId,c.scope,today),"ألغ التفويض الساري قبل تعديل المالك.",409);
      }
      d.prepare("INSERT INTO raid_owner VALUES (?,?,?) ON CONFLICT(node_id,scope) DO UPDATE SET role_id=excluded.role_id")
        .run(c.nodeId,c.scope,c.roleId);
    }else if(c.action==="delegate"){
      findNode(c.nodeId);findRole(c.toRole);
      const base=ownership(c.nodeId,c.scope,today,users).baseRole;
      check(base&&c.toRole!==base,"عيّن مالكاً أصيلاً مختلفاً عن المفوّض إليه.");
      const owner=holderAt(base,today);
      check(editable||owner?.user_id===actor.id,"التفويض للأصيل أو المدير العام.",403);
      check(c.ends>c.starts&&c.starts>=today,"الفترة يجب أن تبدأ اليوم أو بعده وتنتهي بعد بدايتها.");
      check((c.cap===null&&c.currency===null)||(c.scope==="budget_approval"&&c.cap!==null&&c.currency!==null),"حدد السقف والعملة معاً لتفويض الميزانية.");
      const receiver=d.prepare("SELECT user_id FROM role_holder WHERE role_id=? AND starts<=? AND ends>=?").get(c.toRole,c.starts,c.ends);
      check(receiver&&activeUser(String(receiver.user_id),users),"يحتاج دور المفوّض إلى شاغل نشط يغطي مدة التفويض.");
      const parent=d.prepare("SELECT parent_id FROM governance_node WHERE id=?").get(c.nodeId)?.parent_id??"";
      check(!d.prepare(`SELECT 1 FROM delegation WHERE scope=? AND revoked_at IS NULL
        AND starts<? AND ends>? AND (node_id=? OR node_id=? OR node_id IN (SELECT id FROM governance_node WHERE parent_id=?))`)
        .get(c.scope,c.ends,c.starts,c.nodeId,parent,c.nodeId),"يوجد تفويض متداخل. لا يُسمح بتفويض متسلسل.",409);
      d.prepare("INSERT INTO delegation(id,node_id,scope,from_role,to_role,starts,ends,cap,currency,reason,actor) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(randomUUID(),c.nodeId,c.scope,base,c.toRole,c.starts,c.ends,c.cap,c.currency,c.reason,actor.id);
    }else if(c.action==="revoke"){
      const existing=d.prepare("SELECT * FROM delegation WHERE id=? AND revoked_at IS NULL").get(c.id);
      check(existing,"التفويض غير متاح.",404);
      check(editable||holderAt(String(existing.from_role),today)?.user_id===actor.id,"الإلغاء للأصيل أو المدير العام.",403);
      d.prepare("UPDATE delegation SET revoked_at=? WHERE id=?").run(new Date().toISOString(),c.id);
    }else if(c.action==="create"){
      findNode(c.nodeId);
      const kinds={risk:"risk_closure",issue:"issue_resolution",action:"action_completion"} as const;
      check(c.kind==="decision"?["budget_approval","strategic_impact_acceptance"].includes(c.scope):c.scope===kinds[c.kind],"نوع البند لا يتوافق مع نطاق القرار.");
      const own=ownership(c.nodeId,c.scope,today,users,c.amount!==null&&c.currency?{amount:c.amount,currency:c.currency}:undefined);
      check(editable||own.userId===actor.id,"إنشاء البند للمالك الفعّال أو المدير العام.",403);
      check(own.userId,"عيّن مالكاً فعّالاً لهذا النطاق قبل التسجيل.");
      if(c.executorRole){
        findRole(c.executorRole);
        check(activeUser(String(holderAt(c.executorRole,today)?.user_id),users),"اختر دور تنفيذ له حساب فعّال.");
      }
      check(c.kind!=="action"||c.executorRole,"الإجراء يحتاج دور تنفيذ.");
      check(c.scope==="budget_approval"?c.amount!==null&&c.currency!==null&&c.executorRole:c.amount===null&&c.currency===null,"اعتماد الميزانية يحتاج مبلغاً وعملة ومنفذاً، والمبالغ تخص النطاق المالي.");
      const itemId=randomUUID();
      d.prepare("INSERT INTO raid_item(id,node_id,kind,scope,title,detail,due,executor_role,amount,currency,created_at,actor) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(itemId,c.nodeId,c.kind,c.scope,c.title,c.detail,c.due,c.executorRole,c.amount,c.currency,new Date().toISOString(),actor.id);
      if(c.source?.type==="portfolio"){
        const run=d.prepare("SELECT * FROM raid_portfolio_run WHERE id=?").get(c.source.runId);
        check(run&&run.kr_id===c.nodeId&&c.scope==="budget_approval"&&c.currency==="IQD",
          "اربط التمويل بنتيجة السيناريو نفسها وبالدينار العراقي.");
        const payload=JSON.parse(String(run.payload));
        requireCurrentFunding(payload);
        const selected=payload.result[c.source.variant];
        check(selected.ids.length&&selected.budget===c.amount,"يجب أن يطابق المبلغ كلفة الحزمة المختارة من السيناريو.");
        check(!d.prepare(`SELECT 1 FROM raid_source s JOIN raid_item i ON i.id=s.item_id
          WHERE s.run_id=? AND s.variant=? AND i.status<>'rejected'`).get(c.source.runId,c.source.variant),
          "يوجد طلب تمويل لهذه الحزمة بالفعل.",409);
        if(process.env.SEZAR_COMMERCIAL==="1"){
          const overlap=d.prepare(`SELECT 1 FROM raid_source s JOIN raid_item i ON i.id=s.item_id,
            json_each(s.snapshot,'$.ids') previous JOIN json_each(?) proposed ON proposed.value=previous.value
            WHERE s.run_id IS NOT NULL AND i.status<>'rejected' LIMIT 1`).get(JSON.stringify(selected.ids));
          check(!overlap,"عمل في هذه الحزمة مرتبط بطلب تمويل مفتوح أو معتمد. راجع سجل التمويل قبل تقديم حزمة جديدة.",409);
        }
        d.prepare("INSERT INTO raid_source VALUES (?,?,?,NULL,NULL,?)").run(itemId,c.source.runId,c.source.variant,JSON.stringify(selected));
      }else if(c.source?.type==="task"){
        const source=c.source;
        const task=linkedCase&&d.prepare('SELECT "action","owner","due" FROM case_tasks WHERE case_id=? AND role=?').get(linkedCase.id,source.taskRole);
        check(c.kind==="action"&&task&&linkedCase,"اختر مهمة تنفيذ من قضية متاحة لحسابك.");
        d.prepare("INSERT INTO raid_source VALUES (?,NULL,NULL,?,?,?)")
          .run(itemId,linkedCase.id,source.taskRole,JSON.stringify(task));
      }
      audit(actor.id,c.action,{kind:c.kind,scope:c.scope,nodeId:c.nodeId,hasSource:!!c.source},itemId);
    }else{
      const row=d.prepare(`SELECT id,node_id AS nodeId,scope,kind,status,executor_role AS executorRole,amount,currency
        FROM raid_item WHERE id=?`).get(c.id) as Item|undefined;
      check(row,"البند غير متاح.",404);
      if(c.action!=="seen"){
        check(row.status==="open"||row.status==="submitted","البند غير مفتوح.",404);
        findNode(row.nodeId);
      }
      const {a,r}=financialPair(row,today,users);
      if(c.action==="participant"){
        check(editable||a.userId===actor.id,"تحديد المشاركين من صلاحية المالك أو المدير العام.",403);
        const holder=holderAt(c.roleId,today);
        const person=holder&&activeUser(String(holder.user_id),users);
        check(person,"يحتاج الدور إلى شاغل نشط.");
        check(c.kind!=="C"||person.id!==a.userId,"لا يمكن تسجيل المالك مستشاراً لبنده.");
        if(c.kind==="C")check(Number(d.prepare("SELECT count(*) AS n FROM raid_participant WHERE item_id=? AND kind='C'").get(c.id)?.n)<3,
          "يمكن طلب ثلاث استشارات كحد أقصى.",409);
        const result=d.prepare(`INSERT OR IGNORE INTO raid_participant(item_id,role_id,kind,requested_at,addressed_user)
          VALUES(?,?,?,?,?)`).run(c.id,c.roleId,c.kind,c.kind==="C"?new Date().toISOString():null,c.kind==="C"?person.id:null);
        check(result.changes,"المشارك مضاف بالفعل.",409);
      }else if(c.action==="withdraw"){
        check(editable||a.userId===actor.id,"سحب الطلب من صلاحية المالك أو المدير العام.",403);
        const removed=d.prepare("DELETE FROM raid_participant WHERE item_id=? AND role_id=? AND kind=? AND replied_at IS NULL AND notified_at IS NULL")
          .run(c.id,c.roleId,c.kind);
        check(removed.changes,"يمكن سحب الطلب المعلق فقط.",409);
      }else if(c.action==="reply"){
        const result=d.prepare(`UPDATE raid_participant SET replied_at=?,reply=?
          WHERE item_id=? AND role_id=? AND kind='C' AND addressed_user=? AND replied_at IS NULL`).run(new Date().toISOString(),c.reason,c.id,c.roleId,actor.id);
        check(result.changes&&activeUser(actor.id,users),"الاستشارة تخص المستشار المحدد ولم تُجب بعد.",403);
      }else if(c.action==="seen"){
        const result=d.prepare(`UPDATE raid_participant SET seen_at=? WHERE item_id=? AND role_id=?
          AND kind='I' AND addressed_user=? AND notified_at IS NOT NULL AND seen_at IS NULL`)
          .run(new Date().toISOString(),c.id,c.roleId,actor.id);
        check(result.changes&&activeUser(actor.id,users),"الإشعار غير متاح.",403);
      }else if(c.action==="submit"){
        check(row.status==="open","أُرسل البند بالفعل.",409);
        check(r?.user_id===actor.id&&activeUser(actor.id,users),"يرسل الإثبات شاغل دور التنفيذ فقط.",403);
        d.prepare("UPDATE raid_item SET status='submitted' WHERE id=?").run(c.id);
      }else if(c.action==="exception"){
        requireManager();
        check(row.scope==="budget_approval"&&a.userId&&a.holderId&&r?.user_id===a.userId,"لا يوجد تعارض مالي فعّال يستدعي الاستثناء.");
        const keys=d.prepare("SELECT role_id FROM raid_owner WHERE node_id IN (?, coalesce((SELECT parent_id FROM governance_node WHERE id=?),'')) AND scope=?")
          .all(row.nodeId,row.nodeId,row.scope);
        const original=keys.some(k=>holderAt(String(k.role_id),today)?.user_id===actor.id);
        check(actor.id!==a.userId&&actor.id!==r.user_id&&!original,"الاستثناء يحتاج مديراً عاماً مستقلاً عن الطرفين والأصيل.",403);
        d.prepare("INSERT INTO raid_exception VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET actor=excluded.actor, accountable_user=excluded.accountable_user, responsible_user=excluded.responsible_user, holder_a=excluded.holder_a, holder_r=excluded.holder_r, at=excluded.at, reason=excluded.reason")
          .run(c.id,actor.id,a.userId,String(r.user_id),a.holderId,String(r.id),new Date().toISOString(),c.reason);
      }else{
        check(a.userId===actor.id,"التوقيع للمالك الفعّال فقط.",403);
        const funded=d.prepare(`SELECT r.payload FROM raid_source s JOIN raid_portfolio_run r ON r.id=s.run_id
          WHERE s.item_id=?`).get(c.id);
        if(c.accepted&&funded)requireCurrentFunding(JSON.parse(String(funded.payload)));
        check(!d.prepare("SELECT 1 FROM raid_participant WHERE item_id=? AND kind='C' AND replied_at IS NULL").get(c.id),
          "القرار ينتظر رد المستشارين.",409);
        if(c.accepted&&row.executorRole)check(row.status==="submitted","سجّل إثبات التنفيذ قبل القبول.",409);
        if(row.scope==="budget_approval"){
          const submitted=d.prepare("SELECT actor FROM raid_audit WHERE item_id=? AND action='submit' ORDER BY seq DESC LIMIT 1").get(c.id);
          check(submitted?.actor!==actor.id||r?.user_id===actor.id,
            "وقّع منفذ سابق هذا الطلب. يلزم مالك مستقل عن مقدم الطلب.",409);
          check(r&&activeUser(String(r.user_id),users),"دور التنفيذ المالي بلا شاغل فعّال.",409);
          if(r.user_id===a.userId)check(d.prepare("SELECT 1 FROM raid_exception WHERE item_id=? AND accountable_user=? AND responsible_user=? AND holder_a=? AND holder_r=?")
            .get(c.id,actor.id,actor.id,a.holderId,String(r.id)),"فصل المهام يمنع التوقيع. يلزم استثناء موثّق.",409);
        }
        d.prepare("UPDATE raid_item SET status=? WHERE id=?").run(c.accepted?"accepted":"rejected",c.id);
        for(const p of d.prepare("SELECT role_id FROM raid_participant WHERE item_id=? AND kind='I'").all(c.id)){
          const holder=holderAt(String(p.role_id),today);
          const recipient=holder&&activeUser(String(holder.user_id),users);
          if(!recipient)continue;
          d.prepare("UPDATE raid_participant SET addressed_user=?,notified_at=? WHERE item_id=? AND role_id=? AND kind='I'")
            .run(recipient.id,new Date().toISOString(),c.id,p.role_id);
        }
      }
      audit(actor.id,c.action,{...c,accountability:a,responsibleUser:r?.user_id??null},c.id);
    }
    if(["role","holder","end-holder","owner","delegate","revoke"].includes(c.action))audit(actor.id,c.action,c);
    d.exec("COMMIT");
  }finally{if(d.isTransaction)d.exec("ROLLBACK");}
}
