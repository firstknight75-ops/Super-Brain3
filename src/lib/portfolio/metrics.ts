import {db} from "../cycle/repository";
import {monthlyKpis} from "../cycle/monthly-kpis";
import {endOfMonth,metricProgress,objectiveProgress,type MetricReading,type StrategyDocument} from "../cycle/strategy";

export function measuredObjectives(document:StrategyDocument,today:string){
  const cache=new Map<string,ReturnType<typeof monthlyKpis>["rows"]>();
  return document.objectives.map(objective=>{
    const metrics=objective.metrics.map(metric=>{
      const source=metric.source;
      let reading:MetricReading;
      if(source.mode==="manual"){
        const recorded=db().prepare(`SELECT day,actual,reference FROM portfolio_reading
          WHERE entity=? AND kind='metric' AND day>=? AND day<=? ORDER BY day DESC LIMIT 1`)
          .get(metric.id,objective.start,today<objective.end?today:objective.end);
        const useRecorded=recorded&&(!source.day||String(recorded.day)>=source.day);
        const actual=useRecorded?Number(recorded.actual):source.day&&source.day<=today?source.actual:null;
        reading={actual,asOf:actual===null?null:useRecorded?String(recorded.day):source.day,unit:source.unit,
          reference:useRecorded?String(recorded.reference):source.reference,start:objective.start,end:objective.end};
      }else{
        let rows=cache.get(source.month);
        if(!rows){rows=monthlyKpis(source.month,today).rows;cache.set(source.month,rows);}
        const actuals=rows.filter(row=>(!source.branch||row.branch===source.branch)&&(!source.product||row.product===source.product))
          .map(row=>row[source.metric]).filter((amount):amount is number=>amount!==null);
        const end=endOfMonth(source.month);
        reading={actual:actuals.length?actuals.reduce((sum,amount)=>sum+amount,0):null,
          asOf:actuals.length?(today<end?today:end):null,start:source.month+"-01",end,
          unit:source.metric==="units"?"وحدة":"د.ع",
          reference:source.metric==="expense"?"المصروفات الفعلية":"فواتير المبيعات والمرتجعات"};
      }
      return {...metric,reading,progress:metricProgress(metric,reading,today)};
    });
    return {...objective,metrics,progress:objectiveProgress(objective,metrics.filter(m=>m.kind==="kr").map(m=>m.progress),today)};
  });
}
