import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {CycleError} from "@/lib/cycle/actions";
import {getRules,updateRule} from "@/lib/cycle/live-rules";
import {db} from "@/lib/cycle/repository";
export function GET(request:Request){
  try{requirePrincipal(request,"rules_admin");const d=db();return respond({rules:getRules(d),
    audit:d.prepare("SELECT id,version,actor,at FROM live_rule_audit ORDER BY at DESC LIMIT 20").all()});}
  catch(e){return failed(e);}
}
export async function POST(request:Request){
  try{
    const user=requirePrincipal(request,"rules_admin"), input=await bodyOf(request), d=db();
    d.exec("BEGIN IMMEDIATE");
    try{const rules=updateRule(d,input,user.id);d.exec("COMMIT");return respond({rules});}
    catch(e){d.exec("ROLLBACK");throw e;}
  }catch(e){return e instanceof CycleError?respond({error:e.message},e.status):failed(e);}
}
