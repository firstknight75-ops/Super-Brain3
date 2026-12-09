import {randomUUID} from "node:crypto";
import {z} from "zod";
import {ccpRequest,evaluateCcp} from "./ccp";
import {db} from "../cycle/repository";
import {reconciledFactoryRows} from "./source-files";

const id = z.string().min(1).max(120);
const batch = z.object({id,code:id,customer:id.nullable()});
export const operationsRequest = z.discriminatedUnion("action",[
  ccpRequest,
  z.object({action:z.literal("sync"),actor:id,events:z.array(z.object({
    clientEventId:id,kind:id,actor:id.optional(),
  })).min(1).max(100)}),
  z.object({action:z.literal("recall"),actor:id,lot:id,startedAt:z.number(),
    roots:z.array(id).max(5000),batches:z.array(batch).max(5000),
    links:z.array(z.tuple([id,id])).max(10000)}),
]);
type Operation = z.infer<typeof operationsRequest>;
const offlineKinds = new Set(["output.record","material.consume","material.issue","downtime.record","quality.check"]);

export function handleFactoryOperation(request: Operation) {
  if (request.action === "ccp") return evaluateCcp(request);
  if (request.action === "sync") return {
    rejected:request.events.flatMap(event => {
      const message = event.actor && event.actor !== request.actor ? "الحدث محفوظ لحساب مختلف." :
        !offlineKinds.has(event.kind) ? "هذا الإجراء يتطلب اتصالًا وصلاحية مباشرة." : null;
      return message ? [{clientEventId:event.clientEventId,message}] : [];
    }),
  };
  const graph = new Map<string,string[]>();
  for (const [from,to] of request.links) {
    const children = graph.get(from) ?? [];
    children.push(to);
    graph.set(from,children);
  }
  const impacted = new Set(request.roots);
  for (const current of impacted) {
    for (const child of graph.get(current) ?? []) impacted.add(child);
  }
  const evidenceSource = process.env.SUPER_BRAIN_SHIPMENT_SOURCE;
  const evidence = new Map<string,{customers:Set<string>; documents:Set<string>}>();
  const rows = evidenceSource ? reconciledFactoryRows(evidenceSource,["batchCode","customerCode","shipmentDocument"]) : [];
  for (const row of rows) {
    if (!row.batchCode.trim() || !row.customerCode.trim() || !row.shipmentDocument.trim()) continue;
    const item = evidence.get(row.batchCode) ?? {customers:new Set<string>(),documents:new Set<string>()};
    item.customers.add(row.customerCode);
    item.documents.add(row.shipmentDocument);
    evidence.set(row.batchCode,item);
  }
  const batches = request.batches.filter(item => impacted.has(item.id)).map(item => {
    const shipment = evidence.get(item.code);
    return {...item,shippingStatus:shipment ? "verified" : "unverified",
      customers:shipment ? [...shipment.customers] : [],documents:shipment ? [...shipment.documents] : []};
  });
  const missingBatchLinks = impacted.size - batches.length;
  const missingShipmentLinks = batches.filter(item => item.shippingStatus === "unverified").length;
  const candidateCustomers = [...new Set(batches.flatMap(item => item.customer ? [item.customer] : []))];
  const confirmedCustomers = [...new Set(batches.flatMap(item => item.customers))];
  const complete = impacted.size > 0 && !missingBatchLinks && !missingShipmentLinks;
  const report = {id:randomUUID(),lot:request.lot,batches,candidateCustomers,confirmedCustomers,
    affectedCustomers:complete ? confirmedCustomers : null,missingBatchLinks,missingShipmentLinks,
    coveragePercent:impacted.size ? Math.round((batches.length-missingShipmentLinks)/impacted.size*100) : null,
    elapsedMs:Math.max(0,Date.now()-request.startedAt),state:complete ? "complete" : "incomplete"};
  const database = db();
  database.exec(`CREATE TABLE IF NOT EXISTS factory_recall_drills (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, created_at TEXT NOT NULL, report TEXT NOT NULL)`);
  database.prepare("INSERT INTO factory_recall_drills VALUES (?,?,?,?)")
    .run(report.id,request.actor,new Date().toISOString(),JSON.stringify(report));
  return report;
}
