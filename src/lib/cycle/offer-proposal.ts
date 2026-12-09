import {createHash} from "node:crypto";
import {z} from "zod";
import type {AppUser} from "@/lib/dcb/types";
import {CycleError} from "./actions";
import {dateInBaghdad,daysFrom,offerNet,type Case} from "./domain";
import {db,saveCase} from "./repository";

const word=z.string().trim().min(1).max(90);
const amount=z.number().int().min(0).max(1e12);
const input=z.object({
  request:z.string().uuid(),kind:z.enum(["offer","pricing"]).default("offer"),title:word,city:word,zone:word,product:word,channel:word,
  increasedUnits:z.number().int().min(1).max(1e7),contributionUnit:amount,
  directCost:amount,discountCost:amount,duration:z.number().int().min(1).max(90),
  plan:z.string().trim().min(8).max(250),
});

export function createOfferProposal(actor:AppUser,data:Record<string,unknown>){
  if(actor.role!=="commercial")throw new CycleError(403,"رفع مقترحات العروض من اختصاص المدير التجاري.");
  const parsed=input.safeParse(data);
  if(!parsed.success)throw new CycleError(422,"أكمل نطاق العرض وخطته وتوقعات الوحدات والتكلفة.");
  const row=parsed.data;
  if(actor.cities?.length&&!actor.cities.includes(row.city))throw new CycleError(403,"المدينة خارج نطاق حسابك.");
  const {channel,increasedUnits,contributionUnit,directCost,discountCost}=row;
  const offer={channel,increasedUnits,contributionUnit,directCost,discountCost,passed:0,sample:0};
  const expected=offerNet(offer);
  if(!Number.isSafeInteger(expected)||Math.abs(expected)>1e13)throw new CycleError(422,"القيمة المتوقعة خارج الحد المدعوم.");
  const opened=dateInBaghdad();
  const id="OFR-"+row.request;
  const fingerprint=createHash("sha256").update(JSON.stringify([actor.id,row])).digest("hex");
  const store=db();
  store.exec("BEGIN IMMEDIATE");
  try{
    const prior=store.prepare("SELECT fingerprint FROM requests WHERE id=?").get(row.request);
    if(prior&&prior.fingerprint!==fingerprint)throw new CycleError(409,"تعارض مرجع الإرسال. أعد إرسال المقترح.");
    if(!prior){
      const record:Case={
        id,title:row.title,product:row.product,city:row.city,zone:row.zone,topic:"offer",stage:"proposed",
        opened,version:1,baseline:0,actual:0,previousActual:0,margin:0,severity:expected<0?"red":"green",
        plan:row.plan,alternative:"الاستمرار دون العرض",expected,budget:directCost+discountCost,
        duration:row.duration,windows:[row.duration],offer,proofs:[],measures:[],
        tasks:[{role:"marketing",action:"نفّذ العرض وسجّل الكلفة والمبيعات",owner:actor.username,due:daysFrom(opened,row.duration)}],
        log:[{actor:actor.name,action:row.kind==="pricing"?"رفع مقترح تسعير":"رفع مقترح عرض",note:row.plan,at:new Date().toISOString()}],
      };
      saveCase(store,record,actor.id,fingerprint);
      store.prepare("INSERT INTO requests VALUES(?,?)").run(row.request,fingerprint);
    }
    store.exec("COMMIT");
  }catch(error){store.exec("ROLLBACK");throw error;}
}
