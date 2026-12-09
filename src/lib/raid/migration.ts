import {scopes} from "./scopes";

const scopesSql=scopes.map(scope=>"'"+scope+"'").join(",");

export const raidMigration=`
CREATE TABLE IF NOT EXISTS governance_node (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('kr','project')), title TEXT NOT NULL,
  parent_id TEXT REFERENCES governance_node(id), legacy_owner TEXT, active INTEGER NOT NULL CHECK(active IN (0,1)),
  CHECK((kind='kr' AND parent_id IS NULL) OR (kind='project' AND parent_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS functional_role (
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, department TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS role_holder (
  id TEXT PRIMARY KEY, role_id TEXT NOT NULL REFERENCES functional_role(id), user_id TEXT NOT NULL,
  starts TEXT NOT NULL, ends TEXT NOT NULL CHECK(ends>starts)
);
CREATE INDEX IF NOT EXISTS raid_holder_role ON role_holder(role_id,starts,ends);
CREATE TABLE IF NOT EXISTS raid_owner (
  node_id TEXT NOT NULL REFERENCES governance_node(id), scope TEXT NOT NULL CHECK(scope IN (${scopesSql})),
  role_id TEXT NOT NULL REFERENCES functional_role(id), PRIMARY KEY(node_id,scope)
);
CREATE TABLE IF NOT EXISTS delegation (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES governance_node(id), scope TEXT NOT NULL CHECK(scope IN (${scopesSql})),
  from_role TEXT NOT NULL REFERENCES functional_role(id), to_role TEXT NOT NULL REFERENCES functional_role(id),
  starts TEXT NOT NULL, ends TEXT NOT NULL CHECK(ends>starts), cap INTEGER, currency TEXT,
  reason TEXT NOT NULL, actor TEXT NOT NULL, revoked_at TEXT,
  CHECK(from_role<>to_role),
  CHECK((cap IS NULL AND currency IS NULL) OR (cap IS NOT NULL AND cap>=0 AND currency IS NOT NULL AND currency IN ('IQD','USD') AND scope='budget_approval'))
);
CREATE INDEX IF NOT EXISTS raid_delegation_node ON delegation(node_id,scope,starts,ends);
CREATE TABLE IF NOT EXISTS raid_item (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES governance_node(id),
  kind TEXT NOT NULL CHECK(kind IN ('risk','issue','action','decision')),
  scope TEXT NOT NULL CHECK(scope IN (${scopesSql})), title TEXT NOT NULL, detail TEXT NOT NULL,
  due TEXT NOT NULL, executor_role TEXT REFERENCES functional_role(id), amount INTEGER, currency TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','submitted','accepted','rejected')), created_at TEXT NOT NULL, actor TEXT NOT NULL,
  CHECK((kind='risk' AND scope='risk_closure') OR (kind='issue' AND scope='issue_resolution') OR
    (kind='action' AND scope='action_completion') OR (kind='decision' AND scope IN ('budget_approval','strategic_impact_acceptance'))),
  CHECK(kind<>'action' OR executor_role IS NOT NULL),
  CHECK((scope='budget_approval' AND amount IS NOT NULL AND amount>=0 AND currency IS NOT NULL AND currency IN ('IQD','USD') AND executor_role IS NOT NULL) OR
    (scope<>'budget_approval' AND amount IS NULL AND currency IS NULL))
);
CREATE TABLE IF NOT EXISTS raid_exception (
  item_id TEXT PRIMARY KEY REFERENCES raid_item(id), actor TEXT NOT NULL,
  accountable_user TEXT NOT NULL, responsible_user TEXT NOT NULL,
  holder_a TEXT NOT NULL REFERENCES role_holder(id), holder_r TEXT NOT NULL REFERENCES role_holder(id),
  at TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raid_portfolio_run (
  id TEXT PRIMARY KEY, kr_id TEXT NOT NULL, payload TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raid_source (
  item_id TEXT PRIMARY KEY REFERENCES raid_item(id), run_id TEXT REFERENCES raid_portfolio_run(id),
  variant TEXT CHECK(variant IN ('base','reduced')), case_id TEXT REFERENCES cases(id), task_role TEXT,
  snapshot TEXT NOT NULL, CHECK((run_id IS NOT NULL AND variant IS NOT NULL AND case_id IS NULL AND task_role IS NULL)
    OR (run_id IS NULL AND variant IS NULL AND case_id IS NOT NULL AND task_role IS NOT NULL))
);
CREATE TRIGGER IF NOT EXISTS raid_run_immutable BEFORE UPDATE ON raid_portfolio_run BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER IF NOT EXISTS raid_source_immutable BEFORE UPDATE ON raid_source BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TABLE IF NOT EXISTS raid_participant (
  item_id TEXT NOT NULL REFERENCES raid_item(id), role_id TEXT NOT NULL REFERENCES functional_role(id),
  kind TEXT NOT NULL CHECK(kind IN ('C','I')), requested_at TEXT, addressed_user TEXT,
  replied_at TEXT, reply TEXT, notified_at TEXT, seen_at TEXT,
  PRIMARY KEY(item_id,role_id,kind)
);
CREATE TABLE IF NOT EXISTS raid_audit (
  seq INTEGER PRIMARY KEY, item_id TEXT REFERENCES raid_item(id), action TEXT NOT NULL,
  actor TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS raid_no_audit_update BEFORE UPDATE ON raid_audit BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER IF NOT EXISTS raid_no_audit_delete BEFORE DELETE ON raid_audit BEGIN SELECT RAISE(ABORT,'immutable'); END;
`;
