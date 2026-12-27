/**
 * A46 K1 (§4.1 step 4): the group-table port, the ONLY SQL of the group folder.
 *
 * One typed function per statement, over `GROUP_TABLES` only (`./schema.ts`). A group verb receives
 * this port on its `GroupCtx`, never the store: it cannot name a company table, and the guard
 * (`test/konzern/group-guard.test.mjs`) holds every table named in any clause here to `GROUP_TABLES`.
 *
 * The DDL lives here too, beside the statements that read and write it; `src/core/store/schema.ts`
 * appends it to the applied schema. Every trigger raises with a plain `RAISE(ABORT, 'append_only')` and
 * calls no app-defined function, so every other opener of the file (an older runtime, the sqlite3 CLI)
 * reads and writes it as before (§3.2).
 */
import { inRoleView } from '../access/roleView.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../store/idempotencyArgs.js';
import { ok } from '../result.js';
import type { Result } from '../result.js';
import { validateGroupHistory } from './structure.js';

export const GROUP_SCHEMA_SQL = `
-- A46 K1: the group registry. The consolidation book is no workspace (§3.1 item 4).
CREATE TABLE IF NOT EXISTS group_def (
  group_id            TEXT NOT NULL PRIMARY KEY,
  name                TEXT NOT NULL,
  currency            TEXT NOT NULL DEFAULT 'CHF',
  parent_company_id   TEXT NOT NULL,
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_member (
  group_id             TEXT NOT NULL,
  company_workspace_id TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('instance','file')),
  added_by             TEXT NOT NULL,
  added_at             TEXT NOT NULL,
  PRIMARY KEY (group_id, company_workspace_id)
);

CREATE TABLE IF NOT EXISTS group_history (
  group_id             TEXT NOT NULL,
  seq                  INTEGER NOT NULL,
  company_workspace_id TEXT NOT NULL,
  holder_company_id    TEXT NOT NULL,
  valid_from           TEXT NOT NULL,
  valid_to             TEXT,
  capital_share_bp     INTEGER CHECK (capital_share_bp IS NULL OR (capital_share_bp BETWEEN 0 AND 10000)),
  voting_share_bp      INTEGER CHECK (voting_share_bp IS NULL OR (voting_share_bp BETWEEN 0 AND 10000)),
  method               TEXT NOT NULL CHECK (method IN ('full','excluded','proportional','equity')),
  tax_rate_bp          INTEGER,
  set_by               TEXT NOT NULL,
  at                   TEXT NOT NULL,
  PRIMARY KEY (group_id, seq)
);

CREATE TRIGGER IF NOT EXISTS group_history_no_update
BEFORE UPDATE ON group_history
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS group_history_no_delete
BEFORE DELETE ON group_history
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS group_grant (
  group_id    TEXT NOT NULL,
  seat        TEXT NOT NULL,
  right_name  TEXT NOT NULL CHECK (right_name IN ('group.view','group.managers')),
  granted_by  TEXT NOT NULL,
  at          TEXT NOT NULL,
  audit_seq   INTEGER,
  PRIMARY KEY (group_id, seat, right_name)
);

CREATE TABLE IF NOT EXISTS group_setting (
  group_id    TEXT NOT NULL,
  key         TEXT NOT NULL,
  value_json  TEXT NOT NULL,
  set_by      TEXT NOT NULL,
  at          TEXT NOT NULL,
  audit_seq   INTEGER,
  PRIMARY KEY (group_id, key)
);

CREATE TABLE IF NOT EXISTS group_audit (
  id              TEXT NOT NULL PRIMARY KEY,
  group_id        TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  at              TEXT NOT NULL,
  actor           TEXT NOT NULL,
  verb            TEXT NOT NULL,
  args_digest     TEXT NOT NULL,
  companies_read  INTEGER NOT NULL,
  outcome         TEXT NOT NULL,
  prev_hash       TEXT NOT NULL,
  row_hash        TEXT NOT NULL,
  UNIQUE (group_id, seq)
);

CREATE TRIGGER IF NOT EXISTS group_audit_no_update
BEFORE UPDATE ON group_audit
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS group_audit_no_delete
BEFORE DELETE ON group_audit
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

-- A46 K2 (§4.0 «K2 tables»): versioned by seq per business key, append-only, the version in force the highest seq.
CREATE TABLE IF NOT EXISTS group_account (
  group_id          TEXT NOT NULL,
  number            TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  name_de           TEXT NOT NULL,
  name_fr           TEXT,
  name_it           TEXT,
  name_en           TEXT,
  type              TEXT NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  section           TEXT NOT NULL,
  ic_role           TEXT CHECK (ic_role IS NULL OR ic_role IN ('receivable','payable','income','expense')),
  translation_type  TEXT NOT NULL,
  role              TEXT,
  archived          INTEGER NOT NULL DEFAULT 0,
  set_by            TEXT NOT NULL,
  at                TEXT NOT NULL,
  PRIMARY KEY (group_id, number, seq)
);

CREATE TRIGGER IF NOT EXISTS group_account_no_update
BEFORE UPDATE ON group_account
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS group_account_no_delete
BEFORE DELETE ON group_account
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS account_mapping (
  group_id              TEXT NOT NULL,
  company_workspace_id  TEXT NOT NULL,
  account_number        TEXT NOT NULL,
  valid_from            TEXT NOT NULL,
  seq                   INTEGER NOT NULL,
  group_account_number  TEXT,
  excluded              INTEGER NOT NULL DEFAULT 0,
  set_by                TEXT NOT NULL,
  at                    TEXT NOT NULL,
  PRIMARY KEY (group_id, company_workspace_id, account_number, valid_from, seq)
);

CREATE TRIGGER IF NOT EXISTS account_mapping_no_update
BEFORE UPDATE ON account_mapping
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS account_mapping_no_delete
BEFORE DELETE ON account_mapping
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS ic_partner (
  group_id                 TEXT NOT NULL,
  company_workspace_id     TEXT NOT NULL,
  partner_company_id       TEXT NOT NULL,
  seq                      INTEGER NOT NULL,
  contact_id               TEXT,
  default_expense_account  TEXT,
  set_by                   TEXT NOT NULL,
  at                       TEXT NOT NULL,
  PRIMARY KEY (group_id, company_workspace_id, partner_company_id, seq),
  CHECK (company_workspace_id <> partner_company_id)
);

CREATE TRIGGER IF NOT EXISTS ic_partner_no_update
BEFORE UPDATE ON ic_partner
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS ic_partner_no_delete
BEFORE DELETE ON ic_partner
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS group_rate (
  group_id        TEXT NOT NULL,
  base_currency   TEXT NOT NULL,
  quote_currency  TEXT NOT NULL,
  as_of           TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  period          TEXT NOT NULL CHECK (period IN ('day','month')),
  rate            TEXT NOT NULL,
  rate_scaled     INTEGER NOT NULL,
  set_by          TEXT NOT NULL,
  at              TEXT NOT NULL,
  PRIMARY KEY (group_id, base_currency, quote_currency, as_of, seq)
);

CREATE TRIGGER IF NOT EXISTS group_rate_no_update
BEFORE UPDATE ON group_rate
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS group_rate_no_delete
BEFORE DELETE ON group_rate
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS group_idempotency (
  group_id    TEXT NOT NULL,
  verb        TEXT NOT NULL,
  caller_key  TEXT NOT NULL,
  args_hash   TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (group_id, verb, caller_key)
);
`;

export interface GroupRow {
  groupId: string;
  name: string;
  currency: string;
  parentCompanyId: string;
  createdBy: string;
  createdAt: string;
}

export interface MemberRow {
  companyWorkspaceId: string;
  kind: 'instance' | 'file';
}

export interface HistoryRow {
  seq: number;
  companyWorkspaceId: string;
  holderCompanyId: string;
  validFrom: string;
  validTo: string | null;
  capitalShareBp: number | null;
  votingShareBp: number | null;
  method: string;
  taxRateBp: number | null;
  setBy: string;
  at: string;
}

export interface GroupAuditInput {
  id: string;
  at: string;
  actor: string;
  verb: string;
  argsDigest: string;
  companiesRead: number;
  outcome: string;
}

/** A46 K2: one version of a Konzern account (`group_account`). The version in force is the highest seq per number. */
export interface GroupAccountRow {
  number: string;
  seq: number;
  nameDe: string;
  nameFr: string | null;
  nameIt: string | null;
  nameEn: string | null;
  type: string;
  section: string;
  icRole: string | null;
  translationType: string;
  role: string | null;
  archived: boolean;
  setBy: string;
  at: string;
}

/** A46 K2: one version of a company account's mapping (`account_mapping`). */
export interface MappingRow {
  companyWorkspaceId: string;
  accountNumber: string;
  validFrom: string;
  seq: number;
  groupAccountNumber: string | null;
  excluded: boolean;
  setBy: string;
  at: string;
}

/** A46 K2: one version of a company's partner row (`ic_partner`). */
export interface PartnerRow {
  companyWorkspaceId: string;
  partnerCompanyId: string;
  seq: number;
  contactId: string | null;
  defaultExpenseAccount: string | null;
  setBy: string;
  at: string;
}

/** A46 K2: one version of a group rate (`group_rate`). */
export interface GroupRateRow {
  baseCurrency: string;
  quoteCurrency: string;
  asOf: string;
  seq: number;
  period: 'day' | 'month';
  rate: string;
  rateScaled: number;
  setBy: string;
  at: string;
}

/** A46 K2: a group key's stored value (`group_setting`), with the `group_audit.seq` of the call that wrote it. */
export interface GroupSettingRow {
  key: string;
  valueJson: string;
  setBy: string;
  at: string;
  auditSeq: number | null;
}

/** A46 K2 (§3.4): a grant row, with the `group_audit.seq` of the call that wrote it (NULL: the bootstrap or a hand). */
export interface GrantRow {
  seat: string;
  right: string;
  grantedBy: string;
  at: string;
  auditSeq: number | null;
}

export interface IdempotencyHit {
  groupId: string;
  argsHash: string;
  answerJson: string;
}

/** The port a group verb holds (`GroupCtx.port`). Every function names `GROUP_TABLES` only. */
export interface GroupPort {
  groupById(groupId: string): GroupRow | undefined;
  /**
   * The dated rows of `company` in every OTHER group (all groups when `groupId` is null), keyed by group, so
   * the caller can ask whether it is a member elsewhere on a date. A company is in at most one group on any
   * date; one that left a group may join another from the day after (critic K1 LOW-2, 19.12.2026).
   */
  companyHistoryOutside(company: string, groupId: string | null): Map<string, HistoryRow[]>;
  insertGroup(row: GroupRow): void;
  memberRows(groupId: string): MemberRow[];
  insertMember(groupId: string, company: string, kind: 'instance' | 'file', by: string, at: string): void;
  history(groupId: string): HistoryRow[];
  /**
   * THE only write of `group_history` (critic K1 r4, 19.12.2026). Judges the group's full history with
   * `rows` applied by `validateGroupHistory` (`structure.ts`) and writes the rows only when it holds; a
   * refusal is returned and nothing is written. Every group write (the bootstrap, `group_member_set`, any
   * later verb) appends here, so none can skip the judge.
   */
  appendHistory(groupId: string, parentCompanyId: string, rows: readonly Omit<HistoryRow, 'seq'>[]): Result<{ rows: HistoryRow[] }>;
  hasGrant(groupId: string, seat: string, right: string): boolean;
  insertGrant(groupId: string, seat: string, right: string, by: string, at: string): void;
  idempotencyHit(groupId: string | null, verb: string, key: string): IdempotencyHit | undefined;
  insertIdempotency(groupId: string, verb: string, key: string, argsHash: string, answerJson: string, at: string): void;
  /** Appends the group's next audit row and answers its seq. */
  appendAudit(groupId: string, row: GroupAuditInput): number;
  /** A46 K2 (§3.4, N5): the seq the group's next audit row will take (the head plus one), read inside the write lock. */
  nextAuditSeq(groupId: string): number;
  grantRow(groupId: string, seat: string, right: string): GrantRow | undefined;
  grants(groupId: string): GrantRow[];
  /** Insert or rewrite one grant row with the seq of the call that writes it (a re-grant takes the new seq). */
  writeGrant(groupId: string, seat: string, right: string, by: string, at: string, auditSeq: number): void;
  /** Delete one grant row; answers whether a row was there. */
  deleteGrant(groupId: string, seat: string, right: string): boolean;
  setting(groupId: string, key: string): GroupSettingRow | undefined;
  writeSetting(groupId: string, key: string, valueJson: string, by: string, at: string, auditSeq: number): void;
  /** Every version of every Konzern account of the group, by number then seq. */
  groupAccounts(groupId: string): GroupAccountRow[];
  /** Append the next version of one Konzern account; answers its seq. */
  insertGroupAccount(groupId: string, row: Omit<GroupAccountRow, 'seq'>): number;
  /** Every mapping version of the group, by company, account, valid-from, seq. */
  mappings(groupId: string): MappingRow[];
  insertMapping(groupId: string, row: Omit<MappingRow, 'seq'>): number;
  partners(groupId: string): PartnerRow[];
  insertPartner(groupId: string, row: Omit<PartnerRow, 'seq'>): number;
  rates(groupId: string): GroupRateRow[];
  insertRate(groupId: string, row: Omit<GroupRateRow, 'seq'>): number;
}

interface HistoryDbRow {
  seq: number;
  company_workspace_id: string;
  holder_company_id: string;
  valid_from: string;
  valid_to: string | null;
  capital_share_bp: number | null;
  voting_share_bp: number | null;
  method: string;
  tax_rate_bp: number | null;
  set_by: string;
  at: string;
}

function historyOf(r: HistoryDbRow): HistoryRow {
  return {
    seq: r.seq,
    companyWorkspaceId: r.company_workspace_id,
    holderCompanyId: r.holder_company_id,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    capitalShareBp: r.capital_share_bp,
    votingShareBp: r.voting_share_bp,
    method: r.method,
    taxRateBp: r.tax_rate_bp,
    setBy: r.set_by,
    at: r.at,
  };
}

interface GrantDbRow {
  seat: string;
  right_name: string;
  granted_by: string;
  at: string;
  audit_seq: number | null;
}

function grantOf(r: GrantDbRow): GrantRow {
  return { seat: r.seat, right: r.right_name, grantedBy: r.granted_by, at: r.at, auditSeq: r.audit_seq };
}

interface GroupAccountDbRow {
  number: string;
  seq: number;
  name_de: string;
  name_fr: string | null;
  name_it: string | null;
  name_en: string | null;
  type: string;
  section: string;
  ic_role: string | null;
  translation_type: string;
  role: string | null;
  archived: number;
  set_by: string;
  at: string;
}

/** The hash of one `group_audit` row, chained per group as `audit_log` is per workspace. */
function auditHash(prevHash: string, row: Record<string, unknown>): string {
  return createHash('sha256').update(prevHash).update('\u0000').update(canonicalJson(row)).digest('hex');
}

/** Bind the port to one store. Called by `src/api/group-actions.ts` and nowhere else. */
export function bindPort(store: SqliteStore): GroupPort {
  const db = store.db;
  const port: GroupPort = {
    groupById(groupId) {
      const r = db
        .prepare('SELECT group_id, name, currency, parent_company_id, created_by, created_at FROM group_def WHERE group_id = ?')
        .get(groupId) as
        | { group_id: string; name: string; currency: string; parent_company_id: string; created_by: string; created_at: string }
        | undefined;
      return r === undefined
        ? undefined
        : { groupId: r.group_id, name: r.name, currency: r.currency, parentCompanyId: r.parent_company_id, createdBy: r.created_by, createdAt: r.created_at };
    },
    companyHistoryOutside(company, groupId) {
      const rows = db
        .prepare(
          `SELECT group_id, seq, company_workspace_id, holder_company_id, valid_from, valid_to, capital_share_bp, voting_share_bp,
                  method, tax_rate_bp, set_by, at
             FROM group_history WHERE company_workspace_id = ? AND group_id <> ? ORDER BY group_id, seq`,
        )
        .all(company, groupId ?? '') as (HistoryDbRow & { group_id: string })[];
      const byGroup = new Map<string, HistoryRow[]>();
      for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), historyOf(r)]);
      return byGroup;
    },
    insertGroup(row) {
      db.prepare(
        'INSERT INTO group_def (group_id, name, currency, parent_company_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(row.groupId, row.name, row.currency, row.parentCompanyId, row.createdBy, row.createdAt);
    },
    memberRows(groupId) {
      const rows = db
        .prepare('SELECT company_workspace_id, kind FROM group_member WHERE group_id = ? ORDER BY company_workspace_id')
        .all(groupId) as { company_workspace_id: string; kind: 'instance' | 'file' }[];
      return rows.map((r) => ({ companyWorkspaceId: r.company_workspace_id, kind: r.kind }));
    },
    insertMember(groupId, company, kind, by, at) {
      db.prepare('INSERT INTO group_member (group_id, company_workspace_id, kind, added_by, added_at) VALUES (?, ?, ?, ?, ?)').run(
        groupId,
        company,
        kind,
        by,
        at,
      );
    },
    history(groupId) {
      const rows = db
        .prepare(
          `SELECT seq, company_workspace_id, holder_company_id, valid_from, valid_to, capital_share_bp, voting_share_bp,
                  method, tax_rate_bp, set_by, at
             FROM group_history WHERE group_id = ? ORDER BY seq`,
        )
        .all(groupId) as HistoryDbRow[];
      return rows.map(historyOf);
    },
    appendHistory(groupId, parentCompanyId, rows) {
      const history = port.history(groupId);
      const first = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM group_history WHERE group_id = ?').get(groupId) as { n: number }).n;
      const proposed: HistoryRow[] = rows.map((row, i) => ({ seq: first + i, ...row }));
      const refused = validateGroupHistory([...history, ...proposed], parentCompanyId, (company) => port.companyHistoryOutside(company, groupId).values());
      if (refused !== undefined) return refused;
      const insert = db.prepare(
        `INSERT INTO group_history (group_id, seq, company_workspace_id, holder_company_id, valid_from, valid_to,
                                    capital_share_bp, voting_share_bp, method, tax_rate_bp, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of proposed) {
        insert.run(
          groupId,
          row.seq,
          row.companyWorkspaceId,
          row.holderCompanyId,
          row.validFrom,
          row.validTo,
          row.capitalShareBp,
          row.votingShareBp,
          row.method,
          row.taxRateBp,
          row.setBy,
          row.at,
        );
      }
      return ok({ rows: proposed });
    },
    hasGrant(groupId, seat, right) {
      if (inRoleView(seat)) return false;
      return (
        db.prepare('SELECT 1 AS p FROM group_grant WHERE group_id = ? AND seat = ? AND right_name = ?').get(groupId, seat, right) !==
        undefined
      );
    },
    insertGrant(groupId, seat, right, by, at) {
      db.prepare(
        'INSERT INTO group_grant (group_id, seat, right_name, granted_by, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (group_id, seat, right_name) DO NOTHING',
      ).run(groupId, seat, right, by, at);
    },
    idempotencyHit(groupId, verb, key) {
      const r = (
        groupId === null
          ? db.prepare('SELECT group_id, args_hash, answer_json FROM group_idempotency WHERE verb = ? AND caller_key = ? LIMIT 1').get(verb, key)
          : db
              .prepare('SELECT group_id, args_hash, answer_json FROM group_idempotency WHERE group_id = ? AND verb = ? AND caller_key = ?')
              .get(groupId, verb, key)
      ) as { group_id: string; args_hash: string; answer_json: string } | undefined;
      return r === undefined ? undefined : { groupId: r.group_id, argsHash: r.args_hash, answerJson: r.answer_json };
    },
    insertIdempotency(groupId, verb, key, argsHash, answerJson, at) {
      db.prepare(
        'INSERT INTO group_idempotency (group_id, verb, caller_key, args_hash, answer_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(groupId, verb, key, argsHash, answerJson, at);
    },
    appendAudit(groupId, row) {
      const head = db.prepare('SELECT seq, row_hash FROM group_audit WHERE group_id = ? ORDER BY seq DESC LIMIT 1').get(groupId) as
        | { seq: number; row_hash: string }
        | undefined;
      const seq = (head?.seq ?? 0) + 1;
      const prevHash = head?.row_hash ?? '';
      const content = { ...row, groupId, seq };
      db.prepare(
        `INSERT INTO group_audit (id, group_id, seq, at, actor, verb, args_digest, companies_read, outcome, prev_hash, row_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(row.id, groupId, seq, row.at, row.actor, row.verb, row.argsDigest, row.companiesRead, row.outcome, prevHash, auditHash(prevHash, content));
      return seq;
    },
    nextAuditSeq(groupId) {
      return (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM group_audit WHERE group_id = ?').get(groupId) as { n: number }).n;
    },
    grantRow(groupId, seat, right) {
      if (inRoleView(seat)) return undefined;
      const r = db
        .prepare('SELECT seat, right_name, granted_by, at, audit_seq FROM group_grant WHERE group_id = ? AND seat = ? AND right_name = ?')
        .get(groupId, seat, right) as GrantDbRow | undefined;
      return r === undefined ? undefined : grantOf(r);
    },
    grants(groupId) {
      const rows = db
        .prepare('SELECT seat, right_name, granted_by, at, audit_seq FROM group_grant WHERE group_id = ? ORDER BY seat, right_name')
        .all(groupId) as GrantDbRow[];
      return rows.map(grantOf);
    },
    writeGrant(groupId, seat, right, by, at, auditSeq) {
      db.prepare(
        `INSERT INTO group_grant (group_id, seat, right_name, granted_by, at, audit_seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (group_id, seat, right_name) DO UPDATE SET granted_by = excluded.granted_by, at = excluded.at, audit_seq = excluded.audit_seq`,
      ).run(groupId, seat, right, by, at, auditSeq);
    },
    deleteGrant(groupId, seat, right) {
      return db.prepare('DELETE FROM group_grant WHERE group_id = ? AND seat = ? AND right_name = ?').run(groupId, seat, right).changes > 0;
    },
    setting(groupId, key) {
      const r = db
        .prepare('SELECT key, value_json, set_by, at, audit_seq FROM group_setting WHERE group_id = ? AND key = ?')
        .get(groupId, key) as { key: string; value_json: string; set_by: string; at: string; audit_seq: number | null } | undefined;
      return r === undefined ? undefined : { key: r.key, valueJson: r.value_json, setBy: r.set_by, at: r.at, auditSeq: r.audit_seq };
    },
    writeSetting(groupId, key, valueJson, by, at, auditSeq) {
      db.prepare(
        `INSERT INTO group_setting (group_id, key, value_json, set_by, at, audit_seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (group_id, key) DO UPDATE SET value_json = excluded.value_json, set_by = excluded.set_by, at = excluded.at, audit_seq = excluded.audit_seq`,
      ).run(groupId, key, valueJson, by, at, auditSeq);
    },
    groupAccounts(groupId) {
      const rows = db
        .prepare(
          `SELECT number, seq, name_de, name_fr, name_it, name_en, type, section, ic_role, translation_type, role, archived, set_by, at
             FROM group_account WHERE group_id = ? ORDER BY number, seq`,
        )
        .all(groupId) as GroupAccountDbRow[];
      return rows.map((r) => ({
        number: r.number,
        seq: r.seq,
        nameDe: r.name_de,
        nameFr: r.name_fr,
        nameIt: r.name_it,
        nameEn: r.name_en,
        type: r.type,
        section: r.section,
        icRole: r.ic_role,
        translationType: r.translation_type,
        role: r.role,
        archived: r.archived === 1,
        setBy: r.set_by,
        at: r.at,
      }));
    },
    insertGroupAccount(groupId, row) {
      const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM group_account WHERE group_id = ? AND number = ?').get(groupId, row.number) as { n: number }).n;
      db.prepare(
        `INSERT INTO group_account (group_id, number, seq, name_de, name_fr, name_it, name_en, type, section, ic_role, translation_type, role, archived, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        groupId,
        row.number,
        seq,
        row.nameDe,
        row.nameFr,
        row.nameIt,
        row.nameEn,
        row.type,
        row.section,
        row.icRole,
        row.translationType,
        row.role,
        row.archived ? 1 : 0,
        row.setBy,
        row.at,
      );
      return seq;
    },
    mappings(groupId) {
      const rows = db
        .prepare(
          `SELECT company_workspace_id, account_number, valid_from, seq, group_account_number, excluded, set_by, at
             FROM account_mapping WHERE group_id = ? ORDER BY company_workspace_id, account_number, valid_from, seq`,
        )
        .all(groupId) as {
        company_workspace_id: string;
        account_number: string;
        valid_from: string;
        seq: number;
        group_account_number: string | null;
        excluded: number;
        set_by: string;
        at: string;
      }[];
      return rows.map((r) => ({
        companyWorkspaceId: r.company_workspace_id,
        accountNumber: r.account_number,
        validFrom: r.valid_from,
        seq: r.seq,
        groupAccountNumber: r.group_account_number,
        excluded: r.excluded === 1,
        setBy: r.set_by,
        at: r.at,
      }));
    },
    insertMapping(groupId, row) {
      const seq = (
        db
          .prepare(
            'SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM account_mapping WHERE group_id = ? AND company_workspace_id = ? AND account_number = ? AND valid_from = ?',
          )
          .get(groupId, row.companyWorkspaceId, row.accountNumber, row.validFrom) as { n: number }
      ).n;
      db.prepare(
        `INSERT INTO account_mapping (group_id, company_workspace_id, account_number, valid_from, seq, group_account_number, excluded, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(groupId, row.companyWorkspaceId, row.accountNumber, row.validFrom, seq, row.groupAccountNumber, row.excluded ? 1 : 0, row.setBy, row.at);
      return seq;
    },
    partners(groupId) {
      const rows = db
        .prepare(
          `SELECT company_workspace_id, partner_company_id, seq, contact_id, default_expense_account, set_by, at
             FROM ic_partner WHERE group_id = ? ORDER BY company_workspace_id, partner_company_id, seq`,
        )
        .all(groupId) as {
        company_workspace_id: string;
        partner_company_id: string;
        seq: number;
        contact_id: string | null;
        default_expense_account: string | null;
        set_by: string;
        at: string;
      }[];
      return rows.map((r) => ({
        companyWorkspaceId: r.company_workspace_id,
        partnerCompanyId: r.partner_company_id,
        seq: r.seq,
        contactId: r.contact_id,
        defaultExpenseAccount: r.default_expense_account,
        setBy: r.set_by,
        at: r.at,
      }));
    },
    insertPartner(groupId, row) {
      const seq = (
        db
          .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ic_partner WHERE group_id = ? AND company_workspace_id = ? AND partner_company_id = ?')
          .get(groupId, row.companyWorkspaceId, row.partnerCompanyId) as { n: number }
      ).n;
      db.prepare(
        `INSERT INTO ic_partner (group_id, company_workspace_id, partner_company_id, seq, contact_id, default_expense_account, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(groupId, row.companyWorkspaceId, row.partnerCompanyId, seq, row.contactId, row.defaultExpenseAccount, row.setBy, row.at);
      return seq;
    },
    rates(groupId) {
      const rows = db
        .prepare(
          `SELECT base_currency, quote_currency, as_of, seq, period, rate, rate_scaled, set_by, at
             FROM group_rate WHERE group_id = ? ORDER BY base_currency, quote_currency, as_of, seq`,
        )
        .all(groupId) as {
        base_currency: string;
        quote_currency: string;
        as_of: string;
        seq: number;
        period: 'day' | 'month';
        rate: string;
        rate_scaled: number;
        set_by: string;
        at: string;
      }[];
      return rows.map((r) => ({
        baseCurrency: r.base_currency,
        quoteCurrency: r.quote_currency,
        asOf: r.as_of,
        seq: r.seq,
        period: r.period,
        rate: r.rate,
        rateScaled: r.rate_scaled,
        setBy: r.set_by,
        at: r.at,
      }));
    },
    insertRate(groupId, row) {
      const seq = (
        db
          .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM group_rate WHERE group_id = ? AND base_currency = ? AND quote_currency = ? AND as_of = ?')
          .get(groupId, row.baseCurrency, row.quoteCurrency, row.asOf) as { n: number }
      ).n;
      db.prepare(
        `INSERT INTO group_rate (group_id, base_currency, quote_currency, as_of, seq, period, rate, rate_scaled, set_by, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(groupId, row.baseCurrency, row.quoteCurrency, row.asOf, seq, row.period, row.rate, row.rateScaled, row.setBy, row.at);
      return seq;
    },
  };
  return port;
}
