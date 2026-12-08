import {z} from "zod";
import {bodyOf,requirePrincipal,respond,failed} from "@/lib/access/server";
import {configureFactorySources,receive,scanFactoryFolder,statusFor} from "@/lib/factory/source-files";

const profiles = configureFactorySources();
const folder = process.env.SUPER_BRAIN_FACTORY_INBOX;
const submission = z.object({source:z.string(),period:z.string(),content:z.string(),
  manifest:z.string().optional()});

export function startFactoryFolderReader() {
  if (!folder || !profiles.length) return;
  let scanning = false;
  const scan = async () => {
    if (scanning) return;
    scanning = true;
    try { await scanFactoryFolder(profiles,folder); }
    catch { console.error("factory_source_scan_failed"); }
    finally { scanning = false; }
  };
  void scan();
  setInterval(scan, 60_000).unref();
}

export function GET(request: Request) {
  try {
    requirePrincipal(request,"sources_admin");
    return respond({expectations:profiles.map(profile => statusFor(profile,profiles))});
  } catch (error) { return failed(error); }
}

export async function POST(request: Request) {
  try {
    const principal = requirePrincipal(request,"sources_admin");
    const result = submission.safeParse(await bodyOf(request,1024*1024));
    if (!result.success) return respond({error:"حدّد المصدر والفترة ومحتوى الملف."},422);
    const {source,period,content,manifest} = result.data;
    const profile = profiles.find(item => item.source === source && item.period === period);
    if (!profile) return respond({error:"المصدر والفترة غير مهيّأين للاستيراد."},422);
    const received = receive(profile,profiles,content,"upload",principal.id,manifest);
    if (received.error) return respond({error:received.error,code:(received as {code?:string}).code},422);
    return respond(received);
  } catch (error) { return failed(error); }
}
