import {bodyOf,failed,requirePrincipal,respond} from "@/lib/access/server";
import {db} from "@/lib/cycle/repository";
import {applyRaid,raidCommand,raidView} from "@/lib/raid/service";

export async function GET(request:Request){
  try{
    const actor=requirePrincipal(request);
    if(actor.cities?.length||actor.role==="admin")return respond({error:"سجل الحوكمة غير متاح لهذا الحساب."},403);
    if(new URL(request.url).searchParams.get("inbox")==="1"){
      const rows=db().prepare(`SELECT i.id,i.title,p.kind FROM raid_participant p
        JOIN raid_item i ON i.id=p.item_id WHERE p.addressed_user=? AND
        ((p.kind='C' AND p.requested_at IS NOT NULL AND p.replied_at IS NULL AND i.status IN ('open','submitted'))
          OR (p.kind='I' AND p.notified_at IS NOT NULL AND p.seen_at IS NULL))
        ORDER BY i.created_at DESC LIMIT 30`).all(actor.id);
      return respond({rows});
    }
    return respond(await raidView(actor));
  }
  catch(error){return failed(error);}
}
export async function POST(request:Request){
  try{
    const actor=requirePrincipal(request);
    if(actor.cities?.length||actor.role==="admin")return respond({error:"سجل الحوكمة غير متاح لهذا الحساب."},403);
    const command=raidCommand.safeParse(await bodyOf(request));
    if(!command.success)return respond({error:"راجع حقول الإجراء وتواريخه."},422);
    applyRaid(actor,command.data);
    return respond(await raidView(actor));
  }catch(error){return failed(error);}
}
