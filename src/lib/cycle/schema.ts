export const schema = `
CREATE TABLE products(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE);
CREATE TABLE regions(id INTEGER PRIMARY KEY,city TEXT NOT NULL,zone TEXT NOT NULL,UNIQUE(city,zone));
CREATE TABLE customers(id INTEGER PRIMARY KEY,code TEXT NOT NULL UNIQUE);
CREATE TABLE cases (
  product_id INTEGER REFERENCES products(id), region_id INTEGER REFERENCES regions(id), customer_id INTEGER REFERENCES customers(id),
  "id" TEXT PRIMARY KEY,
  "title" TEXT NOT NULL,
  "city" TEXT NOT NULL,
  "zone" TEXT NOT NULL,
  "product" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "opened" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "baseline" REAL NOT NULL,
  "actual" REAL NOT NULL,
  "previousActual" REAL NOT NULL,
  "margin" REAL NOT NULL,
  "severity" TEXT NOT NULL,
  "plan" TEXT NOT NULL,
  "alternative" TEXT NOT NULL,
  "budget" REAL NOT NULL,
  "expected" REAL NOT NULL,
  "duration" INTEGER NOT NULL,
  "approvedAt" TEXT,
  "assignedAt" TEXT,
  "closedAt" TEXT,
  "measureKind" TEXT,
  "subjectId" TEXT,
  "detectionId" TEXT
);
CREATE TABLE case_tasks (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "role" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "ownerId" TEXT,
  "due" TEXT NOT NULL,
  "proof" TEXT,
  "completedAt" TEXT,
  PRIMARY KEY(case_id, seq)
);
CREATE TABLE case_proofs (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "label" TEXT NOT NULL,
  "metric" TEXT NOT NULL,
  "effect" REAL NOT NULL,
  "source" TEXT NOT NULL,
  "basis" TEXT NOT NULL,
  PRIMARY KEY(case_id, seq)
);
CREATE TABLE case_measures (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "offset" INTEGER NOT NULL,
  "actual" REAL NOT NULL,
  "source" TEXT NOT NULL,
  "at" TEXT NOT NULL,
  PRIMARY KEY(case_id, seq),
  UNIQUE(case_id, "offset")
);
CREATE TABLE offers (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "channel" TEXT NOT NULL,
  "increasedUnits" INTEGER NOT NULL,
  "contributionUnit" REAL NOT NULL,
  "directCost" REAL NOT NULL,
  "discountCost" REAL NOT NULL,
  "passed" INTEGER NOT NULL,
  "sample" INTEGER NOT NULL,
  PRIMARY KEY(case_id, seq)
);
CREATE TABLE case_legacy (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "deviation" TEXT NOT NULL,
  "approval" TEXT NOT NULL,
  "task" TEXT NOT NULL,
  "reportedCost" REAL NOT NULL,
  "reportedWeekCost" REAL NOT NULL,
  PRIMARY KEY(case_id, seq)
);
CREATE TABLE decision_log (
  case_id TEXT NOT NULL REFERENCES cases(id),
  seq INTEGER NOT NULL,
  "action" TEXT NOT NULL,
  "actor" TEXT NOT NULL,
  "at" TEXT NOT NULL,
  "note" TEXT NOT NULL,
  "actor_id" TEXT,
  "payload_hash" TEXT,
  "event_id" TEXT NOT NULL,
  PRIMARY KEY(case_id, seq)
);
CREATE TABLE visits (
  "id" TEXT PRIMARY KEY,
  "city" TEXT NOT NULL,
  "customer" TEXT NOT NULL,
  "debt" REAL NOT NULL,
  "last" INTEGER NOT NULL,
  "risk" REAL NOT NULL,
  "value" REAL NOT NULL,
  "rep" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "script" TEXT NOT NULL,
  "assigned" INTEGER,
  "proof" TEXT,
  "sold" REAL,
  "noSale" TEXT
);
CREATE UNIQUE INDEX decision_event ON decision_log(event_id);
CREATE TRIGGER log_immutable_update BEFORE UPDATE ON decision_log BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TRIGGER log_immutable_delete BEFORE DELETE ON decision_log BEGIN SELECT RAISE(ABORT,'immutable'); END;
CREATE TABLE case_windows(case_id TEXT REFERENCES cases(id),offset INTEGER NOT NULL,PRIMARY KEY(case_id,offset));
CREATE TABLE used_references(reference TEXT PRIMARY KEY,case_id TEXT NOT NULL REFERENCES cases(id));
CREATE TABLE source_evidence(reference TEXT PRIMARY KEY,case_id TEXT NOT NULL REFERENCES cases(id),kind TEXT NOT NULL,role TEXT,actual REAL,provider TEXT NOT NULL,recorded_at TEXT NOT NULL);
CREATE TABLE requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE case_metrics(case_id TEXT NOT NULL REFERENCES cases(id), date TEXT NOT NULL, value REAL NOT NULL, source TEXT NOT NULL, PRIMARY KEY(case_id,date));
CREATE TABLE detections(id TEXT PRIMARY KEY, topic TEXT NOT NULL, subject TEXT NOT NULL, date TEXT NOT NULL, source TEXT NOT NULL, baseline REAL NOT NULL, actual REAL NOT NULL, case_id TEXT NOT NULL REFERENCES cases(id), UNIQUE(topic,subject,date));
CREATE TABLE scenario_inputs(case_id TEXT REFERENCES cases(id), operation TEXT, source TEXT NOT NULL, input TEXT NOT NULL, PRIMARY KEY(case_id,operation));
CREATE UNIQUE INDEX active_subject ON cases(topic,subjectId,city,zone) WHERE subjectId IS NOT NULL AND stage NOT IN ('closed','rejected');
`;
export const columns = {
  "cases": [
    "id",
    "title",
    "city",
    "zone",
    "product",
    "topic",
    "opened",
    "stage",
    "version",
    "baseline",
    "actual",
    "previousActual",
    "margin",
    "severity",
    "plan",
    "alternative",
    "budget",
    "expected",
    "duration",
    "approvedAt",
    "assignedAt",
    "closedAt",
    "measureKind",
    "subjectId",
    "detectionId"
  ],
  "case_tasks": [
    "role",
    "action",
    "owner",
    "ownerId",
    "due",
    "proof",
    "completedAt"
  ],
  "case_proofs": [
    "label",
    "metric",
    "effect",
    "source",
    "basis"
  ],
  "case_measures": [
    "offset",
    "actual",
    "source",
    "at"
  ],
  "offers": [
    "channel",
    "increasedUnits",
    "contributionUnit",
    "directCost",
    "discountCost",
    "passed",
    "sample"
  ],
  "case_legacy": [
    "deviation",
    "approval",
    "task",
    "reportedCost",
    "reportedWeekCost"
  ],
  "decision_log": [
    "action",
    "actor",
    "at",
    "note",
    "actor_id",
    "payload_hash",
    "event_id"
  ],
  "visits": [
    "id",
    "city",
    "customer",
    "debt",
    "last",
    "risk",
    "value",
    "rep",
    "reason",
    "script",
    "assigned",
    "proof",
    "sold",
    "noSale"
  ]
} as const;
