import {recordEvidence} from "./evidence";
import {createHash} from "node:crypto";
import {db} from "./repository";
import {observe} from "./detect";
import {catalog,scenarioOperations} from "./intake-catalog";
import {CycleError} from "./actions";
import {dateInBaghdad,daysFrom} from "./domain";
import {getRules} from "./live-rules";

function digest(value:unknown){return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))throw new CycleError(422,"الصف يجب أن يكون سجلاً.");
  return value as Record<string,unknown>;
}
function validDay(v:string){return /^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&daysFrom(v,0)===v;}
function normalize(value:unknown,template:(typeof catalog)[string]){
  const row=record(value);
  const keys=new Set(template.fields.map(f=>f.key));
  if(Object.keys(row).some(k=>!keys.has(k)))throw new CycleError(422,"يوجد عمود غير معروف في القالب.");
  return Object.fromEntries(template.fields.flatMap<[string, unknown]>(f=>{
    const v=row[f.key];
    if(v==null||v===""){if(f.required)throw new CycleError(422,"الحقل مطلوب · "+f.key);return [];}
    if(f.type==="number"){
      const n=typeof v==="number"?v:typeof v==="string"&&/^-?\d+(?:\.\d+)?$/.test(v.trim())?Number(v):NaN;
      if(!Number.isFinite(n)||Math.abs(n)>1e13)throw new CycleError(422,"قيمة رقمية غير صالحة · "+f.key);
      return [[f.key,n]];
    }
    if(f.type==="json"){
      try{return [[f.key,record(typeof v==="string"?JSON.parse(v):v)]];}
      catch{throw new CycleError(422,"راجع كائن JSON · "+f.key);}
    }
    if(typeof v!=="string"||!v.trim()||v.trim().length>250||f.type==="date"&&!validDay(v.trim()))
      throw new CycleError(422,"راجع الحقل · "+f.key);
    return [[f.key,v.trim()]];
  }));
}

function validateCommercialReferences(dataset:string,row:Record<string,unknown>,today:string){
  if(process.env.SEZAR_COMMERCIAL!=="1")return;
  const checks:Record<string,readonly [string,string][]> = {
    supplierDeliveries:[["vendor","vendors"],["branch","branches"],["product","products"]],
    invoices:[["branch","branches"],["product","products"],["customer","customers"]],
    salesTargets:[["branch","branches"],["product","products"]],
    budgets:[["branch","branches"],["product","products"]],
    expenses:[["branch","branches"],["product","products"]],
    batches:[["branch","branches"],["product","products"]],
    transfers:[["from","branches"],["to","branches"],["product","products"]],
    collections:[["customer","customers"]],receivables:[["customer","customers"]],
    costs:[["branch","branches"],["product","products"]],
    pricing:[["branch","branches"],["product","products"]],
    visits:[["branch","branches"],["customer","customers"]],
    campaigns:[["branch","branches"],["product","products"]],
  };
  const lookup=db().prepare("SELECT 1 FROM intake_register WHERE dataset=? AND record_key=?");
  for(const [field,source] of checks[dataset]??[]){
    if(!lookup.get(source,JSON.stringify([row[field]])))
      throw new CycleError(422,"سجّل الرمز المرجعي قبل استيراد الحركة · "+field+" · "+row[field]);
  }
  if(["invoices","expenses","collections","visits","transfers"].includes(dataset)&&String(row.date)>today)
    throw new CycleError(422,"تاريخ الحركة الفعلية لا يمكن أن يكون في المستقبل.");
}

export function runIntake(input:Record<string,unknown>,actor:string) {
  const dataset=String(input.dataset);
  if(!Object.hasOwn(catalog,dataset)||!Array.isArray(input.rows)||!input.rows.length||input.rows.length>500||
     !["preview","commit"].includes(String(input.action)))throw new CycleError(422,"اختر قالباً وملفاً يحوي 1 إلى 500 صف.");
  const template=catalog[dataset];
  const d=db(); const today=dateInBaghdad();
  const errors:{row:number;message:string}[]=[];
  const rows=input.rows.flatMap((v,i)=>{
    try{return [{number:i+2,row:normalize(v,template)}];}
    catch(e){errors.push({row:i+2,message:e instanceof CycleError?e.message:"صف غير صالح."});return [];}
  });
  const batchId=digest([dataset,rows.map(x=>x.row)]);
  const summary={batchId,rows:input.rows.length,errors,sample:rows.slice(0,5).map(x=>x.row)};
  if(errors.length)return {...summary,ready:false,committed:false};
  d.exec("BEGIN IMMEDIATE");
  try {
    const token=digest([batchId,today,getRules(d),process.env.SEZAR_COMMERCIAL==="1"]);
    if(input.action==="commit"&&input.token!==token)throw new CycleError(409,"تغيّرت المدخلات أو القواعد. أعد المعاينة.");
    if(d.prepare("SELECT 1 FROM intake_batches WHERE id=?").get(batchId)){
      d.exec("ROLLBACK");
      return {...summary,token,ready:true,committed:input.action==="commit",alreadyImported:true};
    }
    const list=template.target==="observation"?[...rows].sort((a,b)=>String(a.row.date).localeCompare(String(b.row.date))):rows;
    const register=d.prepare("INSERT INTO intake_register VALUES(?,?,?,?) ON CONFLICT(dataset,record_key) DO UPDATE SET batch_id=excluded.batch_id,data=excluded.data");
    const storedBranch=["invoices","expenses","supplierDeliveries"].includes(dataset)
      ? d.prepare("SELECT json_extract(data,'$.branch') AS branch FROM intake_register WHERE dataset=? AND record_key=?")
      : undefined;
    const found=new Set<string>();
    for(const {number,row} of list){
      d.exec("SAVEPOINT intake_row");
      try{
        const key=JSON.stringify(template.keys.map(k=>row[k]));
        if(found.has(key))throw new CycleError(422,"المفتاح مكرر داخل الملف.");
        found.add(key);
        validateCommercialReferences(dataset,row,today);
        const existing=storedBranch?.get(dataset,key);
        if(existing&&existing.branch!==row.branch)
          throw new CycleError(422,"رقم المستند والسطر مسجّلان لفرع آخر. استخدم مرجعاً فريداً من المصدر قبل الاستيراد.");
        if(dataset==="supplierDeliveries"&&(Number(row.ordered)<=0||Number(row.delivered)<0||
          Number(row.rejected)<0||Number(row.rejected)>Number(row.delivered)||String(row.received)>today))
          throw new CycleError(422,"راجع كميات أمر التوريد والمستلم والمرفوض وتاريخ الاستلام.");
        if(dataset==="salesTargets"||dataset==="budgets"){
          const measures=dataset==="salesTargets"?["targetUnits","targetRevenue"]:["budgetExpense"];
          if(!String(row.month).endsWith("-01")||measures.some(k=>Number(row[k])<0))
            throw new CycleError(422,"استخدم أول يوم في الشهر وأرقاماً غير سالبة للهدف والميزانية.");
        }
        if(dataset==="expenses"&&String(row.date)>today)throw new CycleError(422,"لا يمكن تسجيل مصروف فعلي بتاريخ مستقبلي.");
        if(template.target==="observation")observe({...row,topic:template.tag},actor,today,true);
        else if(template.target==="evidence"){
          recordEvidence(d,row,template.tag as "proof" | "measure",actor,today,"import");
        }else if(dataset==="scenarios"){
          if(!scenarioOperations.includes(String(row.operation))||!d.prepare("SELECT id FROM cases WHERE id=?").get(String(row.caseId)))
            throw new CycleError(422,"راجع معرّف القضية ونوع العملية.");
          d.prepare("INSERT INTO scenario_inputs VALUES(?,?,?,?) ON CONFLICT(case_id,operation) DO UPDATE SET source=excluded.source,input=excluded.input")
            .run(String(row.caseId),String(row.operation),String(row.source),JSON.stringify(row.input));
        }
        register.run(dataset,key,batchId,JSON.stringify(row));
        d.exec("RELEASE intake_row");
      }catch(e){
        d.exec("ROLLBACK TO intake_row; RELEASE intake_row");
        if(!(e instanceof CycleError))throw e;
        errors.push({row:number,message:e.message});
      }
    }
    if(input.action!=="commit"||errors.length){
      d.exec("ROLLBACK");return {...summary,token,ready:!errors.length,committed:false};
    }
    d.prepare("INSERT INTO intake_batches VALUES(?,?,?,?,?)").run(batchId,dataset,actor,new Date().toISOString(),rows.length);
    d.exec("COMMIT");return {...summary,token,ready:true,committed:true};
  }catch(e){d.exec("ROLLBACK");throw e;}
}
