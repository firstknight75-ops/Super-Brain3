import {createHash} from "node:crypto";

export function inputFingerprint(input: unknown) {
  return createHash("sha256").update(JSON.stringify(input) ?? "null").digest("hex");
}

export type ScenarioOrigin = "manual" | "registered-source" | "observation-derived";
export type ScenarioSource = {
  origin: ScenarioOrigin;
  sourceRevision?: number;
  period?: {start:string;end:string;timezone:"Asia/Baghdad"};
  quantityUnit?: "unverified" | "item-unit";
  quantitySeries?: "unverified" | "daily-demand";
  references?: readonly string[];
};

export type RunProvenance = ScenarioSource & {
  requestId:string;
  runId:string;
  actorId:string;
  accountRole:string;
  permission:"core";
  engine:string;
  contract:string;
  inputFingerprint:string;
  recordedAt:string;
  caseVersion:number;
  rule?:unknown;
};
