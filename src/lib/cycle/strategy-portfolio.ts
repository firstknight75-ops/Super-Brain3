import {z} from "zod";

export const distributionDepartments={
  warehouse:"المستودع",logistics:"اللوجستيات",sales:"المبيعات",service:"خدمة العملاء",
  purchasing:"المشتريات",finance:"المالية",
} as const;
export type DistributionDepartment=keyof typeof distributionDepartments;
export const departments=z.enum(["warehouse","logistics","sales","service","purchasing","finance"]);
export const workKinds={programme:"برنامج",project:"مشروع",initiative:"مبادرة"} as const;
// نسبة الأثر المنسوب للعمل على القضية. القيمة القديمة legacy للسجلات التي سبقت إضافة النسبة.
export const impactBasisInput=z.enum(["direct","shared","allocated","estimated"]);
export type ImpactBasis=z.infer<typeof impactBasisInput>|"legacy";
export const impactBasisLabels:Record<ImpactBasis,string>={
  direct:"أثر كامل منسوب لهذا العمل",
  shared:"نتيجة مشتركة بين عدة أعمال",
  allocated:"توزيع نسبي بحسب مساهمة موثقة",
  estimated:"تقدير موثق بلا قياس مباشر",
  legacy:"غير مذكور (سجل سابق)",
};

export const distributionLibrary=[
  {id:"units-hour",area:"مركز التوزيع",title:"الوحدات لكل ساعة عمل",unit:"وحدة/ساعة",direction:"increase",teams:["warehouse"]},
  {id:"pick-accuracy",area:"مركز التوزيع",title:"دقة الانتقاء",unit:"٪",direction:"increase",teams:["warehouse"]},
  {id:"perfect-order",area:"مركز التوزيع",title:"نسبة الطلب المثالي",unit:"٪",direction:"increase",teams:["warehouse","sales","service"]},
  {id:"cube",area:"مركز التوزيع",title:"استغلال المساحة",unit:"٪",direction:"increase",teams:["warehouse"]},
  {id:"downtime",area:"مركز التوزيع",title:"توقف معدات المناولة",unit:"ساعة",direction:"decrease",teams:["warehouse"]},
  {id:"on-time",area:"الميل الأخير",title:"التسليم في الموعد",unit:"٪",direction:"increase",teams:["logistics","warehouse"]},
  {id:"first-attempt",area:"الميل الأخير",title:"نجاح التسليم من المحاولة الأولى",unit:"٪",direction:"increase",teams:["logistics","service"]},
  {id:"exceptions",area:"الميل الأخير",title:"استثناءات التسليم",unit:"طلب",direction:"decrease",teams:["logistics","service"]},
  {id:"delivery-cost",area:"الميل الأخير",title:"تكلفة التوصيل الواحد",unit:"د.ع/توصيل",direction:"decrease",teams:["logistics","finance"]},
  {id:"route-density",area:"الميل الأخير",title:"كثافة المسار",unit:"توقف/مسار",direction:"increase",teams:["logistics"]},
  {id:"delivery-csat",area:"الميل الأخير",title:"رضا العميل عن التوصيل",unit:"٪",direction:"increase",teams:["logistics","service"]},
  {id:"matrix-price",area:"هامش الخدمة",title:"البنود تحت سعر المصفوفة دون مبرر",unit:"٪",direction:"decrease",teams:["sales","finance"]},
  {id:"first-pick",area:"هامش الخدمة",title:"التلبية من الانتقاء الأول",unit:"٪",direction:"increase",teams:["warehouse","sales"]},
  {id:"unprofitable",area:"هامش الخدمة",title:"العملاء غير المربحين بعد تكلفة الخدمة",unit:"٪",direction:"decrease",teams:["finance","sales","logistics"]},
] as const;

const id=z.string().uuid();
const text=z.string().trim().min(1).max(180);
const delta=z.number().finite().min(-1e9).max(1e9);
const funding=z.number().int().min(0).max(1e12);
const capacity=z.number().int().min(0).max(1e7);

const work=z.object({
  id,title:text,kind:z.enum(["programme","project","initiative"]),resultId:id,
  mechanism:z.string().trim().min(8).max(600),department:departments,market:text,
  budget:funding,hours:capacity,status:z.enum(["candidate","active","complete"]),
  estimate:delta.nullable(),estimateSource:z.string().trim().max(180),
  secondary:z.object({resultId:id,impact:delta}).nullable(),
  observation:z.object({impact:delta,reference:text,day:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).nullable(),
});
const synergy=z.object({first:id,second:id,impact:delta,reference:text});

export const strategicPortfolio=z.object({work:z.array(work).max(100),synergies:z.array(synergy).max(100)});
export type StrategicPortfolio=z.infer<typeof strategicPortfolio>;
export type StrategicWork=StrategicPortfolio["work"][number];
export const emptyPortfolio:StrategicPortfolio={work:[],synergies:[]};
export const allocationInput=z.object({resultId:id,secondaryId:id.nullable(),budget:funding,hours:capacity,
  cut:z.number().int().min(0).max(100)});

type AllocationInput=z.infer<typeof allocationInput>;

// Portfolio size is bounded by the document schema (100 works per result).
// Up to 16 candidates are solved exactly; larger groups use a deterministic
// greedy search with declared synergy pairs and swaps.
export const portfolioCandidateLimit=100;
export const portfolioExactLimit=16;

// For small decision groups, enumerate every feasible subset, including pairs
// whose modeled combined impact can exceed either standalone contribution.
export function allocateStrategicPortfolio(portfolio:StrategicPortfolio,input:AllocationInput){
  const group=portfolio.work.filter(item=>item.resultId===input.resultId&&item.status==="candidate");
  const candidates=group.filter(item=>item.estimate!==null);
  if(candidates.length>portfolioCandidateLimit)return null;
  const indices=new Map(candidates.map((item,index)=>[item.id,index]));
  const pairs=portfolio.synergies.filter(pair=>indices.has(pair.first)&&indices.has(pair.second));
  const bonuses=pairs.map(pair=>({mask:(1<<indices.get(pair.first)!)|(1<<indices.get(pair.second)!),impact:pair.impact}));
  const exact=candidates.length<=portfolioExactLimit;

  function exactSolve(budget:number){
    let best={items:[] as StrategicWork[],budget:0,hours:0,impact:0,synergy:0};
    for(let mask=1;mask<(1<<candidates.length);mask++){
      const items=candidates.filter((_,i)=>(mask&(1<<i))!==0);
      const spend=items.reduce((sum,item)=>sum+item.budget,0);
      const hours=items.reduce((sum,item)=>sum+item.hours,0);
      if(spend>budget||hours>input.hours)continue;
      const synergy=bonuses.reduce((sum,bonus)=>sum+((mask&bonus.mask)===bonus.mask?bonus.impact:0),0);
      const impact=items.reduce((sum,item)=>sum+(item.estimate??0),synergy);
      if(impact>best.impact||(impact===best.impact&&(spend<best.budget||(spend===best.budget&&hours<best.hours))))
        best={items,budget:spend,hours,impact,synergy};
    }
    return best;
  }

  // Compare single additions with joint additions of declared positive pairs.
  // Keep a singleton-only run because selecting a pair early can crowd out a
  // stronger combination later under the same budget and hours.
  function heuristicSolve(budget:number){
    const epsilon=1e-9;
    const measure=(items:StrategicWork[])=>{
      const ids=new Set(items.map(item=>item.id));
      const synergy=pairs.reduce((sum,pair)=>sum+(ids.has(pair.first)&&ids.has(pair.second)?pair.impact:0),0);
      return {impact:items.reduce((sum,item)=>sum+(item.estimate??0),synergy),synergy};
    };
    const spend=(items:StrategicWork[])=>items.reduce((sum,item)=>sum+item.budget,0);
    const hours=(items:StrategicWork[])=>items.reduce((sum,item)=>sum+item.hours,0);
    const fits=(items:StrategicWork[])=>spend(items)<=budget&&hours(items)<=input.hours;
    const moves=candidates.map(item=>[item]);
    const pairMoves=pairs.filter(pair=>pair.impact>0).map(pair=>
      [candidates[indices.get(pair.first)!],candidates[indices.get(pair.second)!]]
        .sort((a,b)=>indices.get(a.id)!-indices.get(b.id)!));
    type Move={items:StrategicWork[];gain:number;budget:number;key:string};

    function search(additions:StrategicWork[][],revisitAdditions:boolean){
      let chosen:StrategicWork[]=[];
      const available=new Set(candidates);
      function addWhileImproving(){
        for(;;){
          let pick:Move|null=null;
          const current=measure(chosen).impact;
          for(const items of additions){
            if(!items.every(item=>available.has(item)))continue;
            const next=[...chosen,...items];
            if(!fits(next))continue;
            const gain=measure(next).impact-current;
            if(gain<=epsilon)continue;
            const move={items,gain,budget:spend(items),key:items.map(item=>item.id).sort().join("|")};
            if(!pick||gain>pick.gain+epsilon||
              Math.abs(gain-pick.gain)<=epsilon&&(move.budget<pick.budget||
                move.budget===pick.budget&&move.key<pick.key))pick=move;
          }
          if(!pick)return;
          chosen.push(...pick.items);
          for(const item of pick.items)available.delete(item);
        }
      }
      addWhileImproving();
      for(let pass=0;pass<3;pass++){
        let improved=false;
        for(const out of [...chosen]){
          // Check the remaining candidates in order. After the first swap,
          // further fitting improvements on this pass are additions.
          for(const inside of [...available]){
            if(!available.has(inside))continue;
            const replacing=chosen.includes(out);
            const retained=replacing?chosen.filter(item=>item!==out):chosen;
            const next=[...retained,inside];
            if(!fits(next)||measure(next).impact<=measure(chosen).impact+epsilon)continue;
            chosen=next;
            available.delete(inside);
            if(replacing)available.add(out);
            improved=true;
          }
        }
        if(!improved)break;
        if(revisitAdditions)addWhileImproving();
      }
      return {items:chosen,budget:spend(chosen),hours:hours(chosen),...measure(chosen)};
    }

    const single=search(moves,false);
    if(!pairMoves.length)return single;
    const joint=search([...moves,...pairMoves],true);
    if(joint.impact>single.impact+epsilon)return joint;
    if(Math.abs(joint.impact-single.impact)<=epsilon&&(joint.budget<single.budget||
      joint.budget===single.budget&&joint.hours<single.hours))return joint;
    return single;
  }

  function solve(budget:number){
    const best=exact?exactSolve(budget):heuristicSolve(budget);
    const secondary=best.items.filter(item=>item.secondary?.resultId===input.secondaryId);
    return {...best,limit:budget,secondaryImpact:secondary.reduce((sum,item)=>sum+(item.secondary?.impact??0),0),
      secondaryMissing:best.items.length-secondary.length};
  }

  const reducedBudget=Math.floor(input.budget*(100-input.cut)/100);
  return {base:solve(input.budget),reduced:solve(reducedBudget),missingEstimates:group.length-candidates.length,
    method:exact?"exact" as const:"heuristic" as const,candidateLimit:portfolioCandidateLimit};
}

export function portfolioHeatmap(portfolio:StrategicPortfolio,groupBy:"department"|"market"){
  const entries=new Map<string,{resultId:string;group:string;budget:number;hours:number;count:number}>();
  for(const item of portfolio.work){
    const group=item[groupBy];
    const key=JSON.stringify([item.resultId,group]);
    const row=entries.get(key)??{resultId:item.resultId,group,budget:0,hours:0,count:0};
    row.budget+=item.budget;
    row.hours+=item.hours;
    row.count++;
    entries.set(key,row);
  }
  return [...entries.values()];
}
