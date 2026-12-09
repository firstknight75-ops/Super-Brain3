import {runScenario} from "@/lib/cycle/scenario-runs";
import {readState} from "@/lib/cycle/repository";
import {mayReadCase} from "@/lib/access/policy";
import {AccessError} from "@/lib/access/server";
import { failed, requirePrincipal } from "@/lib/access/server";
import { decisionCorePost } from "@/lib/decision-core/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const user=requirePrincipal(request,"core");
    const id=new URL(request.url).searchParams.get("case");
    if(!id)return decisionCorePost(request);
    const c=readState().cases.find(c=>c.id===id&&mayReadCase(user,c));
    if(!c)throw new AccessError(404,"القضية غير متاحة.");
    return await runScenario(request,decisionCorePost,{record:c,actor:user,source:{origin:"manual"}});
  } catch (error) { return failed(error); }
}
