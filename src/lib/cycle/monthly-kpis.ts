import {db} from "./repository";

type Row={
  month:string;branch:string;product:string;date:string;source:string;code:string;city:string;
  targetUnits:number;targetRevenue:number;budgetExpense:number;quantity:number;revenue:number;expense:number;
};

export function monthlyKpis(month:string,today:string,cities?:readonly string[]){
  const read=(dataset:string)=>db().prepare("SELECT data FROM intake_register WHERE dataset=?").all(dataset)
      .map(record=>JSON.parse(String(record.data)) as Row);
  const readActual=(dataset:string)=>db().prepare(`SELECT data FROM intake_register
    WHERE dataset=? AND json_extract(data,'$.date')>=? AND json_extract(data,'$.date')<=?`)
    .all(dataset,month+"-01",month===today.slice(0,7)?today:month+"-31")
    .map(record=>JSON.parse(String(record.data)) as Row);
  const branches=new Map(read("branches").map(branch=>[branch.code,branch.city]));
  const visible=(row:Row)=>!cities?.length||cities.includes(branches.get(row.branch)??"");
  const period=(row:Row)=>row.date.slice(0,7)===month&&row.date<=today&&visible(row);
  const key=(row:Row)=>JSON.stringify([row.branch,row.product]);
  const targets=read("salesTargets").filter(visible);
  const budgets=read("budgets").filter(visible);
  const activeTargets=new Map(targets.filter(r=>r.month===month+"-01").map(r=>[key(r),r]));
  const activeBudgets=new Map(budgets.filter(r=>r.month===month+"-01").map(r=>[key(r),r]));
  const invoices=new Map<string,{units:number;revenue:number;returnedUnits:number;returns:number}>();
  const actualInvoiced=readActual("invoices").filter(period);
  const actualExpenses=readActual("expenses").filter(period);
  for(const row of actualInvoiced){
    const id=key(row), total=invoices.get(id)??{units:0,revenue:0,returnedUnits:0,returns:0};
    total.units+=row.quantity;total.revenue+=row.revenue;
    // A return is a negative line in the invoices/returns template; the stored
    // totals keep it net while the reconciliation reports it separately.
    if(row.quantity<0)total.returnedUnits+=Math.abs(row.quantity);
    if(row.revenue<0)total.returns+=Math.abs(row.revenue);
    invoices.set(id,total);
  }
  const expenses=new Map<string,number>();
  for(const row of actualExpenses){
    const id=key(row);expenses.set(id,(expenses.get(id)??0)+row.expense);
  }
  const coverage=new Set([...activeTargets.keys(),...activeBudgets.keys(),...invoices.keys(),...expenses.keys()]);
  const rows=[...coverage].sort().map(id=>{
    const [branch,product]=JSON.parse(id) as [string,string];
    const target=activeTargets.get(id),budget=activeBudgets.get(id),actual=invoices.get(id);
    return {branch,product,targetUnits:target?.targetUnits??null,targetRevenue:target?.targetRevenue??null,
      budgetExpense:budget?.budgetExpense??null,units:actual?.units??null,revenue:actual?.revenue??null,
      returnedUnits:actual?.returnedUnits??null,returns:actual?.returns??null,
      expense:expenses.get(id)??null,targetSource:target?.source??null,budgetSource:budget?.source??null};
  });
  // List periods from actual records even when the corresponding plan is missing.
  const actualMonths=db().prepare(`WITH movements AS (
    SELECT json_extract(data,'$.branch') AS branch, json_extract(data,'$.date') AS day
      FROM intake_register WHERE dataset IN ('invoices','expenses')
    UNION ALL
    SELECT json_extract(data,'$.branch'), json_extract(data,'$.received')
      FROM intake_register WHERE dataset='supplierDeliveries'
  ) SELECT DISTINCT branch, substr(day,1,7) AS month FROM movements WHERE day<=?`).all(today);
  const months=[...new Set([
    month,today.slice(0,7),...targets.map(r=>r.month.slice(0,7)),...budgets.map(r=>r.month.slice(0,7)),
    ...actualMonths.filter(row=>!cities?.length||cities.includes(branches.get(String(row.branch))??"")).map(row=>String(row.month)),
  ])].sort().reverse();
  const incompleteRows=rows.filter(row=>row.targetUnits===null||row.targetRevenue===null||row.budgetExpense===null||
    row.revenue===null||row.expense===null).map(row=>({branch:row.branch,product:row.product}));
  const incomplete=incompleteRows.length;
  const suppliers=new Map<string,{code:string;lines:number;onTimeInFull:number;received:number;rejected:number}>();
  const deliveries=db().prepare(`SELECT data FROM intake_register WHERE dataset='supplierDeliveries'
    AND json_extract(data,'$.received')>=? AND json_extract(data,'$.received')<=?`)
    .all(month+"-01",month===today.slice(0,7)?today:month+"-31");
  for(const entry of deliveries){
    const row=JSON.parse(String(entry.data)) as {
      vendor:string;branch:string;due:string;received:string;ordered:number;delivered:number;rejected:number;
    };
    if((cities?.length&&!cities.includes(branches.get(row.branch)??""))||row.received>today)continue;
    const totals=suppliers.get(row.vendor)??{code:row.vendor,lines:0,onTimeInFull:0,received:0,rejected:0};
    totals.lines++;
    if(row.received<=row.due&&row.delivered-row.rejected>=row.ordered)totals.onTimeInFull++;
    totals.received+=row.delivered;
    totals.rejected+=row.rejected;
    suppliers.set(row.vendor,totals);
  }
  const returnLines=actualInvoiced.filter(row=>row.quantity<0||row.revenue<0);
  return {month,months,today,rows,suppliers:[...suppliers.values()],reconciliation:{
    invoiceLines:actualInvoiced.length,expenseLines:actualExpenses.length,
    returnLines:returnLines.length,
    sourceUnits:actualInvoiced.reduce((sum,row)=>sum+row.quantity,0),
    sourceRevenue:actualInvoiced.reduce((sum,row)=>sum+row.revenue,0),
    sourceExpense:actualExpenses.reduce((sum,row)=>sum+row.expense,0),
    returnUnits:returnLines.reduce((sum,row)=>sum+Math.max(0,-row.quantity),0),
    returnRevenue:returnLines.reduce((sum,row)=>sum+Math.max(0,-row.revenue),0),
    incomplete,incompleteRows,
  }};
}
