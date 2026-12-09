import {randomUUID} from "node:crypto";
import {db} from "./repository";
import {respond} from "@/lib/access/server";
import type {AppUser} from "@/lib/dcb/types";
import type {Case} from "./domain";
import {inputFingerprint,type RunProvenance,type ScenarioSource} from "./scenario-provenance";

export type ScenarioEngine = (request:Request)=>Promise<Response>;

type ScenarioContext = {
  record:Case;
  actor:AppUser;
  source:ScenarioSource;
  input?:unknown;
  decorate?:(reply:Record<string,unknown>)=>Record<string,unknown>;
};

export async function runScenario(request:Request, engine:ScenarioEngine, context?:ScenarioContext) {
  if(!context)return engine(request);
  const copy=context.input===undefined ? request.clone() : undefined;
  const response=await engine(request);
  if(!response.ok||response.headers.get("content-type")?.includes("ndjson")){
    void copy?.body?.cancel();
    return response;
  }
  const supplied=copy ? await copy.json() : undefined;
  if(supplied?.input_mode==="example")return response;
  const input=context.input ?? supplied?.input;
  const reply=await response.json();
  const result=reply.result;
  const usable=!!result&&(["OPTIMAL","OK","FEASIBLE_SEARCH","PERISHABLE_DATED","PERISHABLE_UNDATED"].includes(result.status)||
    result.verification?.feasible===true);
  const output=context.decorate ? context.decorate(reply) : reply;
  const requestId=response.headers.get("X-Request-ID")??randomUUID();
  const headers={"X-Request-ID":requestId};
  if(!usable)return respond(output,200,headers);

  const {record,actor,source}=context;
  const origin=source.origin;
  const at=new Date().toISOString(), fingerprint=inputFingerprint(input), operation=String(reply.operation);
  const id=randomUUID();
  const provenance:RunProvenance={
    ...source,requestId,runId:id,actorId:actor.id,accountRole:actor.role,
    permission:"core",engine:reply.engine,contract:"scenario-json/v1",
    inputFingerprint:fingerprint,recordedAt:at,caseVersion:record.version,
    rule:record.detections?.find(event=>event.id===record.detectionId)?.rule,
  };
  db().prepare("INSERT INTO scenario_runs(id,case_id,case_version,operation,actor,created,snapshot,input_fingerprint,origin) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(case_id,case_version,operation,actor,origin,input_fingerprint) DO NOTHING").run(id,record.id,record.version,operation,
    actor.id,at,JSON.stringify({input,result,engine:reply.engine,reference:reply.data_reference,provenance,projection:output.projection}),
    fingerprint,origin);
  const run=db().prepare("SELECT id,snapshot FROM scenario_runs WHERE case_id=? AND case_version=? AND operation=? AND actor=? AND origin=? AND input_fingerprint=?")
    .get(record.id,record.version,operation,actor.id,origin,fingerprint);
  // A replay of the same input from the same source is one run; a manual run and
  // a registered-source run over the same input keep separate rows because their
  // provenance differs.
  if(!run)throw new Error("تعذر تسجيل تشغيل السيناريو.");
  return respond({...output,run_id:String(run.id),provenance:JSON.parse(String(run.snapshot)).provenance as RunProvenance},200,headers);
}
