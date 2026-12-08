import {createHash, randomUUID} from "node:crypto";
import {insert, many, one, update, json, tx, count} from "../db.mjs";
import {parseCsv, autoMap, applyMapping, parseNumber, normalizeDigits} from "../lib/csv.mjs";
import {bad, notFound, HttpError, text} from "../lib/errors.mjs";
import {nowIso, today, isDay, dayOf} from "../lib/time.mjs";
import {audit} from "../lib/auth.mjs";
import {receiveLot} from "./warehouse.mjs";

const F = (key, label, type = "text", required = true) => ({key, label, type, required});

export const IMPORT_KINDS = {
  plan: {
    label: "خطة الإنتاج وأوامر التصنيع",
    hint: "ملف واحد يجمع الخطة والأمر والصنف والخط والكمية والموعد والوصفة.",
    fields: [
      F("planCode", "رمز الخطة"), F("planDate", "تاريخ الخطة", "date"), F("itemCode", "رمز الصنف"),
      F("lineCode", "رمز الخط"), F("qty", "الكمية المخططة", "number"), F("dueDate", "تاريخ التسليم", "date"),
      F("workOrder", "أمر التصنيع"), F("recipeCode", "رمز الوصفة"),
      F("recipeVersion", "إصدار الوصفة", "number", false), F("customerCode", "رمز العميل", "text", false),
    ],
  },
  recipe: {
    label: "الوصفة المعتمدة BOM",
    hint: "صف لكل مكوّن؛ الإصدار المعتمد لا يُعدَّل بعد الاستيراد.",
    fields: [
      F("recipeCode", "رمز الوصفة"), F("recipeVersion", "الإصدار", "number"), F("itemCode", "الصنف الناتج"),
      F("yieldQty", "الكمية الناتجة", "number"), F("unitsPerCarton", "وحدات الكرتونة", "number"),
      F("componentCode", "رمز المكوّن"), F("componentQty", "كمية المكوّن", "number"),
      F("uom", "الوحدة"), F("wastePct", "نسبة الهدر", "number", false),
      F("status", "حالة الاعتماد", "text", false),
    ],
  },
  materials: {
    label: "المواد والتغليف والتشغيلات",
    hint: "يُنشئ الأصناف والتشغيلات وأرصدتها الافتتاحية دون تكرار عند إعادة الاستيراد.",
    fields: [
      F("itemCode", "رمز المادة"), F("itemName", "اسم المادة"), F("category", "الفئة"),
      F("uom", "الوحدة"), F("standardCost", "التكلفة المعيارية", "number"),
      F("supplierCode", "المورد", "text", false), F("lotCode", "التشغيلة"),
      F("receivedAt", "تاريخ الاستلام", "date", false), F("expiry", "تاريخ الصلاحية", "date", false),
      F("qty", "الكمية", "number"), F("poRef", "مرجع أمر الشراء", "text", false),
    ],
  },
  standardCosts: {
    label: "التكاليف المعيارية",
    hint: "إصدار جديد لكل سعر معياري مع تاريخ سريانه.",
    fields: [F("itemCode", "رمز الصنف"), F("standardCost", "التكلفة", "number"), F("effectiveFrom", "سريان من", "date")],
  },
  invoices: {
    label: "فواتير المبيعات والمرتجعات",
    hint: "تُستعمل لقراءة الإيراد والهامش وتغطية التتبع.",
    fields: [
      F("document", "رقم المستند"), F("itemCode", "رمز الصنف"), F("customerCode", "رمز العميل"),
      F("date", "التاريخ", "date"), F("quantity", "الكمية", "number"), F("revenue", "الإيراد", "number"),
      F("channel", "القناة", "text", false), F("isReturn", "مرتجع 0/1", "number", false),
    ],
  },
  deliveries: {
    label: "تسليمات الموردين",
    hint: "أساس تقييم المورد بالالتزام والرفض.",
    fields: [
      F("supplierCode", "رمز المورد"), F("itemCode", "رمز المادة"), F("document", "رقم المستند"),
      F("dueDate", "تاريخ الاستحقاق", "date"), F("receivedAt", "تاريخ الاستلام", "date"),
      F("ordered", "المطلوب", "number"), F("delivered", "المستلم", "number"),
      F("accepted", "المقبول", "number"), F("rejected", "المرفوض", "number"),
    ],
  },
};

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fieldValue(row, field) {
  const raw = row[field.key];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    if (field.required) throw bad(`الحقل مطلوب: ${field.label}`);
    return field.type === "number" ? null : null;
  }
  if (field.type === "number") {
    const value = parseNumber(raw);
    if (!Number.isFinite(value)) throw bad(`قيمة رقمية غير صالحة في ${field.label}: ${raw}`);
    return value;
  }
  if (field.type === "date") {
    const value = normalizeDigits(String(raw)).trim();
    if (!isDay(value)) throw bad(`تاريخ غير صالح في ${field.label}: ${raw} (المطلوب YYYY-MM-DD)`);
    return value;
  }
  return String(raw).trim();
}

function itemByCode(db, code) {
  const item = one(db, "SELECT * FROM items WHERE code=?", code);
  if (!item) throw bad(`صنف غير موجود: ${code}`);
  return item;
}

function lineByCode(db, code) {
  const line = one(db, "SELECT * FROM lines WHERE code=?", code);
  if (!line) throw bad(`خط غير موجود: ${code}`);
  return line;
}

function customerByCode(db, code) {
  if (!code) return null;
  const customer = one(db, "SELECT * FROM customers WHERE code=?", code);
  if (!customer) throw bad(`عميل غير موجود: ${code}`);
  return customer;
}

const HANDLERS = {
  plan(db, row) {
    const item = itemByCode(db, row.itemCode);
    const line = lineByCode(db, row.lineCode);
    const recipe = one(db, "SELECT * FROM recipes WHERE code=?", row.recipeCode);
    if (!recipe) throw bad(`وصفة غير موجودة: ${row.recipeCode}`);
    if (recipe.item_id !== item.id) throw bad(`الوصفة ${row.recipeCode} لا تنتج الصنف ${row.itemCode}.`);
    let version;
    if (row.recipeVersion !== null && row.recipeVersion !== undefined) {
      version = one(db, "SELECT * FROM recipe_versions WHERE recipe_id=? AND version=?", recipe.id, row.recipeVersion);
      if (!version) throw bad(`إصدار الوصفة ${row.recipeVersion} غير موجود.`);
      if (version.status !== "approved") throw bad(`إصدار الوصفة ${row.recipeVersion} غير معتمد.`);
    } else {
      version = one(db, "SELECT * FROM recipe_versions WHERE recipe_id=? AND status='approved' ORDER BY version DESC LIMIT 1", recipe.id);
      if (!version) throw bad(`لا توجد نسخة معتمدة للوصفة ${row.recipeCode}.`);
    }
    const customer = customerByCode(db, row.customerCode);
    const existingPlan = one(db, "SELECT * FROM production_plans WHERE code=?", row.planCode);
    const plan = existingPlan ?? {id: randomUUID(), code: row.planCode};
    db.prepare(`INSERT INTO production_plans(id, code, site_id, plan_date, status, source, imported_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET plan_date=excluded.plan_date, status=excluded.status,
      imported_at=excluded.imported_at`).run(plan.id, row.planCode, line.site_id, row.planDate, "imported", "erp-file", nowIso());
    const existing = one(db, "SELECT * FROM work_orders WHERE code=?", row.workOrder);
    if (existing) {
      update(db, "work_orders", existing.id, {
        plan_id: plan.id, line_id: line.id, item_id: item.id, recipe_id: recipe.id,
        qty_planned: row.qty, due_date: row.dueDate, customer_id: customer?.id ?? null, erp_status: "released",
      });
      return {action: "updated", code: row.workOrder, qty: row.qty};
    }
    insert(db, "work_orders", {
      id: randomUUID(), code: row.workOrder, plan_id: plan.id, site_id: line.site_id, line_id: line.id,
      item_id: item.id, recipe_id: recipe.id, customer_id: customer?.id ?? null, qty_planned: row.qty,
      due_date: row.dueDate, erp_status: "released", erp_ref: `file:${row.planCode}`, status: "open",
    });
    return {action: "inserted", code: row.workOrder, qty: row.qty};
  },

  recipe(db, row) {
    const item = itemByCode(db, row.itemCode);
    const uom = text(row.uom, "وحدة المكوّن", {max: 20});
    const component = itemByCode(db, row.componentCode);
    if (row.componentQty <= 0) throw bad("كمية المكوّن يجب أن تكون أكبر من صفر.");
    if (row.yieldQty <= 0) throw bad("الكمية الناتجة يجب أن تكون أكبر من صفر.");
    if (row.unitsPerCarton <= 0) throw bad("وحدات الكرتونة يجب أن تكون أكبر من صفر.");
    const recipe = one(db, "SELECT * FROM recipes WHERE code=?", row.recipeCode)
      ?? {id: randomUUID(), code: row.recipeCode, item_id: item.id, name: `وصفة ${item.name}`};
    if (!one(db, "SELECT id FROM recipes WHERE code=?", row.recipeCode)) {
      insert(db, "recipes", {id: recipe.id, code: recipe.code, item_id: item.id, name: recipe.name});
    } else if (recipe.item_id !== item.id) {
      throw bad(`الوصفة ${row.recipeCode} مرتبطة بصنف آخر.`);
    }
    const existing = one(db, "SELECT * FROM recipe_versions WHERE recipe_id=? AND version=?", recipe.id, row.recipeVersion);
    if (existing) {
      // A recipe file has one row per component and every row names the same version.
      // Append only components that are not present yet, so a repeated import is
      // idempotent and an existing quantity is never overwritten.
      const line = one(db, "SELECT id FROM recipe_lines WHERE version_id=? AND component_item_id=?",
        existing.id, component.id);
      if (line) return {action: "skipped", code: `${row.recipeCode} v${row.recipeVersion}`, reason: "الإصدار والمكوّن موجودان ولا يُعدَّلان."};
      insert(db, "recipe_lines", {
        id: randomUUID(), version_id: existing.id, component_item_id: component.id,
        qty: row.componentQty, uom, stage_id: null, waste_pct: row.wastePct ?? 0,
      });
      return {action: "inserted", code: `${row.recipeCode} v${row.recipeVersion}`, component: component.code};
    }
    const versionId = randomUUID();
    insert(db, "recipe_versions", {
      id: versionId, recipe_id: recipe.id, version: row.recipeVersion,
      status: row.status === "draft" ? "draft" : "approved", approved_at: nowIso(),
      approved_by: "ERP-import", yield_qty: row.yieldQty, yield_uom: "piece",
      units_per_carton: row.unitsPerCarton, notes: "مستورد من ملف ERP",
    });
    insert(db, "recipe_lines", {
      id: randomUUID(), version_id: versionId, component_item_id: component.id,
      qty: row.componentQty, uom, stage_id: null, waste_pct: row.wastePct ?? 0,
    });
    return {action: "inserted", code: `${row.recipeCode} v${row.recipeVersion}`, component: component.code};
  },

  materials(db, row) {
    if (row.qty <= 0) throw bad("كمية الاستلام يجب أن تكون أكبر من صفر.");
    let item = one(db, "SELECT * FROM items WHERE code=?", row.itemCode);
    if (!item) {
      const id = randomUUID();
      insert(db, "items", {
        id, code: row.itemCode, name: row.itemName, category: row.category, uom: row.uom,
        standard_cost: row.standardCost, currency: "IQD", shelf_life_days: null, allergens: null, active: 1,
      });
      item = one(db, "SELECT * FROM items WHERE id=?", id);
    }
    if (row.supplierCode && !one(db, "SELECT id FROM suppliers WHERE code=?", row.supplierCode)) {
      insert(db, "suppliers", {id: randomUUID(), code: row.supplierCode, name: row.supplierCode, lead_days: 3});
    }
    const existing = one(db, "SELECT * FROM lots WHERE item_id=? AND lot_code=?", item.id, row.lotCode);
    if (existing) return {action: "skipped", code: row.lotCode, reason: "التشغيلة مستوردة سابقًا؛ لم تتكرر الكمية."};
    receiveLot(db, {
      itemCode: item.code, lotCode: row.lotCode, supplierCode: row.supplierCode,
      receivedAt: row.receivedAt ? `${row.receivedAt}T08:00:00.000Z` : nowIso(),
      expiry: row.expiry, qty: row.qty, unitCost: row.standardCost, poRef: row.poRef,
    });
    if (row.standardCost !== null) {
      const version = count(db, "SELECT COUNT(*) AS n FROM cost_standards WHERE item_id=?", item.id) + 1;
      insert(db, "cost_standards", {
        id: randomUUID(), item_id: item.id, version, unit_cost: row.standardCost, currency: "IQD",
        effective_from: row.receivedAt ?? today(), approved_at: nowIso(), approved_by: "ERP-import",
      });
    }
    return {action: "inserted", code: row.lotCode, qty: row.qty};
  },

  standardCosts(db, row) {
    const item = itemByCode(db, row.itemCode);
    const duplicate = one(db, "SELECT * FROM cost_standards WHERE item_id=? AND effective_from=? AND unit_cost=?",
      item.id, row.effectiveFrom, row.standardCost);
    if (duplicate) return {action: "skipped", code: item.code, reason: "السعر نفسه مسجل بنفس تاريخ السريان."};
    const version = count(db, "SELECT COUNT(*) AS n FROM cost_standards WHERE item_id=?", item.id) + 1;
    insert(db, "cost_standards", {
      id: randomUUID(), item_id: item.id, version, unit_cost: row.standardCost, currency: "IQD",
      effective_from: row.effectiveFrom, approved_at: nowIso(), approved_by: "ERP-import",
    });
    db.prepare("UPDATE items SET standard_cost=? WHERE id=?").run(row.standardCost, item.id);
    return {action: "inserted", code: item.code, cost: row.standardCost};
  },

  invoices(db, row) {
    const item = itemByCode(db, row.itemCode);
    const customer = customerByCode(db, row.customerCode);
    if (!customer) throw bad("عميل الفاتورة مطلوب.");
    if (row.date > today()) throw bad("لا يمكن استيراد فاتورة بتاريخ مستقبلي.");
    const isReturn = row.isReturn ? 1 : 0;
    const existing = one(db, `SELECT * FROM sales_invoices WHERE document=? AND item_id=? AND customer_id=? AND is_return=?`,
      row.document, item.id, customer.id, isReturn);
    if (existing) return {action: "skipped", code: row.document, revenue: row.revenue};
    insert(db, "sales_invoices", {
      id: randomUUID(), document: row.document, item_id: item.id, customer_id: customer.id,
      date: row.date, quantity: row.quantity, revenue: row.revenue, channel: row.channel ?? customer.channel,
      is_return: isReturn,
    });
    return {action: "inserted", code: row.document, revenue: row.revenue};
  },

  deliveries(db, row) {
    const supplier = one(db, "SELECT * FROM suppliers WHERE code=?", row.supplierCode);
    if (!supplier) throw bad(`مورد غير موجود: ${row.supplierCode}`);
    const item = itemByCode(db, row.itemCode);
    if (row.rejected > row.delivered) throw bad("المرفوض يتجاوز المستلم.");
    if (row.accepted + row.rejected > row.delivered) throw bad("المقبول والمرفوض يتجاوزان المستلم.");
    if (row.delivered < 0 || row.ordered <= 0) throw bad("راجع كميات أمر التوريد.");
    if (row.receivedAt > today()) throw bad("تاريخ الاستلام في المستقبل.");
    const existing = one(db, "SELECT * FROM supplier_deliveries WHERE document=? AND item_id=?", row.document, item.id);
    const values = [supplier.id, item.id, row.document, row.dueDate, row.receivedAt, row.ordered, row.delivered, row.accepted, row.rejected];
    if (existing) {
      db.prepare(`UPDATE supplier_deliveries SET supplier_id=?, item_id=?, document=?, due_date=?, received_at=?,
        ordered=?, delivered=?, accepted=?, rejected=? WHERE id=?`).run(...values, existing.id);
      return {action: "updated", code: `${row.document}/${item.code}`, ordered: row.ordered};
    }
    db.prepare(`INSERT INTO supplier_deliveries(id, supplier_id, item_id, document, due_date, received_at,
      ordered, delivered, accepted, rejected) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), ...values);
    return {action: "inserted", code: `${row.document}/${item.code}`, ordered: row.ordered};
  },
};

/** Dry-run a row: the handler's writes are rolled back so preview never persists. */
function validateRow(handler, db, row) {
  db.exec("SAVEPOINT import_row");
  try {
    const result = handler(db, row);
    db.exec("ROLLBACK TO import_row");
    db.exec("RELEASE import_row");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO import_row");
    db.exec("RELEASE import_row");
    throw error;
  }
}

export function prepare(db, {kind, csvText, fileName, mapping}) {
  const template = IMPORT_KINDS[kind];
  if (!template) throw bad("نوع ملف غير معروف.");
  if (!csvText || !String(csvText).trim()) throw bad("الملف فارغ أو غير مقروء.");
  if (String(csvText).length > 2_000_000) throw bad("حد الملف 2 ميغابايت.");
  const parsed = parseCsv(csvText);
  if (!parsed.records.length) throw bad("لا توجد صفوف في الملف.");
  if (parsed.records.length > 5000) throw bad("حد الصفوف 5000 في الملف.");
  const effective = mapping && Object.keys(mapping).length
    ? Object.fromEntries(Object.entries(mapping).filter(([, column]) => column))
    : autoMap(parsed.headers, template.fields.map(field => field.key));
  const missing = template.fields.filter(field => field.required && !effective[field.key]);
  const mapped = applyMapping(parsed.records, effective);
  const errors = [];
  const rows = [];
  const totals = {};
  const seen = new Set();
  for (const {line, row} of mapped) {
    try {
      const clean = {};
      for (const field of template.fields) clean[field.key] = fieldValue(row, field);
      const key = JSON.stringify(template.fields.map(field => clean[field.key]));
      if (seen.has(key)) throw bad("صف مكرر داخل الملف بنفس المفاتيح.");
      seen.add(key);
      const outcome = validateRow(HANDLERS[kind], db, clean);
      rows.push({line, values: clean, outcome});
      for (const field of template.fields) {
        if (field.type !== "number") continue;
        const value = clean[field.key];
        if (typeof value === "number" && ["qty", "delivered", "revenue", "componentQty"].includes(field.key)) {
          totals[field.key] = (totals[field.key] ?? 0) + value;
        }
      }
    } catch (error) {
      errors.push({line, message: error instanceof HttpError ? error.message : String(error.message ?? error)});
    }
  }
  const token = digest(`${kind}\n${JSON.stringify(effective)}\n${csvText}`);
  return {
    kind, label: template.label, fileName: fileName ?? null, headers: parsed.headers,
    mapping: effective, missing, token,
    rows: rows.slice(0, 25).map(row => ({line: row.line, outcome: row.outcome})),
    totalRows: parsed.records.length, validRows: rows.length, errors, totals,
    ready: !missing.length && !errors.length,
    reconciliation: {
      rowsRead: parsed.records.length, rowsValid: rows.length, rowsRejected: errors.length,
      inserted: rows.filter(row => row.outcome.action === "inserted").length,
      updated: rows.filter(row => row.outcome.action === "updated").length,
      skipped: rows.filter(row => row.outcome.action === "skipped").length,
      totals,
    },
  };
}

export function commit(db, {kind, csvText, fileName, mapping, token, user, requestId}) {
  const preview = prepare(db, {kind, csvText, fileName, mapping});
  if (preview.token !== token) throw new HttpError(409, "PREVIEW_STALE", "تغيّر الملف أو ربط الأعمدة. أعد المعاينة.");
  if (!preview.ready) {
    throw new HttpError(422, "IMPORT_ERRORS", "الملف يحوي أخطاء تمنع الاستيراد.", {errors: preview.errors, missing: preview.missing});
  }
  const result = tx(db, () => {
    const parsed = parseCsv(csvText);
    const mapped = applyMapping(parsed.records, preview.mapping);
    const outcomes = [];
    for (const {line, row} of mapped) {
      const clean = {};
      for (const field of IMPORT_KINDS[kind].fields) clean[field.key] = fieldValue(row, field);
      outcomes.push(HANDLERS[kind](db, clean));
    }
    insert(db, "erp_imports", {
      id: randomUUID(), kind, file_name: fileName ?? null, actor: user.id, created_at: nowIso(),
      summary: json({...preview.reconciliation, outcomes, requestId}),
    });
    audit(db, {user, action: "import.commit", entity: "erp_import", entityId: kind,
      detail: preview.reconciliation, requestId});
    return {...preview, committed: true, outcomes};
  });
  return result;
}

export function importHistory(db) {
  return many(db, "SELECT * FROM erp_imports ORDER BY created_at DESC LIMIT 30")
    .map(row => ({...row, summary: JSON.parse(row.summary)}));
}
