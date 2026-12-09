import {randomUUID} from "node:crypto";
import {openDb, insert, many, one, count, setMeta, getMeta, tx, json} from "./db.mjs";
import {config} from "./config.mjs";
import {nowIso, today, addDays, isoAt, dayOf} from "./lib/time.mjs";
import {createUser, audit} from "./lib/auth.mjs";
import {computeBatchCost, standardComponents} from "./lib/costing.mjs";
import {enqueueDeviationSample} from "./lib/seed-helpers.mjs";

const DEMO_PASSWORD = "BakeryPulse!1";
const R = value => Math.round(value);
const round = (value, digits = 3) => Math.round((Number(value) + Number.EPSILON) * 10 ** digits) / 10 ** digits;

const MATERIALS = [
  ["FLOUR", "طحين فاخر", "material", "kg", 1200, 180],
  ["SUGAR", "سكر ناعم", "material", "kg", 1000, 90],
  ["COCOA", "كاكاو بودرة", "material", "kg", 12000, 45],
  ["BUTTER", "زبدة طبيعية", "material", "kg", 9000, 70],
  ["VANILLA", "كريمة فانيلا", "material", "kg", 15000, 60],
  ["YEAST", "خميرة فورية", "material", "kg", 6000, 20],
  ["OIL", "زيت نخيل", "material", "kg", 2500, 120],
  ["WRAP", "غلاف تغليف", "packaging", "kg", 6000, 40],
  ["CARTON", "كرتون تعبئة", "packaging", "piece", 350, 12000],
];

const PRODUCTS = [
  ["BISC-CHOC", "بسكويت شوكولاتة ٤٠غ", "biscuit", 24],
  ["WAF-VAN", "ويفر فانيلا ٣٠غ", "wafer", 24],
  ["CRO-BUT", "كرواسون زبدة ٦٥غ", "croissant", 12],
];

const LINES = [
  {
    code: "BISC-L1", name: "خط البسكويت", family: "biscuit", ideal: 9000, labor: 15000, overhead: 25000,
    energyStd: 180, tariff: 120,
    stages: [["MIX", "العجين", "mixing"], ["FORM", "التشكيل", "forming"], ["BAKE", "الخبز", "baking"],
      ["COOL", "التبريد", "cooling"], ["PACK", "التغليف", "packing"]],
    machines: [["MIXER-1", "خلاطة العجين", "mixer", "critical"], ["OVEN-1", "فرن النفق", "oven", "critical"],
      ["WRAP-1", "ماكينة التغليف", "wrapper", "normal"]],
  },
  {
    code: "WAF-L2", name: "خط الويفر", family: "wafer", ideal: 7200, labor: 16000, overhead: 28000,
    energyStd: 210, tariff: 120,
    stages: [["CREAM", "خلط الحشوة", "mixing"], ["SHEET", "خبز الرقائق", "baking"],
      ["SPREAD", "دهن الحشوة", "filling"], ["CUT", "التقطيع", "forming"], ["PACK", "التغليف", "packing"]],
    machines: [["CREAM-2", "خلاطة الحشوة", "mixer", "critical"], ["SHEET-2", "فرن الرقائق", "oven", "critical"],
      ["PACK-2", "ماكينة التغليف", "wrapper", "normal"]],
  },
  {
    code: "CRO-L3", name: "خط الكرواسون", family: "croissant", ideal: 4800, labor: 17000, overhead: 32000,
    energyStd: 260, tariff: 120,
    stages: [["MIX", "العجين", "mixing"], ["PROOF", "التخمير", "proofing"], ["LAM", "الرق والطبقات", "forming"],
      ["SHAPE", "التشكيل", "forming"], ["BAKE", "الخبز", "baking"], ["PACK", "التغليف", "packing"]],
    machines: [["MIXER-3", "خلاطة العجين", "mixer", "critical"], ["PROOF-3", "غرفة التخمير", "proofer", "critical"],
      ["OVEN-3", "فرن الكرواسون", "oven", "critical"], ["PACK-3", "ماكينة التغليف", "wrapper", "normal"]],
  },
];

const RECIPES = [
  {code: "R-BISC-01", product: "BISC-CHOC", versions: [
    {version: 1, day: addDays(today(), -420), yieldQty: 1000, unitsPerCarton: 24, waste: 2.2,
      lines: [["FLOUR", 25], ["SUGAR", 9], ["COCOA", 3.2], ["BUTTER", 7], ["OIL", 1.2], ["WRAP", 0.62], ["CARTON", 41.6667]]},
    {version: 2, day: addDays(today(), -37), yieldQty: 1000, unitsPerCarton: 24, waste: 2,
      lines: [["FLOUR", 24], ["SUGAR", 8], ["COCOA", 3], ["BUTTER", 6], ["OIL", 1], ["WRAP", 0.6], ["CARTON", 41.6667]]},
  ]},
  {code: "R-WAF-01", product: "WAF-VAN", versions: [
    {version: 1, day: addDays(today(), -300), yieldQty: 1000, unitsPerCarton: 24, waste: 2.5,
      lines: [["FLOUR", 18], ["SUGAR", 10], ["VANILLA", 22], ["OIL", 4], ["WRAP", 0.6], ["CARTON", 41.6667]]},
  ]},
  {code: "R-CRO-01", product: "CRO-BUT", versions: [
    {version: 1, day: addDays(today(), -260), yieldQty: 1000, unitsPerCarton: 12, waste: 3,
      lines: [["FLOUR", 30], ["BUTTER", 18], ["SUGAR", 5], ["YEAST", 1.5], ["WRAP", 0.6], ["CARTON", 83.3333]]},
  ]},
];

const USERS = [
  ["gm", "نور الدين الجبوري", "executive"],
  ["planner", "هدى العزاوي", "planning"],
  ["production.lead", "سعد المالكي", "production"],
  ["operator.bisc", "حيدر كريم", "operator"],
  ["quality.lead", "دعاء الحسيني", "quality"],
  ["warehouse.lead", "مصطفى الشمري", "warehouse"],
  ["maintenance.lead", "علاء التميمي", "maintenance"],
  ["finance.lead", "رند القيسي", "finance"],
  ["tech.admin", "براء السامرائي", "admin"],
];

function wipe(db) {
  const tables = many(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map(row => row.name);
  db.exec("PRAGMA foreign_keys=OFF");
  for (const table of tables) db.exec(`DELETE FROM "${table}"`);
  db.exec("PRAGMA foreign_keys=ON");
}

export function seed(db, {force = false} = {}) {
  // Ensure demo sites always have realistic day and night shifts, even in an
  // already-seeded database that predates this change.
  for (const site of many(db, "SELECT id FROM sites")) {
    if (!one(db, "SELECT 1 AS x FROM shifts WHERE site_id=? LIMIT 1", site.id)) {
      insert(db, "shifts", {id: randomUUID(), site_id: site.id, code: "DAY", name: "الوردية النهارية", start_min: 360, end_min: 1080});
      insert(db, "shifts", {id: randomUUID(), site_id: site.id, code: "NIGHT", name: "الوردية الليلية", start_min: 1080, end_min: 360});
    }
  }
  if (!force && getMeta(db, "seeded") === "1") return {seeded: false};
  if (force) wipe(db);
  const t = today();

  const siteId = randomUUID();
  insert(db, "sites", {id: siteId, code: "SP-BGD", name: "معمل دجلة للبسكويت والويفر", city: "بغداد", zone: "المنصور", timezone: "Asia/Baghdad", currency: "IQD"});

  const lineIds = {};
  const stageIds = {};
  const machineIds = {};
  for (const line of LINES) {
    const id = randomUUID();
    lineIds[line.code] = id;
    insert(db, "lines", {id, site_id: siteId, code: line.code, name: line.name, family: line.family,
      ideal_units_per_hour: line.ideal, labor_rate_per_hour: line.labor, overhead_rate_per_hour: line.overhead,
      energy_kwh_per_1000_units: line.energyStd, energy_rate_per_kwh: line.tariff, active: 1});
    line.stages.forEach(([code, name, kind], index) => {
      const stageId = randomUUID();
      stageIds[`${line.code}:${code}`] = stageId;
      insert(db, "stages", {id: stageId, line_id: id, code, name, seq: index + 1, kind});
    });
    for (const [code, name, kind, criticality] of line.machines) {
      const machineId = randomUUID();
      machineIds[`${line.code}:${code}`] = machineId;
      insert(db, "machines", {id: machineId, line_id: id, code, name, kind, ideal_units_per_hour: line.ideal, criticality});
    }
  }

  for (const [code, name, start, end] of [["A", "الوردية أ", 360, 840], ["B", "الوردية ب", 840, 1320], ["C", "الوردية ج", 1320, 360]]) {
    insert(db, "shifts", {id: randomUUID(), site_id: siteId, code, name, start_min: start, end_min: end});
  }

  const itemIds = {};
  for (const [code, name, category, uom, cost, shelf] of MATERIALS) {
    const id = randomUUID();
    itemIds[code] = id;
    insert(db, "items", {id, code, name, category, uom, standard_cost: cost, currency: "IQD",
      shelf_life_days: shelf, allergens: code === "BUTTER" ? "حليب" : code === "FLOUR" ? "جلوتين" : null, active: 1});
  }
  for (const [code, name, family, units] of PRODUCTS) {
    const id = randomUUID();
    itemIds[code] = id;
    insert(db, "items", {id, code, name, category: "product", uom: "piece", standard_cost: null,
      currency: "IQD", shelf_life_days: family === "croissant" ? 4 : 120,
      allergens: family === "biscuit" ? "جلوتين,حليب,كاكاو" : family === "wafer" ? "جلوتين,حليب" : "جلوتين,حليب", active: 1});
    insert(db, "uom_conversions", {id: randomUUID(), item_id: id, from_uom: "carton", to_uom: "piece", factor: units});
  }
  insert(db, "uom_conversions", {id: randomUUID(), item_id: null, from_uom: "g", to_uom: "kg", factor: 0.001});

  const suppliers = [["SUP-MILL", "مطاحن دجلة", 2], ["SUP-DAIRY", "ألبان الشمال", 3], ["SUP-PACK", "باك برو للتغليف", 5]];
  const supplierIds = {};
  for (const [code, name, lead] of suppliers) {
    const id = randomUUID();
    supplierIds[code] = id;
    insert(db, "suppliers", {id, code, name, lead_days: lead});
  }
  const customers = [["CUS-MKT", "أسواق المنصور", "مفرد"], ["CUS-GRP", "مجموعة الرافدين للجملة", "جملة"], ["CUS-CAFE", "مقاهي الكرادة", "HORECA"]];
  const customerIds = {};
  for (const [code, name, channel] of customers) {
    const id = randomUUID();
    customerIds[code] = id;
    insert(db, "customers", {id, code, name, channel});
  }

  const versionIds = {};
  for (const recipe of RECIPES) {
    const recipeId = randomUUID();
    insert(db, "recipes", {id: recipeId, code: recipe.code, item_id: itemIds[recipe.product], name: `وصفة ${recipe.code}`});
    for (const version of recipe.versions) {
      const versionId = randomUUID();
      versionIds[`${recipe.code}:v${version.version}`] = versionId;
      insert(db, "recipe_versions", {id: versionId, recipe_id: recipeId, version: version.version, status: "approved",
        approved_at: `${version.day}T08:00:00.000Z`, approved_by: "لجنة الجودة", yield_qty: version.yieldQty,
        yield_uom: "piece", units_per_carton: version.unitsPerCarton, notes: "وصفة معتمدة من ERP"});
      for (const [code, qty] of version.lines) {
        insert(db, "recipe_lines", {id: randomUUID(), version_id: versionId, component_item_id: itemIds[code],
          qty, uom: code === "CARTON" ? "piece" : "kg", stage_id: null, waste_pct: version.waste});
      }
    }
  }

  const specs = [
    ["BISC-CHOC", "الوزن", 37.5, 42.5, "g"], ["BISC-CHOC", "الرطوبة", 0, 3.5, "%"],
    ["WAF-VAN", "الوزن", 27.5, 32.5, "g"], ["WAF-VAN", "نسبة الحشوة", 28, 34, "%"],
    ["CRO-BUT", "الوزن", 60, 70, "g"], ["CRO-BUT", "حجم الطبقات", 12, 24, "طبقة"],
  ];
  for (const [product, parameter, min, max, unit] of specs) {
    insert(db, "quality_specs", {id: randomUUID(), item_id: itemIds[product], stage_id: null, parameter,
      min_value: min, max_value: max, unit, version: 1, approved_at: `${addDays(t, -200)}T08:00:00.000Z`,
      approved_by: "الجودة", sample_plan: "عينة كل ٣٠ دقيقة (٥ وحدات)"});
  }

  // خطط CCP اصطناعية معلنة لبيانات العرض؛ الحدود والتواتر تُعتمد من خطة HACCP للمصنع قبل التشغيل.
  const ccpPlans = [
    ["CCP-BAKE-BISC", "BISC-CHOC", "حرارة الخبز", "°C", 160, 180, 170, 60, 30],
    ["CCP-BAKE-WAF", "WAF-VAN", "حرارة صفائح الويفر", "°C", 150, 175, 165, 60, 30],
    ["CCP-METAL-CRO", "CRO-BUT", "كشف المعادن", "mm", 0, 0.8, 0, 120, 45],
  ];
  const ccpPlanIds = {};
  const ccpPlanUnits = {};
  for (const [code, product, parameter, unit, min, max, target, frequency, escalation] of ccpPlans) {
    ccpPlanIds[code] = randomUUID();
    ccpPlanUnits[code] = unit;
    insert(db, "ccp_plans", {id: ccpPlanIds[code], code, item_id: itemIds[product], stage_id: null,
      hazard: "خطر أحيائي/فيزيائي", parameter, unit, min_value: min, max_value: max, target_value: target,
      frequency_minutes: frequency, escalation_minutes: escalation, hold_scope: "batch", plan_version: 1,
      approved_by: "لجنة HACCP (بيانات عرض)", approved_at: `${addDays(t, -200)}T08:00:00.000Z`,
      effective_from: `${addDays(t, -200)}`, active: 1});
  }

  const lots = {};
  const lotPlan = [
    ["FLOUR", "LOT-FL-2611", 5000, 1180, "SUP-MILL", addDays(t, 90)],
    ["FLOUR", "LOT-FL-2612", 4200, 1260, "SUP-MILL", addDays(t, 120)],
    ["SUGAR", "LOT-SG-2601", 2600, 1000, "SUP-MILL", addDays(t, 200)],
    ["COCOA", "LOT-CC-2610", 480, 12400, "SUP-MILL", addDays(t, 160)],
    ["BUTTER", "LOT-BT-2611", 900, 9600, "SUP-DAIRY", addDays(t, 5)],
    ["BUTTER", "LOT-BT-2612", 700, 9000, "SUP-DAIRY", addDays(t, 40)],
    ["VANILLA", "LOT-VN-2610", 600, 15000, "SUP-DAIRY", addDays(t, 60)],
    ["YEAST", "LOT-YE-2612", 180, 6000, "SUP-DAIRY", addDays(t, 25)],
    ["OIL", "LOT-OL-2609", 1100, 2500, "SUP-MILL", addDays(t, 180)],
    ["WRAP", "LOT-WR-2611", 320, 6000, "SUP-PACK", addDays(t, 300)],
    ["CARTON", "LOT-CT-2611", 40000, 350, "SUP-PACK", addDays(t, 500)],
  ];
  for (const [code, lotCode, qty, cost, supplier, expiry] of lotPlan) {
    const id = randomUUID();
    lots[lotCode] = id;
    insert(db, "lots", {id, item_id: itemIds[code], lot_code: lotCode, supplier_id: supplierIds[supplier],
      received_at: `${addDays(t, -6)}T07:00:00.000Z`, expiry, qty_received: qty, qty_on_hand: qty,
      unit_cost: cost, trace_level: "lot", po_ref: `PO-${lotCode}`});
    insert(db, "stock_movements", {id: randomUUID(), lot_id: id, batch_id: null, kind: "receipt", qty,
      uom: code === "CARTON" ? "piece" : "kg", occurred_at: `${addDays(t, -6)}T07:00:00.000Z`, source: "erp", note: "استلام افتتاحي"});
  }

  for (const [code, day, qty, cost] of [["FLOUR", -200, 8000, 1150], ["SUGAR", -180, 3000, 970], ["COCOA", -150, 500, 11800], ["BUTTER", -120, 1200, 8900]]) {
    insert(db, "cost_standards", {id: randomUUID(), item_id: itemIds[code], version: 1, unit_cost: cost,
      currency: "IQD", effective_from: addDays(t, day), approved_at: `${addDays(t, day)}T08:00:00.000Z`, approved_by: "المالية"});
    insert(db, "cost_standards", {id: randomUUID(), item_id: itemIds[code], version: 2, unit_cost: MATERIALS.find(row => row[0] === code)[4],
      currency: "IQD", effective_from: addDays(t, -20), approved_at: `${addDays(t, -20)}T08:00:00.000Z`, approved_by: "المالية"});
  }
  for (const [code, cost] of Object.entries({VANILLA: 15000, YEAST: 6000, OIL: 2500, WRAP: 6000, CARTON: 350})) {
    insert(db, "cost_standards", {id: randomUUID(), item_id: itemIds[code], version: 1, unit_cost: cost,
      currency: "IQD", effective_from: addDays(t, -240), approved_at: `${addDays(t, -240)}T08:00:00.000Z`, approved_by: "المالية"});
  }

  for (const [username, name, role] of USERS) createUser(db, {username, name, password: DEMO_PASSWORD, role, siteId});
  const operator = one(db, "SELECT * FROM users WHERE username='operator.bisc'");
  insert(db, "user_line_scopes", {user_id: operator.id, line_id: lineIds["BISC-L1"]});
  db.prepare("UPDATE users SET site_id=? WHERE username NOT IN ('gm','tech.admin')").run(siteId);

  function planAndOrder({planCode, orderCode, product, line, qty, planDay, dueDay, customer}) {
    const plan = one(db, "SELECT * FROM production_plans WHERE code=?", planCode);
    const planId = plan?.id ?? randomUUID();
    if (!plan) insert(db, "production_plans", {id: planId, code: planCode, site_id: siteId, plan_date: planDay,
      status: "released", source: "erp", imported_at: `${addDays(planDay, -1)}T09:00:00.000Z`, erp_ref: `PLAN-${planCode}`});
    const orderId = randomUUID();
    const recipe = one(db, "SELECT * FROM recipes WHERE item_id=?", itemIds[product]);
    insert(db, "work_orders", {id: orderId, code: orderCode, plan_id: planId, site_id: siteId, line_id: lineIds[line],
      item_id: itemIds[product], recipe_id: recipe.id, customer_id: customerIds[customer] ?? null, qty_planned: qty,
      due_date: dueDay, erp_status: "released", erp_ref: `WO-ERP-${orderCode}`, status: "open"});
    return orderId;
  }

  const woBisc1 = planAndOrder({planCode: "PLAN-2607-B1", orderCode: "WO-BISC-101", product: "BISC-CHOC",
    line: "BISC-L1", qty: 12000, planDay: addDays(t, -1), dueDay: addDays(t, 1), customer: "CUS-GRP"});
  const woWaf1 = planAndOrder({planCode: "PLAN-2607-W1", orderCode: "WO-WAF-101", product: "WAF-VAN",
    line: "WAF-L2", qty: 8000, planDay: addDays(t, -1), dueDay: t, customer: "CUS-MKT"});
  const woCro1 = planAndOrder({planCode: "PLAN-2607-C1", orderCode: "WO-CRO-101", product: "CRO-BUT",
    line: "CRO-L3", qty: 3000, planDay: t, dueDay: t, customer: "CUS-CAFE"});
  const woBisc2 = planAndOrder({planCode: "PLAN-2608-B2", orderCode: "WO-BISC-102", product: "BISC-CHOC",
    line: "BISC-L1", qty: 9000, planDay: t, dueDay: addDays(t, 1), customer: "CUS-MKT"});
  planAndOrder({planCode: "PLAN-2608-W2", orderCode: "WO-WAF-102", product: "WAF-VAN",
    line: "WAF-L2", qty: 12000, planDay: addDays(t, 1), dueDay: addDays(t, 2), customer: "CUS-GRP"});
  planAndOrder({planCode: "PLAN-2608-C2", orderCode: "WO-CRO-102", product: "CRO-BUT",
    line: "CRO-L3", qty: 6000, planDay: addDays(t, 1), dueDay: addDays(t, 2), customer: "CUS-CAFE"});

  const shifts = Object.fromEntries(many(db, "SELECT * FROM shifts").map(row => [row.code, row]));
  const versionOf = (code, version) => one(db, "SELECT * FROM recipe_versions WHERE recipe_id=(SELECT id FROM recipes WHERE code=?) AND version=?", code, version);
  const operatorUser = operator.id;

  function batch({code, orderId, line, versionId, day, shift, planned, status, startMin, endMin}) {
    const version = one(db, "SELECT * FROM recipe_versions WHERE id=?", versionId);
    const order = one(db, "SELECT * FROM work_orders WHERE id=?", orderId);
    const id = randomUUID();
    insert(db, "batches", {
      id, code, site_id: siteId, line_id: lineIds[line], shift_id: shifts[shift].id, work_order_id: orderId,
      recipe_version_id: versionId, status, planned_qty: planned, units_per_carton: Number(version.units_per_carton),
      started_at: startMin ? isoAt(day, startMin) : null, ended_at: endMin ? isoAt(day, endMin) : null,
      reviewed_at: ["reviewed", "closed"].includes(status) ? isoAt(day, endMin + 20) : null,
      closed_at: status === "closed" ? isoAt(day, endMin + 40) : null,
      closed_by: status === "closed" ? one(db, "SELECT id FROM users WHERE username='production.lead'").id : null,
      version: 1, note: null, created_at: isoAt(day, (startMin ?? 360) - 30), created_by: operatorUser,
    });
    return {id, version, order};
  }

  function consumeAll(batchId, lineCode, unitsConsumed, day, startMin, priceOverrides = {}) {
    const version = one(db, "SELECT recipe_version_id FROM batches WHERE id=?", batchId).recipe_version_id;
    const {components} = standardComponents(db, version, day);
    const at = isoAt(day, startMin + 5);
    const issued = [];
    for (const component of components) {
      const lotCode = component.code === "FLOUR" ? "LOT-FL-2611" : component.code === "BUTTER" ? (priceOverrides.BUTTER_LOT ?? "LOT-BT-2612") : null;
      const lot = lotCode ? one(db, "SELECT * FROM lots WHERE lot_code=?", lotCode) : one(db, "SELECT * FROM lots WHERE item_id=? ORDER BY rowid LIMIT 1", component.itemId);
      const qty = round(component.qtyPerUnit * unitsConsumed, 4);
      const unitCost = priceOverrides[component.code] ?? lot.unit_cost;
      insert(db, "batch_materials", {id: randomUUID(), batch_id: batchId, item_id: component.itemId, lot_id: lot?.id ?? null,
        stage_id: null, kind: "issue", qty, uom: component.uom, unit_cost: unitCost,
        occurred_at: at, received_at: at, scanned_code: lot?.lot_code ?? null, trace_level: "lot", recorded_by: operatorUser});
      insert(db, "batch_materials", {id: randomUUID(), batch_id: batchId, item_id: component.itemId, lot_id: lot?.id ?? null,
        stage_id: null, kind: "consume", qty, uom: component.uom, unit_cost: unitCost,
        occurred_at: at, received_at: at, scanned_code: lot?.lot_code ?? null, trace_level: "lot", recorded_by: operatorUser});
      if (lot) db.prepare("UPDATE lots SET qty_on_hand=qty_on_hand-? WHERE id=?").run(qty, lot.id);
      issued.push({...component, qty});
    }
    return issued;
  }

  function production(batchId, units, waste, rework, day, startMin, options = {}) {
    const {units_per_carton: unitsPerCarton} = one(db, "SELECT units_per_carton FROM batches WHERE id=?", batchId);
    const at = isoAt(day, startMin + 120);
    if (units > 0) {
      insert(db, "batch_outputs", {id: randomUUID(), batch_id: batchId, stage_id: null, kind: "good", qty: units,
        uom: "piece", cartons: units / unitsPerCarton, reason_code: null, trace_level: "batch",
        occurred_at: at, recorded_by: operatorUser});
    }
    if (waste > 0) {
      insert(db, "batch_outputs", {id: randomUUID(), batch_id: batchId, stage_id: null, kind: "waste", qty: waste,
        uom: "piece", cartons: 0, reason_code: options.wasteReason ?? "CRUST-TRIM", trace_level: "batch",
        occurred_at: at, recorded_by: operatorUser});
    }
    if (rework > 0) {
      insert(db, "batch_outputs", {id: randomUUID(), batch_id: batchId, stage_id: null, kind: "rework", qty: rework,
        uom: "piece", cartons: 0, reason_code: "UNDERWEIGHT", trace_level: "batch",
        occurred_at: at, recorded_by: operatorUser});
    }
  }

  function downtime(batchId, machineCode, reason, minutes, day, startMin) {
    const start = isoAt(day, startMin);
    insert(db, "batch_downtime", {id: randomUUID(), batch_id: batchId, machine_id: machineIds[machineCode],
      stage_id: null, reason_code: reason, started_at: start, ended_at: isoAt(day, startMin + minutes),
      minutes, recorded_by: operatorUser});
  }

  function check(batchId, product, parameter, value, result, day, minutes, reference) {
    const spec = one(db, "SELECT * FROM quality_specs WHERE item_id=? AND parameter=?", itemIds[product], parameter);
    insert(db, "quality_checks", {id: randomUUID(), batch_id: batchId, stage_id: null, spec_id: spec?.id ?? null,
      parameter, value, unit: spec?.unit ?? "g", result, checked_at: isoAt(day, minutes),
      checked_by: one(db, "SELECT id FROM users WHERE username='quality.lead'").id,
      evidence_ref: reference, note: result === "fail" ? "خارج الحد المعتمد؛ حجز ومعالجة" : null});
  }

  const yesterday = addDays(t, -1);
  const b1 = batch({code: `B-BISC-${yesterday.replace(/-/g, "")}-001`, orderId: woBisc1, line: "BISC-L1",
    versionId: versionOf("R-BISC-01", 1).id, day: yesterday, shift: "A", planned: 12000, status: "closed", startMin: 360, endMin: 445});
  consumeAll(b1.id, "BISC-L1", 11760, yesterday, 360);

  production(b1.id, 11520, 240, 0, yesterday, 360);
  insert(db, "quality_checks", {id: randomUUID(), batch_id: b1.id, stage_id: null,
    spec_id: one(db, "SELECT id FROM quality_specs WHERE item_id=? AND parameter='الوزن'", itemIds["BISC-CHOC"]).id,
    parameter: "الوزن", value: 40.2, unit: "g", result: "pass", checked_at: isoAt(yesterday, 540),
    checked_by: one(db, "SELECT id FROM users WHERE username='quality.lead'").id, evidence_ref: "QC-BISC-01", note: null});
  insert(db, "energy_readings", {id: randomUUID(), line_id: lineIds["BISC-L1"], batch_id: b1.id, kwh: 2100,
    source: "meter", allocation_basis: null, period_start: yesterday, period_end: yesterday,
    recorded_at: isoAt(yesterday, 446), recorded_by: operatorUser});

  const b2 = batch({code: `B-WAF-${today().replace(/-/g, "")}-001`, orderId: woWaf1, line: "WAF-L2",
    versionId: versionOf("R-WAF-01", 1).id, day: today(), shift: "A", planned: 8000, status: "reviewed", startMin: 360, endMin: 470});
  consumeAll(b2.id, "WAF-L2", 5940, t, 360);
  production(b2.id, 5760, 180, 0, t, 360);
  check(b2.id, "WAF-VAN", "الوزن", 26.8, "fail", t, 480, "QC-WAF-01");
  insert(db, "batch_holds", {id: randomUUID(), batch_id: b2.id, qty: 5760, reason_code: "WEIGHT-LOW",
    note: "وزن أقل من الحد الأدنى ونسبة حشوة غير مستقرة؛ حجز كامل الدفعة لحين المعايرة.",
    status: "held", held_at: isoAt(t, 485), held_by: one(db, "SELECT id FROM users WHERE username='quality.lead'").id,
    erp_sync_state: "pending"});
  insert(db, "energy_readings", {id: randomUUID(), line_id: lineIds["WAF-L2"], batch_id: b2.id, kwh: 1400,
    source: "meter", allocation_basis: null, period_start: t, period_end: t,
    recorded_at: isoAt(t, 471), recorded_by: operatorUser});

  const b3 = batch({code: `B-CRO-${today().replace(/-/g, "")}-001`, orderId: woCro1, line: "CRO-L3",
    versionId: versionOf("R-CRO-01", 1).id, day: t, shift: "A", planned: 3000, status: "closed", startMin: 420, endMin: 540});
  consumeAll(b3.id, "CRO-L3", 3600, t, 420, {BUTTER: 9600});
  production(b3.id, 2700, 900, 0, t, 420, {wasteReason: "OVERBAKE"});
  downtime(b3.id, "CRO-L3:OVEN-3", "OVEN-TEMP-DRIFT", 45, t, 450);
  check(b3.id, "CRO-BUT", "الوزن", 57.5, "fail", t, 470, "QC-CRO-01");
  check(b3.id, "CRO-BUT", "الوزن", 64.8, "pass", t, 520, "QC-CRO-01-RECHECK");
  insert(db, "energy_readings", {id: randomUUID(), line_id: lineIds["CRO-L3"], batch_id: b3.id, kwh: 900,
    source: "allocated", allocation_basis: "ساعات تشغيل الخط × 450 kWh/ساعة (لا يوجد عدّاد مستقل)",
    period_start: t, period_end: t, recorded_at: isoAt(t, 541), recorded_by: operatorUser});

  const b4 = batch({code: `B-BISC-${today().replace(/-/g, "")}-002`, orderId: woBisc2, line: "BISC-L1",
    versionId: versionOf("R-BISC-01", 2).id, day: t, shift: "B", planned: 9000, status: "running", startMin: 840, endMin: null});
  consumeAll(b4.id, "BISC-L1", 3020, t, 840);
  production(b4.id, 2400, 60, 480, t, 840, {wasteReason: "STARTUP-SCRAP"});
  downtime(b4.id, "BISC-L1:MIXER-1", "MIXER-SEAL", 40, t, 880);
  check(b4.id, "BISC-CHOC", "الوزن", 39.4, "pass", t, 900, "QC-BISC-02");
  insert(db, "energy_readings", {id: randomUUID(), line_id: lineIds["BISC-L1"], batch_id: b4.id, kwh: 640,
    source: "meter", allocation_basis: null, period_start: t, period_end: t,
    recorded_at: isoAt(t, 960), recorded_by: operatorUser});

  // دفعتان مجهزتان على نفس أمر التصنيع/الخط/الوردية/نسخة الوصفة،
  // لعرض بطاقة التقسيم والدمج (زرّا التقسيم والدمج وقائمة الدمج) دون إنشاء دفعات يدويًا.
  const b5 = batch({code: `B-CRO-${today().replace(/-/g, "")}-002`, orderId: woCro1, line: "CRO-L3",
    versionId: versionOf("R-CRO-01", 1).id, day: t, shift: "A", planned: 500, status: "prepared", startMin: null, endMin: null});
  const b6 = batch({code: `B-CRO-${today().replace(/-/g, "")}-003`, orderId: woCro1, line: "CRO-L3",
    versionId: versionOf("R-CRO-01", 1).id, day: t, shift: "A", planned: 700, status: "prepared", startMin: null, endMin: null});

  const qualityUser = one(db, "SELECT id FROM users WHERE username='quality.lead'").id;
  const ccpCheck = (batchId, plan, value, at, reference) => insert(db, "ccp_checks", {
    id: randomUUID(), plan_id: ccpPlanIds[plan], batch_id: batchId, value, unit: ccpPlanUnits[plan],
    measured_at: at, recorded_at: at, recorded_by: qualityUser, device_ref: "DEMO-DEVICE",
    evidence_ref: reference, verdict: "pass"});
  ccpCheck(b1.id, "CCP-BAKE-BISC", 172, isoAt(yesterday, 540), "CCP-BISC-01");
  ccpCheck(b2.id, "CCP-BAKE-WAF", 165, isoAt(t, 470), "CCP-WAF-01");
  ccpCheck(b3.id, "CCP-METAL-CRO", 0.2, isoAt(t, 520), "CCP-CRO-01");
  ccpCheck(b4.id, "CCP-BAKE-BISC", 172, nowIso(), "CCP-BISC-02");

  const biscSpec = one(db, "SELECT * FROM quality_specs WHERE item_id=? AND parameter='الوزن'", itemIds["BISC-CHOC"]);
  const spcValues = [40.1, 39.9, 40.3, 40.0, 39.7, 40.2, 39.8, 40.4, 40.1, 39.6, 40.5, 43.8];
  spcValues.forEach((value, index) => insert(db, "spc_samples", {id: randomUUID(), spec_id: biscSpec.id,
    batch_id: index < 4 ? b1.id : b4.id, item_id: itemIds["BISC-CHOC"], parameter: biscSpec.parameter,
    value, unit: biscSpec.unit, measured_at: isoAt(t, 500 + index * 20),
    measured_by: one(db, "SELECT id FROM users WHERE username='quality.lead'").id}));
  insert(db, "golden_batches", {id: randomUUID(), item_id: itemIds["BISC-CHOC"], batch_id: b1.id,
    yield_pct: 96, waste_pct: 2, reason: "أعلى عائد مطابق مع هدر أدنى في نفس نسخة الوصفة (بيانات عرض معلنة)",
    approved_by: one(db, "SELECT id FROM users WHERE username='quality.lead'").id, approved_at: nowIso(), active: 1});

  const cost1 = computeBatchCost(db, b1.id, {computedBy: "seed"});
  const cost2 = computeBatchCost(db, b2.id, {computedBy: "seed"});
  const cost3 = computeBatchCost(db, b3.id, {computedBy: "seed"});
  const cost4 = computeBatchCost(db, b4.id, {computedBy: "seed"});
  const finance = one(db, "SELECT id FROM users WHERE username='finance.lead'");
  db.prepare("UPDATE batch_costs SET verified_at=?, verified_by=? WHERE batch_id=? AND version=?").run(nowIso(), finance.id, b1.id, cost1.version);
  db.prepare("UPDATE batch_costs SET verified_at=?, verified_by=? WHERE batch_id=? AND version=?").run(nowIso(), finance.id, b3.id, cost3.version);

  insert(db, "equipment", {id: randomUUID(), machine_id: machineIds["BISC-L1:OVEN-1"], code: "EQ-OVEN-1",
    name: "فرن النفق — البسكويت", installed_at: `${addDays(t, -900)}T00:00:00.000Z`, criticality: "critical"});
  insert(db, "equipment", {id: randomUUID(), machine_id: machineIds["CRO-L3:OVEN-3"], code: "EQ-OVEN-3",
    name: "فرن الكرواسون", installed_at: `${addDays(t, -600)}T00:00:00.000Z`, criticality: "critical"});
  insert(db, "equipment", {id: randomUUID(), machine_id: machineIds["WAF-L2:CREAM-2"], code: "EQ-CREAM-2",
    name: "خلاطة الحشوة — الويفر", installed_at: `${addDays(t, -500)}T00:00:00.000Z`, criticality: "critical"});
  const oven3 = one(db, "SELECT * FROM equipment WHERE code='EQ-OVEN-3'");
  const oven1 = one(db, "SELECT * FROM equipment WHERE code='EQ-OVEN-1'");
  insert(db, "maintenance_orders", {id: randomUUID(), code: "PM-0001", equipment_id: oven1.id, batch_id: null,
    kind: "preventive", status: "closed", reason: "صيانة وقائية ربع سنوية", opened_at: `${addDays(t, -20)}T06:00:00.000Z`,
    closed_at: `${addDays(t, -20)}T09:00:00.000Z`, cost: 450000, note: "تنظيف وتغيير حشوات", created_by: operatorUser});
  insert(db, "maintenance_orders", {id: randomUUID(), code: "CM-0002", equipment_id: oven3.id, batch_id: b3.id,
    kind: "corrective", status: "open", reason: "انحراف حرارة الفرن أدى إلى تجاوز الهدر", opened_at: isoAt(t, 450),
    closed_at: null, cost: 0, note: "بانتظار معايرة المزدوجات الحرارية", created_by: operatorUser});

  const deliveries = [
    ["SUP-MILL", "FLOUR", "PO-1001", -8, -8, 5000, 5000, 4900, 100],
    ["SUP-MILL", "FLOUR", "PO-1004", -4, -2, 4200, 4200, 4200, 0],
    ["SUP-MILL", "SUGAR", "PO-1011", -6, -6, 2600, 2600, 2600, 0],
    ["SUP-DAIRY", "BUTTER", "PO-2001", -9, -6, 900, 900, 860, 40],
    ["SUP-DAIRY", "BUTTER", "PO-2007", -5, -3, 700, 700, 700, 0],
    ["SUP-DAIRY", "VANILLA", "PO-2012", -7, -7, 600, 580, 580, 0],
    ["SUP-PACK", "WRAP", "PO-3001", -12, -4, 320, 320, 300, 20],
    ["SUP-PACK", "CARTON", "PO-3002", -10, -10, 40000, 40000, 39800, 200],
    ["SUP-MILL", "SUGAR", "PO-4001", -2, -2, 1000, 1000, 1000, 0],
  ];
  for (const [supplier, item, document, due, received, ordered, delivered, accepted, rejected] of deliveries) {
    insert(db, "supplier_deliveries", {id: randomUUID(), supplier_id: supplierIds[supplier], item_id: itemIds[item],
      document, due_date: addDays(t, due), received_at: `${addDays(t, received)}T09:00:00.000Z`,
      ordered, delivered, accepted, rejected});
  }

  // Approved purchase orders and supplier invoices for the buy-side three-way match.
  // The receipt leg is the supplier_deliveries row above, keyed by the same PO code.
  const purchasePlan = [
    ["PO-1001", "SUP-MILL", "FLOUR", 5000, 850, -8, "SUP-INV-7001", 4900, 4165000],
    ["PO-1004", "SUP-MILL", "FLOUR", 4200, 900, -4, "SUP-INV-7004", 4200, 3780000],
    ["PO-1011", "SUP-MILL", "SUGAR", 2600, 1450, -6, "SUP-INV-7011", 2600, 3770000],
    ["PO-2001", "SUP-DAIRY", "BUTTER", 900, 6200, -9, "SUP-INV-7201", 860, 5332000],
    ["PO-2007", "SUP-DAIRY", "BUTTER", 700, 6300, -5, "SUP-INV-7207", 700, 4620000],
    ["PO-2012", "SUP-DAIRY", "VANILLA", 600, 15500, -7, "SUP-INV-7212", 580, 8990000],
    ["PO-3001", "SUP-PACK", "WRAP", 320, 4500, -12, "SUP-INV-7301", 300, 1350000],
    ["PO-3002", "SUP-PACK", "CARTON", 40000, 310, -10, null, 0, 0],
    ["PO-4001", "SUP-MILL", "SUGAR", 1000, 1.25, -2, "SUP-INV-7401", 1000, 1250, "USD"],
  ];
  for (const [code, supplier, item, ordered, unitPrice, due, invoice, invoiceQty, invoiceAmount, currency = "IQD"] of purchasePlan) {
    insert(db, "purchase_orders", {id: randomUUID(), code, supplier_id: supplierIds[supplier],
      item_id: itemIds[item], ordered_qty: ordered, unit_price: unitPrice, currency,
      due_date: addDays(t, due), po_date: addDays(t, due - 7), note: null, created_at: isoAt(addDays(t, due - 7), 480)});
    if (invoice) insert(db, "supplier_invoices", {id: randomUUID(), document: invoice, po_code: code,
      supplier_id: supplierIds[supplier], item_id: itemIds[item], date: addDays(t, due + 1),
      quantity: invoiceQty, amount: invoiceAmount, currency, is_credit_note: 0});
  }

  const invoicePlan = [
    ["INV-5001", "BISC-CHOC", "CUS-GRP", -1, 4800, 1300000, 0],
    ["INV-5002", "WAF-VAN", "CUS-MKT", -1, 2880, 1680000, 0],
    ["INV-5003", "CRO-BUT", "CUS-CAFE", -2, 1440, 600000, 0],
    ["INV-5004", "BISC-CHOC", "CUS-MKT", -3, 2400, 650000, 0],
    ["INV-5005", "WAF-VAN", "CUS-GRP", -3, 4800, 2800000, 0],
    ["INV-5006", "CRO-BUT", "CUS-MKT", -4, 1200, 500000, 0],
    ["RET-9001", "CRO-BUT", "CUS-CAFE", -1, 48, 20000, 1],
  ];
  for (const [document, product, customer, dayOffset, quantity, revenue, isReturn] of invoicePlan) {
    insert(db, "sales_invoices", {id: randomUUID(), document, item_id: itemIds[product], customer_id: customerIds[customer],
      date: addDays(t, dayOffset), quantity, revenue, channel: one(db, "SELECT channel FROM customers WHERE id=?", customerIds[customer]).channel,
      is_return: isReturn});
  }

  // Declared demo orders for the three-way (order -> shipment -> invoice) view.
  const orderPlan = [
    ["SO-2026-001", "CUS-GRP", "BISC-CHOC", 4800, 270.8333, -1, "PO-GRP-501", "SHP-5001", 4800, "INV-5001"],
    ["SO-2026-002", "CUS-MKT", "WAF-VAN", 2880, 583.3333, -1, "PO-MKT-502", "SHP-5002", 2880, "INV-5002"],
    ["SO-2026-003", "CUS-CAFE", "CRO-BUT", 1440, 416.6667, -2, "PO-CAFE-503", "SHP-5003", 1000, "INV-5003"],
  ];
  for (const [code, customer, product, qty, price, dayOffset, poRef, shipmentDocument, shipped, invoice] of orderPlan) {
    const orderId = randomUUID();
    insert(db, "sales_orders", {id: orderId, code, customer_id: customerIds[customer], item_id: itemIds[product],
      qty_ordered: qty, unit_price: price, due_date: addDays(t, dayOffset), status: shipped >= qty ? "shipped" : "partial",
      po_ref: poRef, created_at: isoAt(addDays(t, dayOffset - 2), 480), created_by: operatorUser});
    insert(db, "sales_order_shipments", {id: randomUUID(), order_id: orderId, document: shipmentDocument,
      qty: shipped, shipped_at: isoAt(addDays(t, dayOffset), 600), invoice_document: invoice, recorded_by: operatorUser});
  }
  insert(db, "byproduct_policies", {id: randomUUID(), item_id: itemIds["CRO-BUT"], credit_per_unit: 10,
    unit: "وحدة", note: "سياسة تجريبية معلنة لائتمان الكرواسون المكسور القابل لإعادة الاستخدام",
    approved_by: operatorUser, approved_at: nowIso(), effective_from: addDays(t, -30)});

  for (const item of MATERIALS) {
    const qty = Number(one(db, "SELECT COALESCE(SUM(qty_on_hand),0) AS qty FROM lots WHERE item_id=?", itemIds[item[0]])?.qty ?? 0);
    const delta = item[0] === "WRAP" ? -120 : item[0] === "BUTTER" ? 8 : 0;
    insert(db, "erp_balances", {id: randomUUID(), item_id: itemIds[item[0]], lot_code: null,
      qty: qty + delta, as_of: t, source: "erp-snapshot"});
  }

  const objectiveId = randomUUID();
  insert(db, "objectives", {id: objectiveId, code: "OBJ-COST-QUALITY", title: "خفض تكلفة الكرتونة ورفع الجودة",
    description: "خفض تكلفة الكرتونة المطابقة مع تقليل الهدر وحالات الحجز دون التضحية بالإنتاج",
    period_start: `${t.slice(0, 4)}-01-01`, period_end: `${t.slice(0, 4)}-12-31`, owner: "نور الدين الجبوري", status: "active"});
  const krCost = randomUUID();
  insert(db, "key_results", {id: krCost, objective_id: objectiveId, code: "KR-1", name: "خفض تكلفة الكرتونة المطابقة",
    baseline: 4253, target: 3950, unit: "IQD", direction: "down", source_metric: "cost_per_carton", updated_at: nowIso()});
  const krWaste = randomUUID();
  insert(db, "key_results", {id: krWaste, objective_id: objectiveId, code: "KR-2", name: "خفض نسبة الهدر",
    baseline: 0.03, target: 0.015, unit: "ratio", direction: "down", source_metric: "waste_pct", updated_at: nowIso()});
  const initiative1 = randomUUID();
  insert(db, "initiatives", {id: initiative1, code: "INI-OVEN", title: "معايرة أفران الكرواسون وضبط الطبقات",
    key_result_id: krCost, budget: 4000000, status: "active", owner: "علاء التميمي", started_at: addDays(t, -2), ended_at: null});
  const initiative2 = randomUUID();
  insert(db, "initiatives", {id: initiative2, code: "INI-YEAST", title: "تحسين استهلاك الزبدة والخميرة",
    key_result_id: krCost, budget: 1500000, status: "active", owner: "سعد المالكي", started_at: addDays(t, -1), ended_at: null});
  const initiative3 = randomUUID();
  insert(db, "initiatives", {id: initiative3, code: "INI-WASTE", title: "خفض هدر التشغيل في الويفر",
    key_result_id: krWaste, budget: 1200000, status: "active", owner: "هدى العزاوي", started_at: addDays(t, -1), ended_at: null});
  for (const [kr, initiative, share] of [[krCost, initiative1, 70], [krCost, initiative2, 30], [krWaste, initiative3, 100]]) {
    insert(db, "attribution_shares", {id: randomUUID(), key_result_id: kr, initiative_id: initiative, share_pct: share});
  }

  const deviationId = randomUUID();
  const b3code = one(db, "SELECT code FROM batches WHERE id=?", b3.id).code;
  insert(db, "deviations", {
    id: deviationId, code: "DEV-0001", batch_id: b3.id, metric: "cost_per_carton",
    baseline: round(cost3.standardTotal / cost3.cartons, 2), actual: round(cost3.costPerCarton, 2),
    unit: "IQD/carton", impact_amount: Math.max(0, cost3.varianceTotal),
    threshold_pct: 5, status: "open", source: `batch_costs v${cost3.version}`,
    period_start: t, period_end: t, created_at: nowIso(), sb_subject: `BP-${b3code}`,
    note: "انحراف تكلفة الدفعة: هدر زائد، فرق سعر زبدة، وتوقف فرن.",
  });
  const deviation = one(db, "SELECT * FROM deviations WHERE id=?", deviationId);
  enqueueDeviationSample(db, deviation, {
    plan: "اعتماد معايرة فرن الكرواسون ومراقبة الهدر لمدة أسبوع",
    alternative: "تعديل خطة الإنتاج دون تغيير المعدة",
  });
  insert(db, "decision_links", {
    id: randomUUID(), sb_case_id: null, deviation_id: deviationId, batch_id: b3.id,
    initiative_id: initiative1, key_result_id: krCost, created_at: nowIso(), updated_at: nowIso(),
  });

  insert(db, "erp_submissions", {
    id: randomUUID(), kind: "actual_production", ref_key: `actual:${b3code}:costv${cost3.version}:qty2700`,
    batch_id: b3.id, status: "rejected", attempts: 1,
    payload: json({batchCode: b3code, workOrder: "WO-CRO-101",
      itemCode: "CRO-BUT", actualQty: 2700, goodQty: 2700, reservedQty: 0, wasteQty: 900,
      cartons: cost3.cartons, costPerCarton: cost3.costPerCarton, costVersion: cost3.version,
      costStatus: "estimated", unit: "piece", flags: {qualityHold: false, costVerified: true}}),
    last_error: "ERP-LOCK-01: قفل مؤقت على قيد الإنتاج بعد إقفال الوردية؛ أعد المحاولة بعد التصحيح.",
    erp_doc_ref: null, approved_by: finance.id, approved_note: "إرسال الفعلي بعد إقفال الدفعة واعتماد التكلفة",
    created_at: isoAt(t, 590), updated_at: isoAt(t, 591), accepted_at: null,
  });

  // ---------------------------------------------------------------------
  // عينات معلنة لتحليل المصنع (قضايا جودة، تكاليف، وعروض أسعار معدات).
  // ليست بيانات مصنع حقيقية؛ تُعلَّم بذلك في الملاحظات وتظهر حدود التحليل.
  // ---------------------------------------------------------------------
  const qualityLead = one(db, "SELECT id FROM users WHERE username='quality.lead'");
  const issueId = randomUUID();
  const correctiveAt = isoAt(addDays(t, -1), 600);
  insert(db, "quality_issues", {
    id: issueId, code: "QI-0001", batch_id: b3.id, item_id: itemIds["CRO-BUT"], line_id: lineIds["CRO-L3"],
    recipe_version_id: versionOf("R-CRO-01", 1).id, category: "انحراف خبز",
    title: "هدر خبز زائد في الكرواسون", metric: "waste_pct", baseline_value: 25, baseline_unit: "%",
    target_value: 10, target_direction: "decrease", target_pct: 60, window_days: 30, min_samples: 2,
    measure_owner: "دعاء الحسيني", status: "corrective_approved", prior_issue_id: null, cycle: 1,
    corrective_json: json({approvedAt: correctiveAt, approvedBy: qualityLead.id,
      approvedByName: "دعاء الحسيني", baselineValue: 25, baselineUnit: "%", targetValue: 10,
      targetDirection: "decrease", targetPct: 60, windowDays: 30, minSamples: 2,
      measureOwner: "دعاء الحسيني", note: "معايرة الفرن وتثبيت درجة الخبز — بيانات عرض معلنة.",
      rule: "corrective@1.0.0"}),
    effectiveness_json: null, effectiveness_verdict: null, opened_at: isoAt(t, 540),
    opened_by: qualityLead.id, closed_at: null,
  });
  const wasteCost = randomUUID();
  const reworkCost = randomUUID();
  const returnCost = randomUUID();
  insert(db, "quality_cost_items", {id: wasteCost, issue_id: issueId, kind: "waste", amount: 900000,
    estimated: 0, batch_id: b3.id, movement_ref: `BP-${b3code}-WASTE`, document_ref: null,
    allocation_rule: "هدر مطابق على الدفعة مباشرة", correction_of: null,
    note: "عينة معلنة: ٩٠٠ وحدة هدر × تكلفة الوحدة", posted_at: isoAt(t, 545),
    posted_by: qualityLead.id, approved_at: isoAt(t, 546), approved_by: finance.id});
  insert(db, "quality_cost_items", {id: reworkCost, issue_id: issueId, kind: "rework", amount: 250000,
    estimated: 0, batch_id: b3.id, movement_ref: null, document_ref: "QC-CRO-01",
    allocation_rule: "إعادة تشغيل على الدفعة وفق أمر إعادة المعالجة", correction_of: null,
    note: "عينة معلنة: إعادة تشغيل ١٢٠ وحدة", posted_at: isoAt(t, 546),
    posted_by: qualityLead.id, approved_at: null, approved_by: null});
  insert(db, "quality_cost_items", {id: returnCost, issue_id: issueId, kind: "returns", amount: 20000,
    estimated: 0, batch_id: b3.id, movement_ref: null, document_ref: "RET-9001",
    allocation_rule: "مرتجع تجاري على العميل والدفعة", correction_of: null,
    note: "عينة معلنة: مرتجع ٤٨ وحدة", posted_at: isoAt(t, 547),
    posted_by: qualityLead.id, approved_at: isoAt(t, 548), approved_by: finance.id});
  insert(db, "quality_cost_items", {id: randomUUID(), issue_id: issueId, kind: "correction", amount: -5000,
    estimated: 0, batch_id: b3.id, movement_ref: null, document_ref: null, correction_of: returnCost,
    allocation_rule: "تصحيح على مرتجع RET-9001", note: "عينة معلنة: تعديل قيمة مرتجع",
    posted_at: isoAt(t, 549), posted_by: qualityLead.id, approved_at: isoAt(t, 550), approved_by: finance.id});
  insert(db, "quality_cost_items", {id: randomUUID(), issue_id: issueId, kind: "reinspection", amount: null,
    estimated: 0, batch_id: b3.id, movement_ref: "QC-CRO-RECHECK", document_ref: null,
    allocation_rule: "إعادة الفحص على الدفعة", correction_of: null,
    note: "عينة معلنة: بند غير مسعّر حتى تسعّره المالية", posted_at: isoAt(t, 551),
    posted_by: qualityLead.id, approved_at: null, approved_by: null});
  insert(db, "equipment_quotes", {id: randomUUID(), equipment_id: oven3.id, option: "overhaul", cost: 18000000,
    source: "عرض صيانة معلن (عينة)", valid_until: addDays(t, 45), reliable: 1,
    note: "عينة عرض سعر — ليست عرضًا ملزمًا", created_at: isoAt(t, 552), created_by: operatorUser});
  insert(db, "equipment_quotes", {id: randomUUID(), equipment_id: oven3.id, option: "replace", cost: 55000000,
    source: "عرض توريد معلن (عينة)", valid_until: addDays(t, 60), reliable: 1,
    note: "عينة عرض سعر — ليست عرضًا ملزمًا", created_at: isoAt(t, 553), created_by: operatorUser});

  setMeta(db, "seeded", "1");
  setMeta(db, "seed_day", t);
  setMeta(db, "demo_password", DEMO_PASSWORD);
  audit(db, {action: "seed.demo", entity: "site", entityId: siteId,
    detail: {batches: 6, lines: 3, products: 3, demoPassword: DEMO_PASSWORD}});
  return {
    seeded: true, site: siteId, lines: lineIds,
    batches: {healthy: b1.id, held: b2.id, waste: b3.id, running: b4.id},
    costs: {healthy: cost1, held: cost2, waste: cost3, running: cost4},
    deviation: deviationId, demoPassword: DEMO_PASSWORD,
  };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
  const db = openDb(config.dbPath);
  const force = process.argv.includes("--reset");
  const result = seed(db, {force});
  console.log(JSON.stringify({database: config.dbPath, ...result,
    counts: {
      batches: count(db, "SELECT COUNT(*) AS n FROM batches"),
      costs: count(db, "SELECT COUNT(*) AS n FROM batch_costs"),
      users: count(db, "SELECT COUNT(*) AS n FROM users"),
    }}, null, 2));
  if (process.argv.includes("--serve")) {
    const {startServer} = await import("./server.mjs");
    await startServer();
  }
}
