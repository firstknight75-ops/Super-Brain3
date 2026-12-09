import {DatabaseSync} from "node:sqlite";
import {mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {config} from "./config.mjs";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sites(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  city TEXT NOT NULL, zone TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'Asia/Baghdad',
  currency TEXT NOT NULL DEFAULT 'IQD');

CREATE TABLE IF NOT EXISTS lines(
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, family TEXT NOT NULL, ideal_units_per_hour REAL NOT NULL,
  labor_rate_per_hour REAL NOT NULL, overhead_rate_per_hour REAL NOT NULL,
  energy_kwh_per_1000_units REAL NOT NULL DEFAULT 0, energy_rate_per_kwh REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS stages(
  id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), code TEXT NOT NULL,
  name TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, UNIQUE(line_id, code));

CREATE TABLE IF NOT EXISTS machines(
  id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), code TEXT NOT NULL,
  name TEXT NOT NULL, kind TEXT NOT NULL, ideal_units_per_hour REAL,
  criticality TEXT NOT NULL DEFAULT 'normal', UNIQUE(line_id, code));

CREATE TABLE IF NOT EXISTS shifts(
  id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), code TEXT NOT NULL,
  name TEXT NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL, UNIQUE(site_id, code));

CREATE TABLE IF NOT EXISTS items(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT NOT NULL,
  uom TEXT NOT NULL, standard_cost REAL, currency TEXT NOT NULL DEFAULT 'IQD',
  shelf_life_days INTEGER, allergens TEXT, active INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS uom_conversions(
  id TEXT PRIMARY KEY, item_id TEXT REFERENCES items(id), from_uom TEXT NOT NULL,
  to_uom TEXT NOT NULL, factor REAL NOT NULL);

CREATE TABLE IF NOT EXISTS suppliers(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, lead_days INTEGER NOT NULL DEFAULT 2);

CREATE TABLE IF NOT EXISTS customers(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, channel TEXT);

CREATE TABLE IF NOT EXISTS recipes(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL REFERENCES items(id), name TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS recipe_versions(
  id TEXT PRIMARY KEY, recipe_id TEXT NOT NULL REFERENCES recipes(id), version INTEGER NOT NULL,
  status TEXT NOT NULL, approved_at TEXT, approved_by TEXT, yield_qty REAL NOT NULL,
  yield_uom TEXT NOT NULL, units_per_carton REAL NOT NULL, notes TEXT, UNIQUE(recipe_id, version));

CREATE TABLE IF NOT EXISTS recipe_lines(
  id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES recipe_versions(id),
  component_item_id TEXT NOT NULL REFERENCES items(id), qty REAL NOT NULL, uom TEXT NOT NULL,
  stage_id TEXT, waste_pct REAL NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS quality_specs(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), stage_id TEXT,
  parameter TEXT NOT NULL, min_value REAL, max_value REAL, unit TEXT NOT NULL,
  version INTEGER NOT NULL, approved_at TEXT, approved_by TEXT, sample_plan TEXT);

CREATE TABLE IF NOT EXISTS production_plans(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, site_id TEXT NOT NULL REFERENCES sites(id),
  plan_date TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, imported_at TEXT, erp_ref TEXT);

CREATE TABLE IF NOT EXISTS work_orders(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, plan_id TEXT REFERENCES production_plans(id),
  site_id TEXT NOT NULL REFERENCES sites(id), line_id TEXT NOT NULL REFERENCES lines(id),
  item_id TEXT NOT NULL REFERENCES items(id), recipe_id TEXT REFERENCES recipes(id),
  customer_id TEXT, qty_planned REAL NOT NULL, due_date TEXT NOT NULL, erp_status TEXT NOT NULL,
  erp_ref TEXT, status TEXT NOT NULL DEFAULT 'open');

CREATE TABLE IF NOT EXISTS batches(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, site_id TEXT NOT NULL REFERENCES sites(id),
  line_id TEXT NOT NULL REFERENCES lines(id), shift_id TEXT NOT NULL REFERENCES shifts(id),
  work_order_id TEXT NOT NULL REFERENCES work_orders(id), recipe_version_id TEXT NOT NULL REFERENCES recipe_versions(id),
  status TEXT NOT NULL, planned_qty REAL NOT NULL, units_per_carton REAL NOT NULL,
  started_at TEXT, ended_at TEXT, reviewed_at TEXT, closed_at TEXT, closed_by TEXT,
  version INTEGER NOT NULL DEFAULT 1, note TEXT, created_at TEXT NOT NULL, created_by TEXT);

CREATE TABLE IF NOT EXISTS batch_materials(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), item_id TEXT NOT NULL REFERENCES items(id),
  lot_id TEXT REFERENCES lots(id), stage_id TEXT, kind TEXT NOT NULL, qty REAL NOT NULL, uom TEXT NOT NULL,
  unit_cost REAL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, scanned_code TEXT,
  trace_level TEXT NOT NULL DEFAULT 'batch', recorded_by TEXT, client_event_id TEXT);

CREATE TABLE IF NOT EXISTS batch_outputs(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), stage_id TEXT,
  kind TEXT NOT NULL, qty REAL NOT NULL, uom TEXT NOT NULL, cartons REAL NOT NULL DEFAULT 0,
  reason_code TEXT, trace_level TEXT NOT NULL DEFAULT 'batch', occurred_at TEXT NOT NULL,
  recorded_by TEXT, client_event_id TEXT);

CREATE TABLE IF NOT EXISTS batch_downtime(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), machine_id TEXT,
  stage_id TEXT, reason_code TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
  minutes REAL NOT NULL, maintenance_order_id TEXT, recorded_by TEXT, client_event_id TEXT);

CREATE TABLE IF NOT EXISTS reprocessing_links(
  id TEXT PRIMARY KEY, from_batch_id TEXT NOT NULL REFERENCES batches(id),
  to_batch_id TEXT NOT NULL REFERENCES batches(id), qty REAL NOT NULL,
  cost_carried REAL NOT NULL, created_at TEXT NOT NULL, created_by TEXT);

CREATE TABLE IF NOT EXISTS quality_checks(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), stage_id TEXT,
  spec_id TEXT, parameter TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL,
  result TEXT NOT NULL, checked_at TEXT NOT NULL, checked_by TEXT NOT NULL,
  evidence_ref TEXT, note TEXT, client_event_id TEXT);

CREATE TABLE IF NOT EXISTS batch_holds(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), qty REAL NOT NULL,
  reason_code TEXT NOT NULL, note TEXT, status TEXT NOT NULL, held_at TEXT NOT NULL,
  held_by TEXT NOT NULL, released_at TEXT, released_by TEXT, release_note TEXT,
  erp_sync_state TEXT NOT NULL DEFAULT 'local');

CREATE TABLE IF NOT EXISTS ccp_quality_checks(
  check_id TEXT PRIMARY KEY REFERENCES quality_checks(id), batch_id TEXT NOT NULL REFERENCES batches(id),
  state TEXT NOT NULL, decision TEXT, resolved_at TEXT, resolved_by TEXT, evidence TEXT);
CREATE INDEX IF NOT EXISTS ccp_quality_checks_batch_state ON ccp_quality_checks(batch_id,state);

CREATE TABLE IF NOT EXISTS ccp_plans(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL REFERENCES items(id),
  stage_id TEXT, hazard TEXT NOT NULL, parameter TEXT NOT NULL, unit TEXT NOT NULL,
  min_value REAL, max_value REAL, target_value REAL, frequency_minutes INTEGER NOT NULL,
  escalation_minutes INTEGER NOT NULL DEFAULT 30, hold_scope TEXT NOT NULL DEFAULT 'batch',
  plan_version INTEGER NOT NULL, approved_by TEXT NOT NULL, approved_at TEXT NOT NULL,
  effective_from TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS ccp_checks(
  id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ccp_plans(id),
  batch_id TEXT NOT NULL REFERENCES batches(id), value REAL NOT NULL, unit TEXT,
  measured_at TEXT NOT NULL, recorded_at TEXT NOT NULL, recorded_by TEXT NOT NULL,
  device_ref TEXT, evidence_ref TEXT, verdict TEXT NOT NULL, corrective_action TEXT,
  verification_ref TEXT, verified_at TEXT, verified_by TEXT, client_event_id TEXT UNIQUE);

CREATE TABLE IF NOT EXISTS cartons(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, batch_id TEXT NOT NULL REFERENCES batches(id),
  qty REAL NOT NULL, uom TEXT NOT NULL, packed_at TEXT NOT NULL, packed_by TEXT NOT NULL,
  shipment_document TEXT, linked_at TEXT, client_event_id TEXT UNIQUE);

CREATE TABLE IF NOT EXISTS batch_links(
  id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES batches(id),
  child_id TEXT NOT NULL REFERENCES batches(id), kind TEXT NOT NULL,
  qty REAL NOT NULL, original_qty REAL NOT NULL, reason TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, UNIQUE(parent_id, child_id));

CREATE TABLE IF NOT EXISTS sales_orders(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL REFERENCES customers(id),
  item_id TEXT NOT NULL REFERENCES items(id), qty_ordered REAL NOT NULL, unit_price REAL NOT NULL,
  due_date TEXT NOT NULL, status TEXT NOT NULL, po_ref TEXT, created_at TEXT NOT NULL, created_by TEXT);

CREATE TABLE IF NOT EXISTS sales_order_shipments(
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES sales_orders(id),
  document TEXT NOT NULL, qty REAL NOT NULL, shipped_at TEXT NOT NULL,
  invoice_document TEXT, recorded_by TEXT, UNIQUE(order_id, document));

CREATE TABLE IF NOT EXISTS byproduct_policies(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  credit_per_unit REAL NOT NULL, unit TEXT NOT NULL, note TEXT,
  approved_by TEXT, approved_at TEXT, effective_from TEXT NOT NULL, UNIQUE(item_id, effective_from));

CREATE TABLE IF NOT EXISTS spc_samples(
  id TEXT PRIMARY KEY, spec_id TEXT NOT NULL REFERENCES quality_specs(id),
  batch_id TEXT REFERENCES batches(id), item_id TEXT NOT NULL REFERENCES items(id),
  parameter TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL,
  measured_at TEXT NOT NULL, measured_by TEXT NOT NULL, client_event_id TEXT UNIQUE);

CREATE TABLE IF NOT EXISTS golden_batches(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  batch_id TEXT NOT NULL REFERENCES batches(id), yield_pct REAL NOT NULL, waste_pct REAL NOT NULL,
  reason TEXT NOT NULL, approved_by TEXT NOT NULL, approved_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, UNIQUE(item_id, batch_id));

CREATE TABLE IF NOT EXISTS batch_passports(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, snapshot TEXT NOT NULL, issued_at TEXT NOT NULL, issued_by TEXT NOT NULL,
  revoked_at TEXT, revoked_by TEXT, revoke_reason TEXT);

CREATE TABLE IF NOT EXISTS commercial_acceptances(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, reference TEXT NOT NULL, evidence TEXT NOT NULL,
  accepted_at TEXT NOT NULL, accepted_by TEXT NOT NULL, note TEXT, UNIQUE(kind, reference));

CREATE TABLE IF NOT EXISTS recall_exercises(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, opened_at TEXT NOT NULL,
  closed_at TEXT, status TEXT NOT NULL, notes TEXT, created_by TEXT);

CREATE TABLE IF NOT EXISTS recall_lines(
  id TEXT PRIMARY KEY, exercise_id TEXT NOT NULL REFERENCES recall_exercises(id),
  batch_id TEXT, lot_id TEXT, customer_id TEXT, produced_qty REAL NOT NULL DEFAULT 0,
  on_hand_qty REAL NOT NULL DEFAULT 0, distributed_qty REAL NOT NULL DEFAULT 0,
  recovered_qty REAL NOT NULL DEFAULT 0, note TEXT);

CREATE TABLE IF NOT EXISTS lots(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), lot_code TEXT NOT NULL,
  supplier_id TEXT, received_at TEXT, expiry TEXT, qty_received REAL NOT NULL DEFAULT 0,
  qty_on_hand REAL NOT NULL DEFAULT 0, unit_cost REAL NOT NULL DEFAULT 0,
  trace_level TEXT NOT NULL DEFAULT 'batch', po_ref TEXT, UNIQUE(item_id, lot_code));

CREATE TABLE IF NOT EXISTS stock_movements(
  id TEXT PRIMARY KEY, lot_id TEXT NOT NULL REFERENCES lots(id), batch_id TEXT,
  kind TEXT NOT NULL, qty REAL NOT NULL, uom TEXT NOT NULL, occurred_at TEXT NOT NULL,
  source TEXT NOT NULL, erp_ref TEXT, note TEXT);

CREATE TABLE IF NOT EXISTS erp_balances(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), lot_code TEXT,
  qty REAL NOT NULL, as_of TEXT NOT NULL, source TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sales_invoices(
  id TEXT PRIMARY KEY, document TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES items(id),
  customer_id TEXT REFERENCES customers(id), date TEXT NOT NULL, quantity REAL NOT NULL,
  revenue REAL NOT NULL, channel TEXT, is_return INTEGER NOT NULL DEFAULT 0,
  UNIQUE(document, item_id, customer_id, is_return));

CREATE TABLE IF NOT EXISTS supplier_deliveries(
  id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL REFERENCES suppliers(id),
  item_id TEXT NOT NULL REFERENCES items(id), document TEXT NOT NULL, due_date TEXT NOT NULL,
  received_at TEXT, ordered REAL NOT NULL, delivered REAL NOT NULL,
  accepted REAL NOT NULL, rejected REAL NOT NULL, UNIQUE(document, item_id));

CREATE TABLE IF NOT EXISTS purchase_orders(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, supplier_id TEXT NOT NULL REFERENCES suppliers(id),
  item_id TEXT NOT NULL REFERENCES items(id), ordered_qty REAL NOT NULL, unit_price REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'IQD', due_date TEXT NOT NULL, po_date TEXT, note TEXT,
  created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS supplier_invoices(
  id TEXT PRIMARY KEY, document TEXT NOT NULL, po_code TEXT NOT NULL,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id), item_id TEXT NOT NULL REFERENCES items(id),
  date TEXT NOT NULL, quantity REAL NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'IQD',
  is_credit_note INTEGER NOT NULL DEFAULT 0, UNIQUE(document, item_id, is_credit_note));

CREATE TABLE IF NOT EXISTS equipment(
  id TEXT PRIMARY KEY, machine_id TEXT NOT NULL REFERENCES machines(id), code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, installed_at TEXT, criticality TEXT NOT NULL DEFAULT 'normal');

CREATE TABLE IF NOT EXISTS maintenance_orders(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, equipment_id TEXT NOT NULL REFERENCES equipment(id),
  batch_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
  opened_at TEXT NOT NULL, closed_at TEXT, cost REAL NOT NULL DEFAULT 0, note TEXT, created_by TEXT);

CREATE TABLE IF NOT EXISTS energy_readings(
  id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES lines(id), batch_id TEXT,
  kwh REAL NOT NULL, source TEXT NOT NULL, allocation_basis TEXT,
  period_start TEXT NOT NULL, period_end TEXT NOT NULL, recorded_at TEXT NOT NULL, recorded_by TEXT);

CREATE TABLE IF NOT EXISTS cost_standards(
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), version INTEGER NOT NULL,
  unit_cost REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'IQD', effective_from TEXT NOT NULL,
  approved_at TEXT, approved_by TEXT, UNIQUE(item_id, version));

CREATE TABLE IF NOT EXISTS batch_costs(
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batches(id), version INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, material_cost REAL NOT NULL, labor_cost REAL NOT NULL,
  energy_cost REAL NOT NULL, overhead_cost REAL NOT NULL, total_cost REAL NOT NULL,
  carried_cost REAL NOT NULL DEFAULT 0, standard_total REAL NOT NULL, variance_total REAL NOT NULL,
  matched_units REAL NOT NULL, cartons REAL NOT NULL, cost_per_carton REAL,
  detail TEXT NOT NULL, computed_at TEXT NOT NULL, computed_by TEXT,
  verified_at TEXT, verified_by TEXT, UNIQUE(batch_id, version));

CREATE TABLE IF NOT EXISTS cost_variances(
  id TEXT PRIMARY KEY, batch_cost_id TEXT NOT NULL REFERENCES batch_costs(id),
  kind TEXT NOT NULL, amount REAL NOT NULL, detail TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS erp_submissions(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_key TEXT NOT NULL UNIQUE, batch_id TEXT,
  status TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, erp_doc_ref TEXT, approved_by TEXT, approved_note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, accepted_at TEXT);

CREATE TABLE IF NOT EXISTS erp_imports(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, file_name TEXT, actor TEXT,
  created_at TEXT NOT NULL, summary TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS deviations(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, batch_id TEXT NOT NULL REFERENCES batches(id),
  metric TEXT NOT NULL, baseline REAL NOT NULL, actual REAL NOT NULL, unit TEXT NOT NULL,
  impact_amount REAL NOT NULL, threshold_pct REAL NOT NULL, status TEXT NOT NULL,
  source TEXT NOT NULL, period_start TEXT, period_end TEXT, created_at TEXT NOT NULL,
  sb_subject TEXT NOT NULL, note TEXT);

CREATE TABLE IF NOT EXISTS sb_outbox(
  id TEXT PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  deviation_id TEXT, payload TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, created_at TEXT NOT NULL, sent_at TEXT);

CREATE TABLE IF NOT EXISTS sb_cases(
  sb_case_id TEXT PRIMARY KEY, deviation_id TEXT NOT NULL, batch_id TEXT NOT NULL,
  subject TEXT NOT NULL, topic TEXT NOT NULL, stage TEXT NOT NULL, version INTEGER NOT NULL,
  snapshot TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS decision_links(
  id TEXT PRIMARY KEY, sb_case_id TEXT, deviation_id TEXT NOT NULL, batch_id TEXT NOT NULL,
  initiative_id TEXT, key_result_id TEXT, scenario TEXT, decision TEXT, measurement TEXT,
  impact_value REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS objectives(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT,
  period_start TEXT NOT NULL, period_end TEXT NOT NULL, owner TEXT, status TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS key_results(
  id TEXT PRIMARY KEY, objective_id TEXT NOT NULL REFERENCES objectives(id), code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, baseline REAL NOT NULL, target REAL NOT NULL, unit TEXT NOT NULL,
  direction TEXT NOT NULL, source_metric TEXT NOT NULL, updated_at TEXT);

CREATE TABLE IF NOT EXISTS initiatives(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  key_result_id TEXT REFERENCES key_results(id), budget REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL, owner TEXT, started_at TEXT, ended_at TEXT);

CREATE TABLE IF NOT EXISTS attribution_shares(
  id TEXT PRIMARY KEY, key_result_id TEXT NOT NULL REFERENCES key_results(id),
  initiative_id TEXT NOT NULL REFERENCES initiatives(id), share_pct REAL NOT NULL,
  UNIQUE(key_result_id, initiative_id));

CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL, site_id TEXT, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS user_line_scopes(
  user_id TEXT NOT NULL REFERENCES users(id), line_id TEXT NOT NULL REFERENCES lines(id),
  PRIMARY KEY(user_id, line_id));

CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ip TEXT);

CREATE TABLE IF NOT EXISTS login_attempts(
  id TEXT PRIMARY KEY, username TEXT NOT NULL, ip TEXT, attempted_at TEXT NOT NULL,
  success INTEGER NOT NULL DEFAULT 0, user_id TEXT REFERENCES users(id));
CREATE INDEX IF NOT EXISTS login_attempts_username_ip ON login_attempts(username, ip, attempted_at);

CREATE TABLE IF NOT EXISTS audit_log(
  id TEXT PRIMARY KEY, at TEXT NOT NULL, user_id TEXT, username TEXT, role TEXT,
  action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT, detail TEXT, ip TEXT, request_id TEXT);

CREATE TABLE IF NOT EXISTS device_events(
  id TEXT PRIMARY KEY, client_event_id TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL,
  kind TEXT NOT NULL, payload TEXT NOT NULL, occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL, status TEXT NOT NULL, error TEXT);

CREATE INDEX IF NOT EXISTS idx_batches_line ON batches(line_id, status);
CREATE INDEX IF NOT EXISTS idx_batches_wo ON batches(work_order_id);
CREATE INDEX IF NOT EXISTS idx_outputs_batch ON batch_outputs(batch_id, kind);
CREATE INDEX IF NOT EXISTS idx_materials_batch ON batch_materials(batch_id, kind);
CREATE INDEX IF NOT EXISTS idx_movements_lot ON stock_movements(lot_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_checks_batch ON quality_checks(batch_id);
CREATE INDEX IF NOT EXISTS idx_ccp_checks_batch ON ccp_checks(batch_id, plan_id, measured_at);
CREATE INDEX IF NOT EXISTS idx_ccp_plans_item ON ccp_plans(item_id, active);
CREATE INDEX IF NOT EXISTS idx_cartons_batch ON cartons(batch_id, packed_at);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_sb_cases_batch ON sb_cases(batch_id);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON sb_outbox(status);
CREATE INDEX IF NOT EXISTS idx_erp_status ON erp_submissions(status);
CREATE INDEX IF NOT EXISTS idx_lots_expiry ON lots(expiry);
CREATE INDEX IF NOT EXISTS idx_batch_links_child ON batch_links(child_id);
CREATE INDEX IF NOT EXISTS idx_sales_orders_due ON sales_orders(due_date, status);
CREATE INDEX IF NOT EXISTS idx_order_shipments_order ON sales_order_shipments(order_id);
CREATE INDEX IF NOT EXISTS idx_spc_spec_time ON spc_samples(spec_id, measured_at);
CREATE INDEX IF NOT EXISTS idx_golden_item ON golden_batches(item_id, active);
CREATE INDEX IF NOT EXISTS idx_passports_batch ON batch_passports(batch_id, status);

-- تحليل المصنع: لقطة مدخلات، نتيجة محرك Super Brain، وقرار معتمد وقياس أثر.
CREATE TABLE IF NOT EXISTS analysis_snapshots(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
  source TEXT NOT NULL, period_from TEXT, period_to TEXT, unit TEXT, rule_version TEXT NOT NULL,
  facts_hash TEXT NOT NULL, constraint_hash TEXT NOT NULL, facts TEXT NOT NULL,
  assumptions TEXT NOT NULL, missing TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT,
  request_key TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS analysis_runs(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, snapshot_id TEXT NOT NULL REFERENCES analysis_snapshots(id),
  subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_label TEXT,
  engine TEXT, engine_version TEXT, status TEXT NOT NULL, result TEXT NOT NULL,
  recommended TEXT, data_status TEXT NOT NULL, missing TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT);
CREATE TABLE IF NOT EXISTS analysis_decisions(
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES analysis_runs(id),
  alternative_id TEXT NOT NULL, analysis_version TEXT NOT NULL, snapshot_hash TEXT NOT NULL,
  objective TEXT NOT NULL, owner TEXT NOT NULL, measure_due TEXT NOT NULL, note TEXT,
  status TEXT NOT NULL, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL,
  revalidation TEXT, measurement TEXT, measured_at TEXT, measured_by TEXT,
  sb_case_id TEXT, maintenance_order_id TEXT, investment_ref TEXT, expected TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS quality_issues(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, batch_id TEXT NOT NULL REFERENCES batches(id),
  item_id TEXT, line_id TEXT, recipe_version_id TEXT, category TEXT NOT NULL, title TEXT NOT NULL,
  metric TEXT NOT NULL, baseline_value REAL, baseline_unit TEXT,
  target_value REAL, target_direction TEXT NOT NULL, target_pct REAL,
  window_days INTEGER NOT NULL, min_samples INTEGER NOT NULL, measure_owner TEXT NOT NULL,
  status TEXT NOT NULL, prior_issue_id TEXT, cycle INTEGER NOT NULL DEFAULT 1,
  corrective_json TEXT, effectiveness_json TEXT, effectiveness_verdict TEXT,
  opened_at TEXT NOT NULL, opened_by TEXT NOT NULL, closed_at TEXT);
CREATE TABLE IF NOT EXISTS quality_cost_items(
  id TEXT PRIMARY KEY, issue_id TEXT NOT NULL REFERENCES quality_issues(id), kind TEXT NOT NULL,
  amount REAL, estimated INTEGER NOT NULL DEFAULT 0, batch_id TEXT, movement_ref TEXT,
  document_ref TEXT, allocation_rule TEXT NOT NULL, correction_of TEXT, note TEXT,
  posted_at TEXT NOT NULL, posted_by TEXT NOT NULL, approved_at TEXT, approved_by TEXT);
CREATE TABLE IF NOT EXISTS quality_issue_cycles(
  id TEXT PRIMARY KEY, issue_id TEXT NOT NULL REFERENCES quality_issues(id),
  cycle INTEGER NOT NULL, verdict TEXT NOT NULL, result TEXT NOT NULL,
  closed_at TEXT NOT NULL, closed_by TEXT, reopened_issue_id TEXT,
  UNIQUE(issue_id, cycle));
CREATE TABLE IF NOT EXISTS equipment_quotes(
  id TEXT PRIMARY KEY, equipment_id TEXT NOT NULL REFERENCES equipment(id), option TEXT NOT NULL,
  cost REAL NOT NULL, source TEXT NOT NULL, valid_until TEXT, reliable INTEGER NOT NULL DEFAULT 1,
  note TEXT, created_at TEXT NOT NULL, created_by TEXT);
CREATE INDEX IF NOT EXISTS idx_analysis_runs_subject ON analysis_runs(subject_type, subject_id);
CREATE INDEX IF NOT EXISTS idx_quality_issues_batch ON quality_issues(batch_id);
CREATE INDEX IF NOT EXISTS idx_quality_costs_issue ON quality_cost_items(issue_id);
CREATE INDEX IF NOT EXISTS idx_equipment_quotes_equipment ON equipment_quotes(equipment_id, option);
`;

let shared;
const inTransaction = new WeakSet();

export function openDb(path = config.dbPath) {
  if (shared && shared.path === path) return shared;
  mkdirSync(dirname(path), {recursive: true});
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  ensureColumn(db, "sales_orders", "work_order_id", "TEXT");
  db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', '1') ON CONFLICT(key) DO NOTHING").run();
  db.path = path;
  if (!path.includes(":memory:")) shared = db;
  return db;
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function closeDb() {
  if (shared) { shared.close(); shared = undefined; }
}

export function tx(db, fn) {
  if (inTransaction.has(db)) return fn();
  db.exec("BEGIN IMMEDIATE");
  inTransaction.add(db);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  } finally {
    inTransaction.delete(db);
  }
}

export function insert(db, table, row) {
  const entries = Object.entries(row).filter(([, value]) => value !== undefined);
  const columns = entries.map(([key]) => `"${key}"`).join(", ");
  const placeholders = entries.map(() => "?").join(", ");
  db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${placeholders})`)
    .run(...entries.map(([, value]) => normalize(value)));
  return row;
}

export function update(db, table, id, patch) {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (!entries.length) return;
  const assignments = entries.map(([key]) => `"${key}" = ?`).join(", ");
  db.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ?`)
    .run(...entries.map(([, value]) => normalize(value)), id);
}

function normalize(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === undefined || value === null) return null;
  return value;
}

export const one = (db, sql, ...params) => db.prepare(sql).get(...params);
export const many = (db, sql, ...params) => db.prepare(sql).all(...params);
export const count = (db, sql, ...params) => Number(db.prepare(sql).get(...params)?.n ?? 0);

export const json = value => JSON.stringify(value ?? null);
export function parse(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function setMeta(db, key, value) {
  db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(value));
}

export function getMeta(db, key, fallback = null) {
  return db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value ?? fallback;
}
