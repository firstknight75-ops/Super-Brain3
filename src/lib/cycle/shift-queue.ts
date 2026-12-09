import {z} from "zod";

export const shiftQueueInput=z.object({
  stations:z.number().int().min(1).max(30),
  shiftMinutes:z.number().int().min(1).max(1440),
  serviceMinutes:z.number().min(0.1).max(1440),
  jobs:z.number().int().min(1).max(2000),
  arrivalMinutes:z.number().min(0).max(1440),
}).refine(input=>input.arrivalMinutes<=input.shiftMinutes,"فترة الوصول يجب أن تقع داخل الوردية.");

export function simulateShiftQueue(input:z.infer<typeof shiftQueueInput>){
  const stations=Array<number>(input.stations).fill(0);
  const waits:number[]=[];
  let completed=0, busyMinutes=0;
  for(let job=0;job<input.jobs;job++){
    const arrival=job*input.arrivalMinutes/Math.max(1,input.jobs-1);
    const station=stations.indexOf(Math.min(...stations));
    const start=Math.max(arrival,stations[station]);
    const end=start+input.serviceMinutes;
    stations[station]=end;
    if(start<input.shiftMinutes){
      waits.push(start-arrival);
      busyMinutes+=Math.min(input.shiftMinutes,end)-start;
    }
    if(end<=input.shiftMinutes)completed++;
  }
  waits.sort((a,b)=>a-b);
  return {completed,remaining:input.jobs-completed,unstarted:input.jobs-waits.length,
    averageWait:waits.length?waits.reduce((sum,wait)=>sum+wait,0)/waits.length:null,
    p90Wait:waits.length?waits[Math.ceil(waits.length*.9)-1]:null,
    utilization:busyMinutes/(input.stations*input.shiftMinutes)};
}
