import {many, one} from "../db.mjs";
import {today} from "../lib/time.mjs";

const round = (value, digits = 2) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

/**
 * Risk ranking from observed failures, downtime, equipment age and preventive
 * maintenance coverage. It deliberately reports insufficient data instead of
 * inventing a failure probability.
 */
export function maintenanceForecast(db, {windowDays = 90} = {}) {
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const equipment = many(db, `SELECT e.*, m.code AS machine_code, m.name AS machine_name, m.kind AS machine_kind,
      l.code AS line_code, l.name AS line_name FROM equipment e
    JOIN machines m ON m.id=e.machine_id JOIN lines l ON l.id=m.line_id ORDER BY l.code, m.code`);
  const rows = equipment.map(item => {
    const failures = many(db, `SELECT * FROM maintenance_orders WHERE equipment_id=? AND kind='corrective'
      AND opened_at>=? ORDER BY opened_at`, item.id, since);
    const openCorrective = one(db, `SELECT * FROM maintenance_orders WHERE equipment_id=? AND kind='corrective'
      AND status='open' LIMIT 1`, item.id);
    const lastCorrective = one(db, `SELECT MAX(opened_at) AS at FROM maintenance_orders
      WHERE equipment_id=? AND kind='corrective'`, item.id)?.at ?? null;
    const lastPreventive = one(db, `SELECT MAX(closed_at) AS at FROM maintenance_orders
      WHERE equipment_id=? AND kind='preventive' AND status='closed'`, item.id)?.at ?? null;
    const downtime = one(db, `SELECT COUNT(*) AS events, COALESCE(SUM(minutes),0) AS minutes
      FROM batch_downtime WHERE machine_id=? AND started_at>=?`, item.machine_id, since);
    const downtimeMinutes = Number(downtime.minutes);
    const failureCount = failures.length;
    const mtbfDays = failureCount >= 2
      ? Math.max(0, (Date.parse(failures.at(-1).opened_at) - Date.parse(failures[0].opened_at)) / 86_400_000 / (failureCount - 1))
      : null;
    const ageDays = item.installed_at ? Math.max(0, (Date.now() - Date.parse(item.installed_at)) / 86_400_000) : null;
    const daysSincePreventive = lastPreventive ? (Date.now() - Date.parse(lastPreventive)) / 86_400_000 : null;
    let score = 0;
    score += failureCount * 12;
    score += downtimeMinutes / 60 * 1.5;
    if (openCorrective) score += 25;
    if (ageDays !== null) score += ageDays > 730 ? 10 : ageDays > 365 ? 5 : 0;
    if (daysSincePreventive === null) score += 10;
    else if (daysSincePreventive > 180) score += 20;
    else if (daysSincePreventive > 90) score += 10;
    if (mtbfDays !== null && mtbfDays < 30) score += 15;
    score = Math.min(100, Math.round(score));
    const riskLevel = score >= 70 ? "critical" : score >= 45 ? "high" : score >= 20 ? "medium" : "low";
    const signals = failureCount + Number(downtime.events) + (lastPreventive ? 1 : 0) + (ageDays !== null ? 1 : 0);
    const confidence = signals >= 5 ? "high" : signals >= 2 ? "medium" : "low";
    const window = riskLevel === "critical" ? 7 : riskLevel === "high" ? 14 : riskLevel === "medium" ? 30 : 60;
    return {equipmentId: item.id, equipment: item.code, name: item.name, machine: item.machine_name,
      machineCode: item.machine_code, line: item.line_code, criticality: item.criticality,
      riskScore: score, riskLevel, confidence,
      evidence: {failures90: failureCount, downtimeEvents90: Number(downtime.events),
        downtimeHours90: round(downtimeMinutes / 60), mtbfDays: mtbfDays === null ? null : round(mtbfDays),
        ageDays: ageDays === null ? null : Math.round(ageDays),
        lastCorrectiveAt: lastCorrective, lastPreventiveAt: lastPreventive,
        daysSincePreventive: daysSincePreventive === null ? null : Math.round(daysSincePreventive),
        openCorrective: openCorrective ? {code: openCorrective.code, reason: openCorrective.reason} : null},
      recommendedWindowDays: window,
      recommendation: riskLevel === "critical" ? "افحص المعدة وأوقفها في أول نافذة صيانة؛ خطر توقف مرتفع."
        : riskLevel === "high" ? "جدول صيانة وقائية خلال أسبوعين وراجع قطع الغيار."
          : riskLevel === "medium" ? "أضف فحصًا وقائيًا في خطة الشهر القادم."
            : "استمر في الفحص الدوري المعتاد.",
      dataQuality: signals < 2 ? "بيانات غير كافية: لا يوجد سجل أعطال أو توقف كافٍ." : "بيانات كافية للتسلسل النسبي.",
    };
  }).sort((a, b) => b.riskScore - a.riskScore);
  const counts = rows.reduce((acc, row) => ({...acc, [row.riskLevel]: (acc[row.riskLevel] ?? 0) + 1}), {});
  return {asOf: today(), windowDays, equipment: rows, counts,
    summary: {total: rows.length, critical: counts.critical ?? 0, high: counts.high ?? 0,
      medium: counts.medium ?? 0, low: counts.low ?? 0,
      insufficientData: rows.filter(row => row.confidence === "low").length},
    note: "ترتيب مخاطر نسبي من سجل الأعطال والتوقفات والعمر والتغطية الوقائية؛ ليس تنبؤًا احتماليًا معايرًا."};
}
