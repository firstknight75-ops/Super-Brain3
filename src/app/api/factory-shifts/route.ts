import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {handleShift,shiftRequest} from "@/lib/factory/shift-handover";

export async function POST(request: Request) {
  try {
    requirePrincipal(request,"sources_admin");
    const parsed = shiftRequest.safeParse(await bodyOf(request,1024*1024));
    if (!parsed.success) return respond({error:"بيانات تسليم الوردية غير صالحة."},422);
    const result = handleShift(parsed.data);
    return respond(result,result.error ? 409 : 200);
  } catch (error) { return failed(error); }
}
