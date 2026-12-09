// أرقام المحافظات المعتمدة (مليون د.ع/شهر) — مصدر مشترك للخريطة الجغرافية ولوحات العرض.
// كانت في src/lib/dcb/data.ts؛ نُقلت هنا حتى لا تعتمد طبقة الجغرافيا التشغيلية على وحدة العرض التجريبية.

/** إحصاء المحافظات — يغذي خريطة العراق والمخططات الجغرافية (مبيعات شهرية بالمليون د.ع).
 *  id يطابق معرف المحافظة في src/lib/dcb/iraq.ts — التغطية: active (مخزن ومندوبون) / partial (توزيع جزئي). */
export interface CityStat {
  id: string;
  name: string;
  sales: number;          // مليون د.ع / شهر
  customers: number;      // نقطة بيع نشطة
  growthPct: number;      // نمو مقارنة بالشهر الماضي
  collectionPct: number;  // نسبة التحصيل من المبيعات الآجلة
  coverage: "active" | "partial";
}
export const cityStats: CityStat[] = [
  { id: "Baghdad", name: "بغداد", sales: 235.0, customers: 11960, growthPct: -3.2, collectionPct: 82, coverage: "active" },
  { id: "Al-Basrah", name: "البصرة", sales: 80.4, customers: 4420, growthPct: 4.6, collectionPct: 74, coverage: "active" },
  { id: "Erbil", name: "أربيل", sales: 63.1, customers: 3480, growthPct: 6.1, collectionPct: 88, coverage: "active" },
  { id: "Al-Sulaimaniyah", name: "السليمانية", sales: 46.3, customers: 2690, growthPct: 2.3, collectionPct: 85, coverage: "active" },
  { id: "An-Najaf", name: "النجف", sales: 37.1, customers: 2160, growthPct: 7.8, collectionPct: 79, coverage: "active" },
  { id: "Ninawa", name: "نينوى (الموصل)", sales: 28.7, customers: 1680, growthPct: -1.4, collectionPct: 68, coverage: "active" },
  { id: "Karbala", name: "كربلاء", sales: 17.3, customers: 1080, growthPct: 9.2, collectionPct: 81, coverage: "active" },
  { id: "Babil", name: "بابل", sales: 10.4, customers: 770, growthPct: 3.4, collectionPct: 76, coverage: "partial" },
  { id: "Al-Anbar", name: "الأنبار", sales: 8.1, customers: 610, growthPct: 5.0, collectionPct: 71, coverage: "partial" },
  { id: "Kirkuk", name: "كركوك", sales: 6.6, customers: 510, growthPct: 1.8, collectionPct: 73, coverage: "partial" },
  { id: "Dohuk", name: "دهوك", sales: 6.1, customers: 470, growthPct: 4.1, collectionPct: 90, coverage: "partial" },
  { id: "Salah al-Din", name: "صلاح الدين", sales: 4.8, customers: 370, growthPct: -2.6, collectionPct: 66, coverage: "partial" },
  { id: "Diyala", name: "ديالى", sales: 3.3, customers: 270, growthPct: 0.8, collectionPct: 69, coverage: "partial" },
  { id: "Dhi Qar", name: "ذي قار", sales: 2.8, customers: 230, growthPct: 2.9, collectionPct: 75, coverage: "partial" },
  { id: "Wasit", name: "واسط", sales: 2.3, customers: 170, growthPct: 3.7, collectionPct: 72, coverage: "partial" },
  { id: "Al-Qadisiyah", name: "القادسية", sales: 1.8, customers: 160, growthPct: 1.2, collectionPct: 77, coverage: "partial" },
  { id: "Maysan", name: "ميسان", sales: 1.3, customers: 110, growthPct: -0.9, collectionPct: 70, coverage: "partial" },
  { id: "Al-Muthanna", name: "المثنى", sales: 1.0, customers: 100, growthPct: 2.1, collectionPct: 74, coverage: "partial" },
];
export const cityTotalSales = Math.round(cityStats.reduce((s, c) => s + c.sales, 0) * 10) / 10;
export const cityTotalCustomers = cityStats.reduce((s, c) => s + c.customers, 0);
