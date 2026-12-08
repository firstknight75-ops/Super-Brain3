import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {handleFactoryOperation,operationsRequest} from "@/lib/factory/operations";

export async function POST(request: Request) {
  try {
    requirePrincipal(request,"sources_admin");
    const parsed = operationsRequest.safeParse(await bodyOf(request,1024*1024));
    if (!parsed.success) return respond({error:"بيانات العملية غير صالحة."},422);
    return respond(handleFactoryOperation(parsed.data));
  } catch (error) { return failed(error); }
}
