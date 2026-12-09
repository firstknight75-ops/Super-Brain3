// Decision amounts are integer Iraqi dinars. Analysis retains fractional results
// until the interface that explicitly rounds or validates the decision amount.
export const maxDecisionIQD=1e13;

export function validDecisionIQD(value:unknown,minimum=0,maximum=maxDecisionIQD):value is number {
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=minimum&&value<=maximum;
}
