/**
 * A00: WHO CHANGED THE COMPANY PROFILE, field by field (owner pick of 23.12.2026, profile C «Pro Kanal», tab «Änderungen»).
 *
 * One append-only row per changed field, written inside the transaction of the write it records. Every writer of the
 * profile goes through `withProfileHistory`: the fields are read before and after the write and compared, so a writer
 * cannot forget one and a write that changes nothing leaves no row. A value is kept as the profile answers it, the terms with
 * their rule as one («30 month_end_days», A00 §12); null means nothing was stored. The answer of a write names its `act`, the one its rows carry.
 *
 * §H-TENANT: every statement names `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../context.js';
import { approvingActionIds } from '../agent/approving.js';
import { ok, type Result } from '../result.js';

/**
 * `before_description` and `after_description`, what the profile said: a value here is the company's name, address or IBAN,
 * so the columns carry the names every masked copy redacts as free text (`core/landscape/sanitize.ts`).
 */
export const PROFILE_HISTORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS company_profile_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  -- The write this belongs to: the rows of one act carry one.
  act           TEXT NOT NULL,
  field         TEXT NOT NULL,
  before_description TEXT,
  after_description  TEXT,
  actor         TEXT NOT NULL,
  -- The Vorschlag whose approval wrote this, or NULL.
  vorschlag     TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS company_profile_change_by_workspace ON company_profile_change (workspace_id, at);
CREATE TRIGGER IF NOT EXISTS company_profile_change_no_update
  BEFORE UPDATE ON company_profile_change
  BEGIN SELECT RAISE(ABORT, 'company_profile_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS company_profile_change_no_delete
  BEFORE DELETE ON company_profile_change
  BEGIN SELECT RAISE(ABORT, 'company_profile_change is append-only'); END;
`;

/** The fields with a history, named as the verbs that write them name them (§H-ENUM, single point). */
export const PROFILE_FIELDS = [
  'name', 'legalForm', 'uid', 'mwstNo', 'defaultPaymentTermsDays', 'creditorName', 'iban',
  'street', 'buildingNo', 'zip', 'town', 'country', 'baseCurrency', 'fiscalYearStart', 'billerPid',
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export const ADDRESS_FIELDS = ['street', 'buildingNo', 'zip', 'town', 'country'] as const satisfies readonly ProfileField[];
export type ProfileValues = Record<ProfileField, string | null>;

export function profileValues(ctx: WorkspaceContext): ProfileValues {
  const w = ctx.store.db
    .prepare(
      `SELECT name, legal_form, uid, mwst_no, default_payment_terms_days, default_payment_terms_rule, creditor_name, creditor_iban, creditor_address,
              base_currency, fiscal_year_start,
              (SELECT biller_pid FROM ebill_config e WHERE e.workspace_id = workspace.id) AS biller_pid
         FROM workspace WHERE id = ?`,
    )
    .get(ctx.workspaceId) as Record<string, string | number | null> | undefined;
  const a = (typeof w?.creditor_address === 'string' ? JSON.parse(w.creditor_address) : {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
  return {
    name: text(w?.name), legalForm: text(w?.legal_form), uid: text(w?.uid), mwstNo: text(w?.mwst_no),
    defaultPaymentTermsDays: w?.default_payment_terms_days == null ? null : [w.default_payment_terms_days, w.default_payment_terms_rule ?? []].flat().join(' '), creditorName: text(w?.creditor_name), iban: text(w?.creditor_iban),
    street: text(a.street), buildingNo: text(a.buildingNo), zip: text(a.zip), town: text(a.town), country: text(a.country),
    baseCurrency: text(w?.base_currency), fiscalYearStart: text(w?.fiscal_year_start), billerPid: text(w?.biller_pid),
  };
}

/** Runs a write of the profile and records each field it changed, in one transaction. */
export function withProfileHistory(ctx: WorkspaceContext, write: () => Result): Result {
  return ctx.store.tx(() => {
    const before = profileValues(ctx);
    const answer = write();
    const after = profileValues(ctx);
    const vorschlag = approvingActionIds().find(
      (id) => ctx.store.db.prepare('SELECT 1 FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined,
    );
    const row = ctx.store.db.prepare(
      'INSERT INTO company_profile_change (id, workspace_id, act, field, before_description, after_description, actor, vorschlag, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    let act: string | null = null;
    for (const field of PROFILE_FIELDS) {
      if (before[field] === after[field]) continue;
      const id = ctx.ids.next('cpc');
      act ??= id;
      row.run(id, ctx.workspaceId, act, field, before[field], after[field], ctx.actor, vorschlag ?? null, ctx.clock.now());
    }
    return act === null || !answer.ok ? answer : ok({ ...answer, act });
  });
}

export interface ProfileChange {
  id: string;
  /** The write it belongs to; fields changed together share it. */
  act: string;
  field: ProfileField;
  before: string | null;
  after: string | null;
  actor: string;
  /** The seat that filed the Vorschlag this came from, or null when nobody else proposed it. */
  proposedBy: string | null;
  at: string;
}

/** The eBill id answers to the right that reads the eBill setup; everything else to the right that reads the profile. */
function hidden(ctx: WorkspaceContext): string {
  return ctx.capabilities.assert('read_sales').ok ? '' : " AND c.field <> 'billerPid'";
}

export function profileChangeCount(ctx: WorkspaceContext): number {
  return (ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM company_profile_change c WHERE c.workspace_id = ?${hidden(ctx)}`).get(ctx.workspaceId) as { n: number }).n;
}

/** The newest `limit` changes, newest first. */
export function profileChanges(ctx: WorkspaceContext, limit: number): ProfileChange[] {
  return ctx.store.db
    .prepare(
      `SELECT c.id, c.act, c.field, c.before_description AS before, c.after_description AS after, c.actor, a.actor AS proposedBy, c.at
         FROM company_profile_change c
         LEFT JOIN agent_action a ON a.workspace_id = c.workspace_id AND a.id = c.vorschlag
        WHERE c.workspace_id = ?${hidden(ctx)}
        ORDER BY c.rowid DESC LIMIT ?`,
    )
    .all(ctx.workspaceId, limit) as ProfileChange[];
}
