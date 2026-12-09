import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {extensionRequest,runExtension} from "@/lib/factory/decision-extensions";

export async function POST(request:Request) {
  try {
    requirePrincipal(request,"sources_admin");
    const input = extensionRequest.safeParse(await bodyOf(request,1024*1024));
    return input.success ? respond(runExtension(input.data)) : respond({error:"عقد تحليل المصنع غير صالح."},422);
  } catch (error) { return failed(error); }
}
