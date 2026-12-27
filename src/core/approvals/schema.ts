/**
 * A44 S1 (spec §4.0, §4.2c): THE APPROVAL ENGINE'S TABLES, kept in the engine's own module and concatenated onto
 * `SCHEMA_SQL` at the store (the A25 / A14 pattern, so concurrent branches never edit one long string).
 *
 *  - `approval_rule`: one row per VERSION of a rule. A save writes the next version and the older ones stay
 *    (FR2.22, FR9.02): the table is append-only by trigger. A rule is withdrawn by a version with `active = 0`.
 *  - `approval_request`: one live request per document (an older one is `superseded` and kept). Its state moves
 *    only along the one-way table of §4.2c (`approval_request_state_one_way`); what it was opened on (kind,
 *    document, rule version, fingerprint, submitter) never changes; no row is ever deleted.
 *  - `approval_task`: the step of a request, its approvers resolved when the step opens; never deleted.
 *  - `approval_decision`: THE LOG (FR9.01). Append-only: an update or a delete aborts with `append_only`.
 *    `seq` orders the decisions (round 6). Written only by `./log.ts` (a convention test greps for any other).
 *
 * Every row carries `workspace_id` (§H-TENANT) and every read filters by it. New tables only
 * (`CREATE ... IF NOT EXISTS`), no additive column and no row transform, so no data migration and no
 * `SCHEMA_GENERATION` bump: an existing file gains the empty tables on open. The triggers are belt-and-braces against
 * a code bug (§0a); the file holder's raw SQL is out of scope.
 */

/** The request states (§4.0). */
export const REQUEST_STATES = ['open', 'approved', 'rejected', 'sent_back', 'withdrawn', 'cancelled', 'superseded'] as const;
/** The decision outcomes (§4.0). */
export const DECISION_OUTCOMES = ['approve', 'reject', 'send_back', 'forward', 'defer', 'revoke', 'withdraw', 'cancel', 'escalate', 'auto', 'rerelease'] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];
/** The ways a decision reaches the engine (§4.0). */
export const DECISION_VIAS = ['studio', 'phone', 'mail', 'api'] as const;
export type DecisionVia = (typeof DECISION_VIAS)[number];

const quoted = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');

export const APPROVALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS approval_rule (
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  id              TEXT NOT NULL,
  version         INTEGER NOT NULL CHECK (version >= 1),
  kind            TEXT NOT NULL,
  company         TEXT NOT NULL DEFAULT 'all',
  position        INTEGER NOT NULL,
  conditions_json TEXT NOT NULL DEFAULT '{}',
  steps_json      TEXT NOT NULL DEFAULT '[]',
  after_json      TEXT NOT NULL DEFAULT '{}',
  reopen_json     TEXT NOT NULL DEFAULT '{}',
  valid_from      TEXT,
  valid_to        TEXT,
  active          INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id, version)
);
CREATE INDEX IF NOT EXISTS approval_rule_by_kind ON approval_rule (workspace_id, kind, position);

CREATE TRIGGER IF NOT EXISTS approval_rule_no_update
BEFORE UPDATE ON approval_rule
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
CREATE TRIGGER IF NOT EXISTS approval_rule_no_delete
BEFORE DELETE ON approval_rule
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS approval_request (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  kind          TEXT NOT NULL,
  document_id   TEXT NOT NULL,
  rule_id       TEXT,
  rule_version  INTEGER,
  fingerprint   TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN (${quoted(REQUEST_STATES)})),
  submitted_by  TEXT NOT NULL,
  on_behalf_of  TEXT,
  submitted_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_request_by_document ON approval_request (workspace_id, kind, document_id);
CREATE UNIQUE INDEX IF NOT EXISTS approval_request_one_live
  ON approval_request (workspace_id, kind, document_id) WHERE state IN ('open', 'approved');

CREATE TRIGGER IF NOT EXISTS approval_request_state_one_way
BEFORE UPDATE OF state ON approval_request
WHEN NOT (
     (OLD.state = 'open' AND NEW.state IN ('approved', 'rejected', 'sent_back', 'withdrawn', 'cancelled', 'superseded'))
  OR (OLD.state = 'approved' AND NEW.state IN ('open', 'superseded'))
  OR (OLD.state = NEW.state AND OLD.state IN ('open', 'approved'))
)
BEGIN
  SELECT RAISE(ABORT, 'approval_request_state_one_way');
END;
CREATE TRIGGER IF NOT EXISTS approval_request_frozen
BEFORE UPDATE OF id, workspace_id, kind, document_id, rule_id, rule_version, fingerprint, submitted_by, on_behalf_of, submitted_at ON approval_request
BEGIN
  SELECT RAISE(ABORT, 'approval_request_frozen');
END;
CREATE TRIGGER IF NOT EXISTS approval_request_no_delete
BEFORE DELETE ON approval_request
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS approval_task (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  request_id     TEXT NOT NULL REFERENCES approval_request(id),
  step           INTEGER NOT NULL CHECK (step >= 1),
  need           TEXT NOT NULL DEFAULT 'any',
  approvers_json TEXT NOT NULL DEFAULT '[]',
  due_at         TEXT,
  state          TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'open', 'done', 'skipped', 'closed'))
);
CREATE INDEX IF NOT EXISTS approval_task_by_request ON approval_task (workspace_id, request_id, step);
CREATE TRIGGER IF NOT EXISTS approval_task_no_delete
BEFORE DELETE ON approval_task
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS approval_decision (
  seq           INTEGER PRIMARY KEY,
  id            TEXT NOT NULL UNIQUE,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  request_id    TEXT NOT NULL REFERENCES approval_request(id),
  task_id       TEXT,
  rule_id       TEXT,
  rule_version  INTEGER,
  actor         TEXT NOT NULL,
  for_actor     TEXT,
  via           TEXT NOT NULL CHECK (via IN (${quoted(DECISION_VIAS)})),
  outcome       TEXT NOT NULL CHECK (outcome IN (${quoted(DECISION_OUTCOMES)})),
  reason        TEXT,
  comment       TEXT,
  fingerprint   TEXT NOT NULL,
  alone         INTEGER NOT NULL DEFAULT 0 CHECK (alone IN (0, 1)),
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_decision_by_request ON approval_decision (workspace_id, request_id, seq);

CREATE TRIGGER IF NOT EXISTS approval_decision_no_update
BEFORE UPDATE ON approval_decision
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
CREATE TRIGGER IF NOT EXISTS approval_decision_no_delete
BEFORE DELETE ON approval_decision
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
`;
