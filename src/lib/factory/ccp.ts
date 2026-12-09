import {z} from "zod";
import {db} from "../cycle/repository";

const id = z.string().min(1).max(120);
const rule = z.object({spec:id,line:id,version:id,unit:id,min:z.number().optional(),max:z.number().optional()})
  .refine(value => (value.min !== undefined || value.max !== undefined) &&
    (value.min === undefined || value.max === undefined || value.min <= value.max));
const rules = z.array(rule).max(1).parse(JSON.parse(process.env.SUPER_BRAIN_CCP_RULES ?? "[]"));

export const ccpRequest = z.object({action:z.literal("ccp"),actor:id,check:id,batch:id,
  spec:id,line:id,unit:id,value:z.number(),recordedAt:z.iso.datetime()});

export function evaluateCcp(input: z.infer<typeof ccpRequest>) {
  const database = db();
  database.exec(`CREATE TABLE IF NOT EXISTS factory_ccp_decisions (
    check_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
    result TEXT NOT NULL)`);
  const previous = database.prepare("SELECT result FROM factory_ccp_decisions WHERE check_id=?").get(input.check);
  if (previous) {
    const decision = JSON.parse(String(previous.result));
    if (JSON.stringify(decision.input) !== JSON.stringify(input)) return {state:"pending"};
    return decision;
  }
  const config = rules.find(item => item.spec === input.spec && item.line === input.line);
  if (!config) return {state:"pending"};
  const state = input.unit !== config.unit ||
    (config.min !== undefined && input.value < config.min) ||
    (config.max !== undefined && input.value > config.max) ? "deviation" : "pass";
  const result = {state,rule:config,input,incidentId:state === "deviation" ? `ccp:${input.check}` : null};
  database.prepare("INSERT INTO factory_ccp_decisions VALUES (?,?,?,?)")
    .run(input.check,input.batch,input.recordedAt,JSON.stringify(result));
  return result;
}
