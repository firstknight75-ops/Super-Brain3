import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { featureForPath } from "./lib/licensing/features.mjs";
import { licenseStatus } from "./lib/licensing/server.mjs";
import * as access from "./app/api/access/[resource]/route";
import * as health from "./app/api/health/route";
import * as intake from "./app/api/intake/route";
import * as observations from "./app/api/observations/route";
import * as cycle from "./app/api/cycle/route";
import * as scenario from "./app/api/cases/[id]/scenario/route";
import * as engine from "./app/api/decision-core/route";
import * as metrics from "./app/api/plan-kpis/route";
import * as strategy from "./app/api/strategy/route";
import * as governance from "./app/api/raid/route";
import * as rules from "./app/api/rules/route";
import * as factoryData from "./app/api/factory-data/route";
import * as factoryShifts from "./app/api/factory-shifts/route";
import * as factoryOperations from "./app/api/factory-operations/route";
import * as factoryAnalysis from "./app/api/factory-analysis/route";

type Context = { params: Promise<Record<string,string>> };
type Route = Partial<Record<"GET"|"POST",(request:Request,context:Context)=>Response|Promise<Response>>>;
const routes:Record<string,Route> = {
  health,intake,observations,cycle,"decision-core":engine,"plan-kpis":metrics,strategy,raid:governance,rules,"factory-data":factoryData,"factory-shifts":factoryShifts,"factory-operations":factoryOperations,"factory-analysis":factoryAnalysis,
};
const digest=(value:string)=>createHash("sha256").update(value).digest();
const clientId=process.env.SUPER_BRAIN_CLIENT_ID;
const clientKey=process.env.SUPER_BRAIN_CLIENT_KEY;
if(!clientId||!clientKey||clientKey.length<32)
  throw new Error("Set SUPER_BRAIN_CLIENT_ID and a random SUPER_BRAIN_CLIENT_KEY of at least 32 characters.");
const clientDigest=digest(clientKey);
factoryData.startFactoryFolderReader();

function failure(status:number,code:string,error:string){
  return Response.json({error,code},{status});
}

async function body(input:IncomingMessage){
  const parts:Buffer[]=[];
  let bytes=0;
  for await(const chunk of input.iterator({destroyOnReturn:false})){
    bytes+=chunk.length;
    if(bytes>1024*1024){input.resume();return null;}
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function dispatch(input:IncomingMessage,requestId:string){
  const url=new URL(input.url??"/","http://localhost");
  const match=url.pathname.match(/^\/api\/v1\/([^/]+)(?:\/([^/]+))?(?:\/(scenario))?\/?$/);
  if(!match)return failure(404,"NOT_FOUND","المسار غير متاح.");
  const [,name,identifier,operation]=match;
  const headers=new Headers();
  for(const [key,value] of Object.entries(input.headers)){
    if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(", "):value);
  }
  headers.set("x-request-id",requestId);
  if(process.env.SEZAR_COMMERCIAL==="1"&&process.env.SEZAR_TRUST_CADDY==="1"&&
     (headers.get("x-forwarded-proto")!=="https"||!headers.get("x-sezar-client-ip")))
    return failure(426,"HTTPS_REQUIRED","استخدم عنوان HTTPS المعتمد.");
  if(name!=="health"&&(headers.get("x-super-brain-client")!==clientId||
    !timingSafeEqual(digest(headers.get("x-super-brain-key")??""),clientDigest)))
    return failure(401,"CLIENT_AUTH_REQUIRED","بيانات اعتماد التطبيق مطلوبة.");
  headers.delete("x-super-brain-key");

  const accessPaths=["login","logout","session","activation","profile","password","permissions","users","page-visibility","audit-verify","audit-checkpoint"];
  const resource=name==="access"&&identifier&&accessPaths.includes(identifier)?identifier:null;
  const caseScenario=name==="cases"&&identifier&&operation==="scenario";
  const route=resource&&!operation?access:caseScenario?scenario:
    !identifier&&Object.hasOwn(routes,name)?routes[name]:undefined;
  if(!route)return failure(404,"NOT_FOUND","المسار غير متاح.");
  const method=input.method;
  const handler=method==="GET"?route.GET:method==="POST"?route.POST:undefined;
  if(!handler)return failure(405,"METHOD_NOT_ALLOWED","الطريقة غير مدعومة.");

  const path=url.pathname.replace(/^\/api\/v1\//,"/api/").replace(/\/$/,"");
  const license=licenseStatus();
  const free=["/api/health","/api/access/login","/api/access/logout","/api/access/session","/api/access/activation"];
  const feature=featureForPath(path);
  if(license.required&&!license.active&&!free.includes(path))
    return failure(402,"LICENSE_REQUIRED","ترخيص التطبيق غير مفعّل أو منتهٍ.");
  if(license.required&&feature&&!license.features.includes(feature))
    return failure(403,"FEATURE_NOT_LICENSED","ترخيص هذه الميزة غير مفعّل.");

  const payload=method==="POST"?await body(input):undefined;
  if(payload===null)return failure(413,"BODY_TOO_LARGE","حجم الطلب يتجاوز الحد.");
  const request=new Request(new URL(path+url.search,url),{method,headers,body:payload});
  return handler(request,{params:Promise.resolve(resource?{resource}:caseScenario?{id:decodeURIComponent(identifier)}:{})});
}

async function write(output:ServerResponse,response:Response,requestId:string){
  const headers=Object.fromEntries(response.headers.entries());
  delete headers["set-cookie"];
  const cookies=response.headers.getSetCookie();
  if(cookies.length)output.setHeader("Set-Cookie",cookies);
  output.writeHead(response.status,{...headers,"x-request-id":requestId,"cache-control":"no-store"});
  if(response.body)await pipeline(Readable.fromWeb(response.body),output);
  else output.end();
}
const codes:Record<number,string>={400:"BAD_REQUEST",401:"AUTH_REQUIRED",402:"LICENSE_REQUIRED",403:"FORBIDDEN",
  404:"NOT_FOUND",405:"METHOD_NOT_ALLOWED",409:"CONFLICT",413:"BODY_TOO_LARGE",422:"INVALID_INPUT",
  426:"HTTPS_REQUIRED",429:"RATE_LIMIT",500:"INTERNAL_ERROR",503:"UNAVAILABLE"};
createServer(async(input,output)=>{
  const requestId=randomUUID();
  try{
    let result=await dispatch(input,requestId);
    if(result.headers.get("content-type")?.includes("application/json")){
      const data=await result.json();
      const headers=new Headers(result.headers);
      headers.delete("content-length");
      result=Response.json({status:result.ok?"ok":"error",...data,
        code:data.code??(result.ok?"OK":codes[result.status]??"REQUEST_FAILED"),requestId},
        {status:result.status,headers});
    }
    await write(output,result,requestId);
  }catch(error){
    if(output.headersSent){output.destroy();return;}
    const invalid=error instanceof URIError;
    if(!invalid)console.error({requestId,event:"request_failed"});
    await write(output,Response.json({status:"error",code:invalid?"BAD_REQUEST":"INTERNAL_ERROR",requestId,
      error:invalid?"مسار غير صالح.":"تعذّر إتمام الطلب."},{status:invalid?400:500}),requestId);
  }
}).listen(Number(process.env.PORT??7070),process.env.HOSTNAME_BIND??"127.0.0.1");
