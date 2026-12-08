import {randomUUID} from "node:crypto";
import {insert, many, one, count} from "../db.mjs";
import {nowIso, today, addDays, daysBetween} from "../lib/time.mjs";
import {bad, notFound, number, text, oneOf} from "../lib/errors.mjs";
import {audit} from "../lib/auth.mjs";
import {standardComponents} from "../lib/costing.mjs";

export function inventoryView(db, {lineId} = {}) {
  const items = many(db, `SELECT i.*, (SELECT COALESCE(SUM(qty_on_hand),0) FROM lots WHERE item_id=i.id) AS on_hand
    FROM items i WHERE i.category IN ('material','packaging') ORDER BY i.category, i.code`);
  const consumption = many(db, `SELECT bm.item_id, COALESCE(SUM(bm.qty),0) AS qty FROM batch_materials bm
    JOIN batches b ON b.id=bm.batch_id WHERE bm.kind='consume' AND b.created_at>=? GROUP BY bm.item_id`,
  `${addDays(today(), -30)}T00:00:00Z`);
  const consumedMap = new Map(consumption.map(row => [row.item_id, Number(row.qty) / 30]));
  const erp = new Map();
  for (const row of many(db, `SELECT b.item_id, b.qty FROM erp_balances b
    WHERE b.as_of = (SELECT MAX(as_of) FROM erp_balances x WHERE x.item_id=b.item_id) GROUP BY b.item_id`)) {
    erp.set(row.item_id, Number(row.qty));
  }
  return items.map(item => {
    const lots = many(db, `SELECT lot_code, qty_on_hand, expiry, unit_cost, received_at,
        CASE WHEN expiry IS NULL THEN NULL ELSE julianday(expiry)-julianday(date('now')) END AS days_to_expiry
      FROM lots WHERE item_id=? AND qty_on_hand<>0 ORDER BY expiry`, item.id);
    const daily = consumedMap.get(item.id) ?? 0;
    const onHand = Number(item.on_hand);
    const erpQty = erp.has(item.id) ? erp.get(item.id) : null;
    return {
      id: item.id, code: item.code, name: item.name, category: item.category, uom: item.uom,
      onHand, erpQty, variance: erpQty === null ? null : Number((onHand - erpQty).toFixed(3)),
      unitCost: item.standard_cost, value: Number((onHand * (item.standard_cost ?? 0)).toFixed(2)),
      coverageDays: daily > 0 ? Number((onHand / daily).toFixed(1)) : null,
      expiringQty: lots.filter(lot => lot.days_to_expiry !== null && lot.days_to_expiry <= 7)
        .reduce((sum, lot) => sum + Number(lot.qty_on_hand), 0),
      lots: lots.map(lot => ({...lot, days_to_expiry: lot.days_to_expiry === null ? null : Math.floor(Number(lot.days_to_expiry))})),
      shortShelfLife: item.shelf_life_days,
    };
  });
}

export function receiveLot(db, {itemCode, lotCode, supplierCode, receivedAt, expiry, qty, unitCost, poRef}) {
  const item = one(db, "SELECT * FROM items WHERE code=?", itemCode);
  if (!item) throw bad(`الصنف غير موجود: ${itemCode}`);
  const supplier = supplierCode ? one(db, "SELECT * FROM suppliers WHERE code=?", supplierCode) : null;
  const existing = one(db, "SELECT * FROM lots WHERE item_id=? AND lot_code=?", item.id, lotCode);
  if (existing) {
    db.prepare("UPDATE lots SET qty_on_hand=qty_on_hand+?, qty_received=qty_received+? WHERE id=?")
      .run(qty, qty, existing.id);
    insert(db, "stock_movements", {id: randomUUID(), lot_id: existing.id, batch_id: null, kind: "receipt",
      qty, uom: item.uom, occurred_at: receivedAt ?? nowIso(), source: "import", note: poRef ?? null});
    return existing.id;
  }
  const id = randomUUID();
  insert(db, "lots", {
    id, item_id: item.id, lot_code: lotCode, supplier_id: supplier?.id ?? null,
    received_at: receivedAt ?? nowIso(), expiry: expiry ?? null, qty_received: qty, qty_on_hand: qty,
    unit_cost: unitCost ?? item.standard_cost ?? 0, trace_level: supplier ? "lot" : "batch", po_ref: poRef ?? null,
  });
  insert(db, "stock_movements", {id: randomUUID(), lot_id: id, batch_id: null, kind: "receipt",
    qty, uom: item.uom, occurred_at: receivedAt ?? nowIso(), source: "import", note: poRef ?? null});
  return id;
}

export function suppliersScorecard(db) {
  const suppliers = many(db, "SELECT * FROM suppliers ORDER BY name");
  return suppliers.map(supplier => {
    const deliveries = many(db, "SELECT * FROM supplier_deliveries WHERE supplier_id=?", supplier.id);
    if (!deliveries.length) {
      return {id: supplier.id, code: supplier.code, name: supplier.name, leadDays: supplier.lead_days,
        deliveries: 0, note: "لا توجد أوامر توريد أو تسليمات مسجلة؛ التقييم غير مكتمل."};
    }
    const ordered = deliveries.reduce((sum, row) => sum + Number(row.ordered), 0);
    const delivered = deliveries.reduce((sum, row) => sum + Number(row.delivered), 0);
    const accepted = deliveries.reduce((sum, row) => sum + Number(row.accepted), 0);
    const rejected = deliveries.reduce((sum, row) => sum + Number(row.rejected), 0);
    const onTime = deliveries.filter(row => row.received_at && String(row.received_at).slice(0, 10) <= row.due_date).length;
    const affected = count(db, `SELECT COUNT(DISTINCT bm.batch_id) AS n FROM batch_materials bm
      JOIN lots l ON l.id=bm.lot_id WHERE l.supplier_id=?`, supplier.id);
    return {
      id: supplier.id, code: supplier.code, name: supplier.name, leadDays: supplier.lead_days,
      deliveries: deliveries.length, ordered, delivered, accepted, rejected,
      fillRatePct: ordered ? Number((delivered / ordered * 100).toFixed(2)) : null,
      acceptancePct: delivered ? Number((accepted / delivered * 100).toFixed(2)) : null,
      rejectionPct: delivered ? Number((rejected / delivered * 100).toFixed(2)) : null,
      onTimePct: deliveries.length ? Number((onTime / deliveries.length * 100).toFixed(2)) : null,
      affectedBatches: affected,
    };
  });
}

export function substitutes(db, itemId) {
  const item = one(db, "SELECT * FROM items WHERE id=?", itemId);
  if (!item) throw notFound("المادة غير موجودة.");
  return many(db, `SELECT i.id, i.code, i.name, i.uom, i.standard_cost,
      COALESCE((SELECT SUM(qty_on_hand) FROM lots WHERE item_id=i.id),0) AS available,
      (SELECT MIN(expiry) FROM lots WHERE item_id=i.id AND qty_on_hand>0) AS nearest_expiry
    FROM items i WHERE i.category=? AND i.id<>? AND i.active=1`, item.category, itemId)
    .filter(row => Number(row.available) > 0)
    .map(row => ({...row, costDeltaPct: item.standard_cost ? Number((((Number(row.standard_cost) - Number(item.standard_cost)) / Number(item.standard_cost)) * 100).toFixed(2)) : null,
      approval: "يتطلب اعتماد الجودة والمخزن قبل الاستعمال (بديل مادة)."}));
}

/** Work orders and batches exposed to a material or packaging shortage in the next planning window. */
export function shortageImpact(db, {days = 7} = {}) {
  const cutoff = addDays(today(), days);
  const orders = many(db, `SELECT wo.*, l.code AS line_code, i.code AS item_code, i.name AS item_name
    FROM work_orders wo JOIN lines l ON l.id=wo.line_id JOIN items i ON i.id=wo.item_id
    WHERE wo.due_date<=? AND wo.status<>'closed' ORDER BY wo.due_date`, cutoff);
  const rows = [];
  for (const order of orders) {
    const version = one(db, `SELECT * FROM recipe_versions WHERE recipe_id=? AND status='approved'
      ORDER BY version DESC LIMIT 1`, order.recipe_id);
    if (!version) continue;
    const components = standardComponents(db, version.id, today()).components;
    const shortages = components.flatMap(component => {
      const available = Number(one(db, `SELECT COALESCE(SUM(qty_on_hand),0) AS qty FROM lots
        WHERE item_id=? AND (expiry IS NULL OR expiry>=?)`, component.itemId, today())?.qty ?? 0);
      const required = component.qtyPerUnit * (1 + component.wastePct / 100) * Number(order.qty_planned);
      return available + 0.001 < required
        ? [{itemId: component.itemId, item: component.name, code: component.code,
          required: Number(required.toFixed(2)), available: Number(available.toFixed(2)),
          shortage: Number((required - available).toFixed(2)), uom: component.uom}]
        : [];
    });
    if (shortages.length) {
      rows.push({workOrder: order.code, dueDate: order.due_date, line: order.line_code, item: order.item_name,
        qty: order.qty_planned, shortages, daysUntilDue: daysBetween(today(), order.due_date)});
    }
  }
  return rows;
}

export function createMaintenanceOrder(db, {equipmentId, kind, reason, batchId, cost, user, requestId}) {
  const equipment = one(db, "SELECT * FROM equipment WHERE id=?", equipmentId);
  if (!equipment) throw notFound("المعدة غير موجودة.");
  oneOf(kind, "نوع أمر الصيانة", ["preventive", "corrective"]);
  const prefix = kind === "preventive" ? "PM" : "CM";
  const seq = count(db, "SELECT COUNT(*) AS n FROM maintenance_orders WHERE kind=?", kind) + 1;
  const id = randomUUID();
  insert(db, "maintenance_orders", {
    id, code: `${prefix}-${String(seq).padStart(4, "0")}`, equipment_id: equipmentId,
    batch_id: batchId ?? null, kind, status: "open", reason: text(reason, "سبب الصيانة", {max: 250}),
    opened_at: nowIso(), closed_at: null, cost: number(cost ?? 0, "تكلفة الصيانة", {min: 0}),
    note: null, created_by: user.id,
  });
  audit(db, {user, action: "maintenance.open", entity: "maintenance", entityId: id,
    detail: {equipment: equipment.code, kind, reason}, requestId});
  return one(db, "SELECT * FROM maintenance_orders WHERE id=?", id);
}

export function closeMaintenanceOrder(db, {id, cost, note, user, requestId}) {
  const order = one(db, "SELECT * FROM maintenance_orders WHERE id=?", id);
  if (!order) throw notFound("أمر الصيانة غير موجود.");
  if (order.status === "closed") throw bad("أمر الصيانة مغلق.");
  db.prepare("UPDATE maintenance_orders SET status='closed', closed_at=?, cost=?, note=? WHERE id=?")
    .run(nowIso(), cost === undefined ? order.cost : number(cost, "التكلفة", {min: 0}), note ?? order.note, id);
  audit(db, {user, action: "maintenance.close", entity: "maintenance", entityId: id,
    detail: {cost, note}, requestId});
  return one(db, "SELECT * FROM maintenance_orders WHERE id=?", id);
}

export function maintenanceView(db) {
  const equipment = many(db, `SELECT e.*, m.code AS machine_code, m.name AS machine_name, m.kind AS machine_kind,
      l.code AS line_code, l.name AS line_name,
      (SELECT MAX(closed_at) FROM maintenance_orders WHERE equipment_id=e.id AND status='closed') AS last_closed,
      (SELECT COUNT(*) FROM maintenance_orders WHERE equipment_id=e.id AND status='open') AS open_orders
    FROM equipment e JOIN machines m ON m.id=e.machine_id JOIN lines l ON l.id=m.line_id ORDER BY l.code, m.code`);
  const orders = many(db, `SELECT mo.*, e.code AS equipment_code, m.name AS machine_name, l.code AS line_code,
      b.code AS batch_code FROM maintenance_orders mo JOIN equipment e ON e.id=mo.equipment_id
    JOIN machines m ON m.id=e.machine_id JOIN lines l ON l.id=m.line_id
    LEFT JOIN batches b ON b.id=mo.batch_id ORDER BY mo.opened_at DESC LIMIT 100`);
  const downtime = many(db, `SELECT d.reason_code, COUNT(*) AS events, SUM(d.minutes) AS minutes,
      l.code AS line_code FROM batch_downtime d JOIN batches b ON b.id=d.batch_id
      JOIN lines l ON l.id=b.line_id GROUP BY d.reason_code, l.code ORDER BY minutes DESC LIMIT 50`);
  return {equipment, orders, downtime};
}

export function recordEnergy(db, {lineId, batchId, kwh, source, allocationBasis, periodStart, periodEnd, user, requestId}) {
  if (source === "allocated" && !allocationBasis) throw bad("قاعدة توزيع الطاقة مطلوبة عند القياس الموزع.");
  const id = randomUUID();
  insert(db, "energy_readings", {
    id, line_id: lineId, batch_id: batchId ?? null, kwh: number(kwh, "كيلوواط ساعة", {min: 0, max: 1e9}),
    source: oneOf(source, "مصدر القياس", ["meter", "allocated"]),
    allocation_basis: allocationBasis ?? null, period_start: periodStart ?? today(),
    period_end: periodEnd ?? today(), recorded_at: nowIso(), recorded_by: user.id,
  });
  audit(db, {user, action: "energy.record", entity: "line", entityId: lineId,
    detail: {batchId, kwh, source, allocationBasis}, requestId});
  return {id};
}

export function energyView(db) {
  const lines = many(db, "SELECT * FROM lines ORDER BY code");
  return lines.map(line => {
    const readings = many(db, "SELECT * FROM energy_readings WHERE line_id=?", line.id);
    const metered = readings.filter(row => row.source === "meter");
    const allocated = readings.filter(row => row.source === "allocated");
    return {
      lineId: line.id, line: line.code, lineName: line.name,
      meteredKwh: metered.reduce((sum, row) => sum + Number(row.kwh), 0),
      allocatedKwh: allocated.reduce((sum, row) => sum + Number(row.kwh), 0),
      tariff: line.energy_rate_per_kwh,
      standardKwhPer1000: line.energy_kwh_per_1000_units,
      bases: [...new Set(allocated.map(row => row.allocation_basis))],
      measuredShare: metered.length + allocated.length ? Number((metered.length / (metered.length + allocated.length) * 100).toFixed(1)) : null,
    };
  });
}
