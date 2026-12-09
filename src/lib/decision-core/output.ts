import {z} from "zod";

const numeric = z.number();
const status = z.object({status:z.string().min(1)}).passthrough();
const schemas = {
  demand: status.extend({levels:z.array(numeric).min(1),daily:z.array(z.array(numeric)).min(1)}),
  pricing: status.extend({recommended_price:numeric,profit_at_recommended:numeric}),
  transfer: status.extend({moves:z.array(z.object({from:z.string(),to:z.string(),product:z.string(),units:numeric})),total_cost:numeric}),
  expiry: status.extend({available:numeric,receipts:z.array(z.object({remaining:numeric})),expiry_cutoff:z.iso.date()}),
  comparison: status.extend({recommendation:z.string(),alternatives:z.array(z.object({key:z.string(),eligible:z.boolean(),delta:numeric}))}),
  portfolio: status.extend({selected:z.array(z.string()),spend:numeric}),
  portfolio_batch: status.extend({runs:z.array(z.object({solver:z.string(),status:z.string()}))}),
};

const replySchema = z.object({
  operation:z.enum(["demand","pricing","transfer","expiry","comparison","portfolio","portfolio_batch"]),
  engine:z.string().min(1),
  input_mode:z.enum(["manual","example"]),
  data_reference:z.string().min(1),
  read_only:z.literal(true),
  result:status,
});

export function validWorkerReply(value:unknown, operation:unknown) {
  const parsed=replySchema.safeParse(value);
  if(!parsed.success||parsed.data.operation!==operation)return false;
  const {result}=parsed.data;
  const complete=["OK","OPTIMAL","FEASIBLE_SEARCH","PERISHABLE_DATED","PERISHABLE_UNDATED","NO_TRANSFER_NEEDED"].includes(result.status);
  if(!complete)return true;
  if(!schemas[parsed.data.operation].safeParse(result).success)return false;
  if(parsed.data.operation==="demand"){
    const demand=schemas.demand.parse(result);
    return demand.daily.every(row=>row.length===demand.levels.length);
  }
  return true;
}
