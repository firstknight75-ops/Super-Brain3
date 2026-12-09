import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {CycleError} from "@/lib/cycle/actions";
import {runIntake} from "@/lib/cycle/intake";
import {db} from "@/lib/cycle/repository";
export function GET(request:Request){
  try{requirePrincipal(request,"sources_admin");return respond({batches:db().prepare("SELECT * FROM intake_batches ORDER BY created DESC LIMIT 20").all()});}
  catch(e){return failed(e);}
}
export async function POST(request:Request){
  try{const user=requirePrincipal(request,"sources_admin");return respond(runIntake(await bodyOf(request,1024*1024),user.id));}
  catch(e){return e instanceof CycleError?respond({error:e.message},e.status):failed(e);}
}
