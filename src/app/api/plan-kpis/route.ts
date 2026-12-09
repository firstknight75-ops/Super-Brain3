import {requirePrincipal,respond,failed} from "@/lib/access/server";
import {allowed} from "@/lib/access/policy";
import {monthlyKpis} from "@/lib/cycle/monthly-kpis";
import {dateInBaghdad} from "@/lib/cycle/domain";

export function GET(request:Request){
  try{
    const user=requirePrincipal(request);
    if(!allowed(user,"dashboard")&&!allowed(user,"pulse"))return respond({error:"هذه الصلاحية غير متاحة لحسابك."},403);
    const today=dateInBaghdad();
    const month=new URL(request.url).searchParams.get("month")??today.slice(0,7);
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return respond({error:"اختر شهراً صالحاً."},422);
    return respond(monthlyKpis(month,today,user.cities));
  }catch(e){return failed(e);}
}
