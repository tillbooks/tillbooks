/**
 * S2 (ERP-ERRORS-2312): THE ONE WRITER of the company's own facts on the `workspace` row, with their trace.
 *
 * Every verb that changes who the company is or how it accounts (`set_creditor_profile`, `update_company_profile`,
 * `set_fiscal_config`, `set_vat_method`, `vat_configure`, the bootstrap's MWST number) writes through
 * `writeCompanyFacts`. A changed IBAN sends the customers' money elsewhere, so each value that really moved appends one
 * row to the configuration ledger (`config_change`, append-only, G24 US-G24.3): who, when, the old and the new value.
 * All rows of one call share a change set, and one line goes on the hash-chained audit trail.
 *
 * - The change and its trace are ONE transaction: no row, no change.
 * - A call that changes nothing writes nothing, so a replay (these verbs assert an absolute state) leaves no row.
 * - §H-TENANT: the read, the write and the rows all name `ctx.workspaceId`.
 *
 * The rows live in the area `settings` (the ledger's table admits no other for it) under the path `company.<field>`,
 * the field as `get_company_profile` names it. `config_revert` restores none of them: it names the verb that sets the
 * fact (`companyWayBack`), for a person to set the old value with; a first IBAN can be replaced and not cleared. A masked copy masks the values
 * of name, payee name and address, IBAN, UID and MWST number (`landscape/sanitize.ts`).
 *
 * `test/customization/config-ledger-census.test.mjs` counts the statements that name `workspace` literally as the table they
 * write, quoted or not, so a new one of that kind past this writer fails there. The others it lists change no fact of an
 * existing book: a restore, for one, fills a newly minted one, and the rows of this ledger travel with it.
 *
 * It does not see a statement whose table name is computed at run time, the way a copy is masked
 * (`landscape/sanitize.ts`, `landscape/maskShape.ts`) and a backup file is written (`data/portability.ts`).
 */

import { knowsAnotherIban, tellOwnersOfOwnIban } from '../banking/ownIbanNotice.js';
import type { WorkspaceContext } from '../context.js';
import { normalizeIban } from './iban.js';
import { inOneChangeSet, recordConfigChange } from '../customization/package/ledger.js';

/** Each column of the company's own facts: its name in the profile and the verb that sets it (§H-ENUM, single point). */
const COMPANY_FACTS = {
  name: { field: 'name', verb: 'update_company_profile' },
  legal_form: { field: 'legalForm', verb: 'update_company_profile' },
  uid: { field: 'uid', verb: 'update_company_profile' },
  mwst_no: { field: 'mwstNo', verb: 'update_company_profile' },
  default_payment_terms_days: { field: 'defaultPaymentTermsDays', verb: 'update_company_profile' },
  default_payment_terms_rule: { field: 'defaultPaymentTermsRule', verb: 'update_company_profile' },
  creditor_name: { field: 'creditorName', verb: 'set_creditor_profile' },
  creditor_address: { field: 'creditorAddress', verb: 'set_creditor_profile' },
  creditor_iban: { field: 'creditorIban', verb: 'set_creditor_profile' },
  base_currency: { field: 'baseCurrency', verb: 'set_fiscal_config' },
  fiscal_year_start: { field: 'fiscalYearStart', verb: 'set_fiscal_config' },
  vat_method: { field: 'vatMethod', verb: 'vat_configure' },
  vat_accounting: { field: 'vatAccounting', verb: 'vat_configure' },
  vat_registered: { field: 'vatRegistered', verb: 'vat_configure' },
} as const;

type CompanyColumn = keyof typeof COMPANY_FACTS;
export type CompanyFacts = Partial<Record<CompanyColumn, string | number | null>>;

export const COMPANY_OBJECT_PREFIX = 'company.';

/** The verb that sets the fact a ledger path names, or null when the path names none. */
export function companyWayBack(object: string): readonly string[] | null {
  if (!object.startsWith(COMPANY_OBJECT_PREFIX)) return null;
  const field = object.slice(COMPANY_OBJECT_PREFIX.length);
  const fact = Object.values(COMPANY_FACTS).find((f) => f.field === field);
  return fact === undefined ? null : [fact.verb];
}

/** An object's keys in one order, so the same address typed in another order is the same address. */
function canonical(json: string): string {
  try {
    const v: unknown = JSON.parse(json);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return json;
    return JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  } catch {
    return json;
  }
}

/** A stored value as the ledger keeps it: the address as its object, the registration as a boolean, null for nothing. */
function traced(column: CompanyColumn, value: string | number | null): string | null {
  if (value === null) return null;
  if (column === 'creditor_address') return canonical(String(value));
  if (column === 'vat_registered') return JSON.stringify(value === 1);
  return JSON.stringify(value);
}

/** Write the given facts on this workspace's row and trace each one that changed. */
export function writeCompanyFacts(ctx: WorkspaceContext, facts: CompanyFacts): void {
  const columns = Object.keys(facts) as CompanyColumn[];
  if (columns.length === 0) return;
  ctx.store.tx(() => {
    const row = ctx.store.db.prepare(`SELECT ${columns.join(', ')} FROM workspace WHERE id = ?`).get(ctx.workspaceId) as
      | Record<CompanyColumn, string | number | null>
      | undefined;
    if (row === undefined) return;
    const moved = columns
      .map((column) => ({ column, before: traced(column, row[column]), after: traced(column, facts[column] ?? null) }))
      .filter((c) => c.before !== c.after);
    if (moved.length === 0) return;
    const iban = moved.some((c) => c.column === 'creditor_iban') ? facts.creditor_iban : undefined;
    const former = row.creditor_iban;
    // US-A19.9, before the row is written: a replaced IBAN, or a first one the Bankkonten do not know. Other spacing is no change.
    const redirects =
      typeof iban === 'string' && (typeof former === 'string' ? normalizeIban(former) !== normalizeIban(iban) : knowsAnotherIban(ctx, iban));
    ctx.store.db
      .prepare(`UPDATE workspace SET ${moved.map((c) => `${c.column} = ?`).join(', ')} WHERE id = ?`)
      .run(...moved.map((c) => facts[c.column] ?? null), ctx.workspaceId);
    inOneChangeSet(ctx, () => {
      for (const { column, before, after } of moved) {
        const { id } = recordConfigChange(ctx, { area: 'settings', object: `${COMPANY_OBJECT_PREFIX}${COMPANY_FACTS[column].field}`, op: after === null ? 'reset' : 'set', before, after });
        if (column === 'creditor_iban' && redirects) tellOwnersOfOwnIban(ctx, { kind: 'company', traceId: id });
      }
    });
    ctx.audit.record({ entityKind: 'workspace', entityId: ctx.workspaceId, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
  });
}
