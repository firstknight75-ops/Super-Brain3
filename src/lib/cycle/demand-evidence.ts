export function demandEvidence(input:Record<string,unknown>) {
  const record=input.evidence;
  if(!record||typeof record!=="object"||Array.isArray(record))return;
  const {unit,series,reference}=record as Record<string,unknown>;
  const {start,history}=input;
  if(unit!=="item-unit"||series!=="daily-demand"||typeof reference!=="string"||
    !reference.trim()||reference.length>250||typeof start!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(start)||
    !Array.isArray(history)||history.length<1||history.length>730)return;
  const startTime=Date.parse(start);
  if(!Number.isFinite(startTime)||new Date(startTime).toISOString().slice(0,10)!==start)return;
  const end=new Date(startTime+(history.length-1)*86400000).toISOString().slice(0,10);
  return {
    quantityUnit:"item-unit",quantitySeries:"daily-demand",references:[reference.trim()],
    period:{start,end,timezone:"Asia/Baghdad"},
  } as const;
}
