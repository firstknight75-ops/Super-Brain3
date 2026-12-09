import {randomUUID} from "node:crypto";
import {validWorkerReply} from "./output";
import { execFile } from "node:child_process";
import { resolve } from "node:path";

const MAX_BODY = 64 * 1024;
const MAX_CHILDREN = 2;
const CHILD_TIMEOUT_MS = 18_000;
const shared=globalThis as typeof globalThis & {sezarWorkerPool?:{children:number}};
const pool=shared.sezarWorkerPool??={children:0};

class DecisionError extends Error {
  constructor(public readonly status: number, message: string, public readonly code="decision_error") {
    super(message);
  }
}

const result = (status: number, payload: unknown, requestId: string) =>
  Response.json(payload, { status, headers: { "Cache-Control": "no-store", "X-Request-ID": requestId } });

async function boundedJson(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new DecisionError(415, "أرسل المدخلات بصيغة JSON.");
  }
  const announcedSize = Number(request.headers.get("content-length") || 0);
  if (announcedSize > MAX_BODY) throw new DecisionError(413, "حجم المدخلات يتجاوز 64 كيلوبايت.");
  const reader = request.body?.getReader();
  if (!reader) throw new DecisionError(400, "مدخلات الحساب مطلوبة.");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY) {
        await reader.cancel();
        throw new DecisionError(413, "حجم المدخلات يتجاوز 64 كيلوبايت.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new TypeError();
    return data as Record<string, unknown>;
  } catch {
    throw new DecisionError(400, "تعذر قراءة JSON المدخلات.");
  }
}

function calculate(input: Record<string, unknown>, signal: AbortSignal, progress?:(record:unknown)=>void): Promise<unknown> {
  if (pool.children >= MAX_CHILDREN) {
    throw new DecisionError(503, "المحلّل مشغول الآن. أعد تشغيل الحساب بعد قليل.","worker_busy");
  }
  pool.children++;
  const python = process.env.SEZAR_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const entry = resolve(process.cwd(), "python", "decision_worker.py");

  return new Promise((resolveResult, reject) => {
    try {
      const child = execFile(/* turbopackIgnore: true */ python, ["-B", "-X", "utf8", entry,...(progress?["--progress"]:[])], {
        timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 512 * 1024, encoding: "utf8",
        windowsHide: true, signal, env: {
          ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1",
        },
      }, (error, stdout) => {
        pool.children--;
        if (error) {
          const timedOut = error.killed && error.signal === "SIGKILL";
          reject(new DecisionError(timedOut ? 504 : 503, timedOut
            ? "انتهت مهلة الحساب. جرّب نطاقاً أصغر."
            : "تعذر تشغيل نواة Python. تحقق من تثبيت الاعتماديات ومسار Python.",timedOut?"worker_timeout":"worker_unavailable"));
          return;
        }
        let output;
        try { output = JSON.parse(stdout); }
        catch { reject(new DecisionError(502, "تعذرت قراءة استجابة نواة القرار.")); return; }
        if (output?.ok === true && validWorkerReply(output.value,input.operation)) resolveResult(output.value);
        else if (output?.ok === false && typeof output.error === "string") reject(new DecisionError(422, output.error,"invalid_worker_input"));
        else reject(new DecisionError(502, "استجابة نواة القرار غير مكتملة.","worker_output_invalid"));
      });
      if(progress){
        let buffer="";
        child.stderr?.setEncoding("utf8").on("data",(chunk:string)=>{
          buffer+=chunk;const lines=buffer.split("\n");buffer=lines.pop()??"";
          for(const line of lines){try{progress(JSON.parse(line));}catch{/* Only verified JSON checkpoints are published. */}}
        });
      }
      child.stdin?.on("error", () => { /* Exit status is handled by execFile. */ });
      child.stdin?.end(JSON.stringify(input));
    } catch {
      pool.children--;
      reject(new DecisionError(503, "خدمة نواة القرار غير متاحة."));
    }
  });
}

export async function decisionCorePost(request: Request) {
  const requestId=randomUUID(), start=performance.now();
  const trace=(status:number,reason:string,operation?:unknown)=>{
    if(process.env.SEZAR_TRACE_WORKER!=="1")return;
    const name=typeof operation==="string"&&["demand","pricing","transfer","expiry","comparison","portfolio","portfolio_batch"].includes(operation)
      ? operation : "unknown";
    console.info(JSON.stringify({event:"decision-worker",requestId,operation:name,status,reason,elapsedMs:Math.round(performance.now()-start)}));
  };
  let operation:unknown;
  try {
    if (request.headers.get("sec-fetch-site") === "cross-site") {
      throw new DecisionError(403, "افتح الحساب من صفحة التطبيق.");
    }
    const data = await boundedJson(request);
    operation=data.operation;
    if(request.headers.get("accept")==="application/x-ndjson"){
      const abort=new AbortController(),signal=AbortSignal.any([abort.signal,request.signal]);
      const stream=new ReadableStream<Uint8Array>({
        start(controller){
          const encoder=new TextEncoder();
          const emit=(value:unknown)=>{if(!signal.aborted)controller.enqueue(encoder.encode(JSON.stringify(value)+"\n"));};
          Promise.resolve().then(()=>calculate(data,signal,checkpoint=>emit({checkpoint}))).then(reply=>{trace(200,"completed",operation);emit({reply});})
            .catch(error=>{trace(error instanceof DecisionError?error.status:500,error instanceof DecisionError?error.code:"unexpected",operation);emit({error:error instanceof DecisionError?error.message:"تعذر تشغيل الحساب."});})
            .finally(()=>{if(!signal.aborted)controller.close();});
        },
        cancel(){abort.abort();}
      });
      return new Response(stream,{headers:{"Content-Type":"application/x-ndjson","Cache-Control":"no-store","X-Request-ID":requestId}});
    }
    const payload=await calculate(data,request.signal);
    trace(200,"completed",operation);
    return result(200,payload,requestId);
  } catch (error) {
    trace(error instanceof DecisionError?error.status:500,error instanceof DecisionError?error.code:"unexpected",operation);
    if (error instanceof DecisionError) return result(error.status, { error: error.message },requestId);
    return result(500, { error: "تعذر إكمال الطلب." },requestId);
  }
}
