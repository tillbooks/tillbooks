/**
 * N04 (D183), Autopilot: the tables behind a Buchungsregel that books its own lines.
 *
 * `rule_autobook_grant` is a PERSON's grant on ONE rule version: who granted it, when, the amount ceiling
 * and its currency (fixed at grant time from the human-confirmed clean uses, so automatic bookings never
 * ratchet it), and how it ended (suspended with a reason, or revoked). A grant is never deleted and its
 * identity never changes (triggers below); a person moves the ceiling of one that stands, and every move is a row of
 * `rule_autobook_ceiling_change` (from, to, who, when); `suspended_at` and `revoked_at` are each
 * written once. At most one LIVE grant per rule version (partial unique index). A grant whose version was
 * edited or cleared since reads as ended (the superseded rule row says so; nothing is stamped).
 *
 * `autobook_run` is the record of the step: ONE deciding row per (grant, bank line) the step looked at, booked or
 * not booked with its reason. Append-only. A LOCK NOTE (`period_locked`: the line's month was closed, or its VAT return
 * filed) decides nothing: it is written once per pair, and beside it the pair still takes its one deciding row once the
 * month is open again (generation 39). A line is autobooked at most once EVER (the partial unique index
 * on the booked rows), so a reopen followed by a re-grant never books it again, whatever key a new grant
 * would derive. `day` is the Swiss calendar day of the run, the digest's day.
 *
 * `autopilot_seen` closes a digest day or a schedule note in Pendenzen ("Gesehen"): one row per thing, for
 * everyone in the workspace.
 *
 * Every table carries `workspace_id` (§H-TENANT) and is a plain `CREATE ... IF NOT EXISTS`, so an existing
 * book gains them on open (a shape change; the generation stays). The decision row's `channel` column is
 * additive (`AUTOBOOK_ADDITIVE_COLUMNS`), and its freeze trigger names it, so it runs after the column is
 * added (`AUTOBOOK_ADDITIVE_DDL`, spread into `ADDITIVE_INDEXES`).
 */

/**
 * Is a run row (`<alias>.`, or unqualified) a lock note rather than a decision? `detail` as well: before the filed VAT
 * return had its own reason, its refusal was stored as `refused` with the detail `period_locked`. `IS`, so never NULL.
 * The two unique indexes below carry the unqualified text: change both only with a generation.
 */
export const autobookLockNoteSql = (alias = ''): string => `(${alias}outcome = 'not_booked' AND (${alias}reason IS 'period_locked' OR ${alias}detail IS 'period_locked'))`;

/** What may change on a grant: its suspension and its revocation, each once, and its limit while it stands, once that is written down. */
export const GRANT_FROZEN_TRIGGER = `CREATE TRIGGER IF NOT EXISTS rule_autobook_grant_frozen
  BEFORE UPDATE ON rule_autobook_grant
  WHEN NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.standard_id IS NOT OLD.standard_id
    OR NEW.granted_by IS NOT OLD.granted_by OR NEW.granted_at IS NOT OLD.granted_at
    OR (NEW.amount_ceiling_minor IS NOT OLD.amount_ceiling_minor AND (OLD.suspended_at IS NOT NULL OR OLD.revoked_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM rule_autobook_ceiling_change c WHERE c.workspace_id = OLD.workspace_id AND c.grant_id = OLD.id
        AND c.from_minor = OLD.amount_ceiling_minor AND c.to_minor = NEW.amount_ceiling_minor
        AND c.seq = (SELECT MAX(n.seq) FROM rule_autobook_ceiling_change n WHERE n.workspace_id = OLD.workspace_id AND n.grant_id = OLD.id))))
    OR NEW.ceiling_currency IS NOT OLD.ceiling_currency
    OR NEW.clean_uses IS NOT OLD.clean_uses
    OR (OLD.suspended_at IS NOT NULL AND (NEW.suspended_at IS NOT OLD.suspended_at OR NEW.suspended_reason IS NOT OLD.suspended_reason))
    OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS NOT OLD.revoked_at OR NEW.revoked_by IS NOT OLD.revoked_by))
  BEGIN SELECT RAISE(ABORT, 'rule_autobook_grant: only the suspension and the revocation may be written, each once, and the limit with its line'); END;`;

/** The tables, indexes and triggers described above. */
export const AUTOBOOK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS rule_autobook_grant (
  id                   TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL REFERENCES workspace(id),
  standard_id          TEXT NOT NULL REFERENCES bank_standard(id),
  granted_by           TEXT NOT NULL,
  granted_at           TEXT NOT NULL,
  amount_ceiling_minor INTEGER NOT NULL CHECK (amount_ceiling_minor > 0),
  ceiling_currency     TEXT NOT NULL,
  clean_uses           INTEGER NOT NULL,
  -- N04 4a: the ceiling a typed one stands in place of (what the rule had earned, or had before a restore). NULL: nothing was typed.
  computed_ceiling_minor INTEGER,
  suspended_at         TEXT,
  suspended_reason     TEXT,
  revoked_at           TEXT,
  revoked_by           TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS rule_autobook_grant_one_live
  ON rule_autobook_grant (workspace_id, standard_id) WHERE suspended_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS rule_autobook_grant_by_rule
  ON rule_autobook_grant (workspace_id, standard_id, granted_at);

CREATE TRIGGER IF NOT EXISTS rule_autobook_grant_no_delete
  BEFORE DELETE ON rule_autobook_grant
  BEGIN SELECT RAISE(ABORT, 'rule_autobook_grant rows are never deleted: suspend or revoke the grant'); END;
-- The limit of a grant that stands may move (owner, 26.12.2026), and only together with its line here: from what, to what, who, when.
CREATE TABLE IF NOT EXISTS rule_autobook_ceiling_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  grant_id     TEXT NOT NULL REFERENCES rule_autobook_grant(id),
  seq          INTEGER NOT NULL,
  from_minor   INTEGER NOT NULL,
  to_minor     INTEGER NOT NULL CHECK (to_minor > 0 AND to_minor <> from_minor),
  changed_by   TEXT NOT NULL,
  changed_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS rule_autobook_ceiling_change_in_order
  ON rule_autobook_ceiling_change (workspace_id, grant_id, seq);
CREATE TRIGGER IF NOT EXISTS rule_autobook_ceiling_change_no_update
  BEFORE UPDATE ON rule_autobook_ceiling_change
  BEGIN SELECT RAISE(ABORT, 'rule_autobook_ceiling_change rows are never changed'); END;
CREATE TRIGGER IF NOT EXISTS rule_autobook_ceiling_change_no_delete
  BEFORE DELETE ON rule_autobook_ceiling_change
  BEGIN SELECT RAISE(ABORT, 'rule_autobook_ceiling_change rows are never deleted'); END;

${GRANT_FROZEN_TRIGGER}

CREATE TRIGGER IF NOT EXISTS rule_autobook_grant_computed_frozen
  BEFORE UPDATE ON rule_autobook_grant
  WHEN NEW.computed_ceiling_minor IS NOT OLD.computed_ceiling_minor
  BEGIN SELECT RAISE(ABORT, 'rule_autobook_grant: the ceiling a typed one replaced is never rewritten'); END;

CREATE TABLE IF NOT EXISTS autobook_run (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  run_at       TEXT NOT NULL,
  day          TEXT NOT NULL,
  bank_txn_id  TEXT NOT NULL REFERENCES bank_txn(id),
  grant_id     TEXT NOT NULL REFERENCES rule_autobook_grant(id),
  outcome      TEXT NOT NULL CHECK (outcome IN ('booked', 'not_booked')),
  entry_id     TEXT REFERENCES journal_entry(id),
  reason       TEXT,
  detail       TEXT,
  CHECK ((outcome = 'booked' AND reason IS NULL) OR (outcome = 'not_booked' AND reason IS NOT NULL AND entry_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS autobook_run_decided_once
  ON autobook_run (workspace_id, grant_id, bank_txn_id) WHERE NOT ${autobookLockNoteSql()};
CREATE UNIQUE INDEX IF NOT EXISTS autobook_run_lock_noted_once
  ON autobook_run (workspace_id, grant_id, bank_txn_id) WHERE ${autobookLockNoteSql()};
CREATE INDEX IF NOT EXISTS autobook_run_by_line
  ON autobook_run (workspace_id, bank_txn_id);
CREATE UNIQUE INDEX IF NOT EXISTS autobook_run_line_booked_once
  ON autobook_run (workspace_id, bank_txn_id) WHERE outcome = 'booked';
CREATE INDEX IF NOT EXISTS autobook_run_by_day
  ON autobook_run (workspace_id, day);

CREATE TRIGGER IF NOT EXISTS autobook_run_no_update
  BEFORE UPDATE ON autobook_run
  BEGIN SELECT RAISE(ABORT, 'autobook_run is append-only'); END;
CREATE TRIGGER IF NOT EXISTS autobook_run_no_delete
  BEFORE DELETE ON autobook_run
  BEGIN SELECT RAISE(ABORT, 'autobook_run is append-only'); END;

CREATE TABLE IF NOT EXISTS autopilot_seen (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  kind         TEXT NOT NULL CHECK (kind IN ('digest', 'schedule_run')),
  ref          TEXT NOT NULL,
  seen_by      TEXT NOT NULL,
  seen_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, kind, ref)
);
`;

/** N04: the decision row's channel (`autobook:<ruleId>`, NULL for every other booking). */
export const AUTOBOOK_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'bank_line_decision', column: 'channel', ddl: 'channel TEXT' },
];

/**
 * N04: the channel is as immutable as the rest of the decision row (the N03 provenance precedent, its own
 * trigger). It names the additive column, so it runs after the column exists.
 */
export const AUTOBOOK_ADDITIVE_DDL: readonly { name: string; ddl: string }[] = [
  {
    name: 'bank_line_decision_channel_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS bank_line_decision_channel_frozen
          BEFORE UPDATE ON bank_line_decision
          WHEN NEW.channel IS NOT OLD.channel
          BEGIN SELECT RAISE(ABORT, 'bank_line_decision: only the supersession stamp may be written, and only once'); END`,
  },
];
