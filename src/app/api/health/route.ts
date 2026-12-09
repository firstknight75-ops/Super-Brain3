import {activeAccounts,respond} from "@/lib/access/server";
import {db} from "@/lib/cycle/repository";

export const dynamic="force-dynamic";

export function GET(){
  try{
    const mode=db().prepare("SELECT value FROM metadata WHERE key='mode'").get()?.value;
    const administrator=activeAccounts().some(user=>user.role==="gm"||user.role==="admin");
    const ready=administrator&&(mode==="live"||(mode==="demo"&&process.env.SEZAR_COMMERCIAL!=="1"));
    return respond({ok:ready},ready?200:503);
  }catch(error){
    console.error("Readiness check failed:",error);
    return respond({ok:false},503);
  }
}
