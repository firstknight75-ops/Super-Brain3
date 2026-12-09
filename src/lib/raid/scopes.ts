export const scopes = ["budget_approval","risk_closure","issue_resolution","action_completion","strategic_impact_acceptance"] as const;
export const scopeLabels:Record<typeof scopes[number],string> = {
  budget_approval:"اعتماد الميزانية",risk_closure:"إغلاق خطر",issue_resolution:"حل مشكلة",
  action_completion:"قبول تنفيذ إجراء",strategic_impact_acceptance:"قبول الأثر الاستراتيجي",
};
export const raidKinds = ["risk","issue","action","decision"] as const;
export const raidLabels = {risk:"خطر",issue:"مشكلة",action:"إجراء",decision:"قرار"};
