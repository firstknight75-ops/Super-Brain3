import {recordEvidence} from "@/lib/cycle/evidence";
import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {db} from "@/lib/cycle/repository";
import {observe} from "@/lib/cycle/detect";
import {dateInBaghdad} from "@/lib/cycle/domain";
import {CycleError} from "@/lib/cycle/actions";
export async function POST(request:Request){
  try{const user=requirePrincipal(request,"sources_admin");const data=await bodyOf(request);
    if(data.kind==="proof"||data.kind==="measure"){
      const connection=db();
      connection.exec("BEGIN IMMEDIATE");
      try {
        const evidence=recordEvidence(connection,data,data.kind,user.id,dateInBaghdad(),"api");
        connection.exec("COMMIT");
        return respond(evidence);
      } catch(error) {
        connection.exec("ROLLBACK");
        throw error;
      }
    }
    return respond(observe(data,user.id,dateInBaghdad()));}
  catch(e){return e instanceof CycleError?respond({error:e.message},e.status):failed(e);}
}
