/**
 * Q05 (D242), the payroll reports and import verbs (four writes, two reads), defined here and spread into `ACTIONS` as
 * ONE line (the `payrollActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * None of them posts: the mappings shape what `wage_journal_post` reads (its preview still shows every line), the year
 * is a read model over the ledger, the declared AHV wage is an append-only figure a check compares against, and the
 * bexio import creates employees through E02's own upsert. Every write carries `idempotencyKey`.
 *
 * The helpers arrive as a parameter rather than an import, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import {
  savePayrollMapping,
  archivePayrollMapping,
  listPayrollMappings,
  validatePayrollMappingSave,
} from '../core/payroll/mappings.js';
import { payrollYear, setAhvDeclared, validateAhvDeclared } from '../core/payroll/reports.js';
import { importBexioEmployees, validateBexioImport } from '../core/payroll/bexioEmployees.js';

export interface PayrollReportActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const OBJ = { type: 'object' } as const;

/** The Q05 verbs, in append order. */
export function payrollReportActions(h: PayrollReportActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;
  const NUM = { type: 'number' } as const;
  return [
    withPrevalidate(ctxAction(
      'payroll_mapping_save',
      'write:reversible:internal',
      "Save a column mapping for a payroll provider's wage file (Q05, lo-imp-saved-mapping): name (unique among live mappings, else mapping_name_taken), optional provider, and columnMap from canonical column to the provider's header. Canonical columns: account_number, debit and credit (francs) or debit_rappen and credit_rappen (whole Rappen), never both pairs, cost_center, description, date, project, wage_month, currency; an unknown key or two columns on one header is invalid_input. With mappingId it replaces that mapping's name, provider and columns (not_found when unknown, mapping_archived when archived). wage_journal_post resolves a mappingId to these columns; an explicit columnMap on the posting wins key by key. Posts nothing: the wage journal preview still shows every line. Requires post. Idempotent under idempotencyKey.",
      ctxSchema({ mappingId: STR, name: STR, provider: STR, columnMap: OBJ, idempotencyKey: STR }, ['name', 'columnMap', 'idempotencyKey']),
      (ctx, input) => savePayrollMapping(ctx, as(input)),
    ), (_ctx, input) => validatePayrollMappingSave(input)),
    ctxAction(
      'payroll_mapping_archive',
      'write:correctable:internal',
      'Archive a saved payroll column mapping (Q05): it leaves list_payroll_mappings and can no longer be resolved by wage_journal_post (mapping_archived); the row stays, so a posting that names it keeps its provenance. not_found for an unknown or foreign id. Requires post. Idempotent under idempotencyKey.',
      ctxSchema({ mappingId: STR, idempotencyKey: STR }, ['mappingId', 'idempotencyKey']),
      (ctx, input) => archivePayrollMapping(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_mappings',
      'read',
      'The saved payroll column mappings of this workspace (Q05), by name: mappingId, name, provider, columnMap (canonical column to provider header), archived, who and when. includeArchived lists archived ones too.',
      ctxSchema({ includeArchived: BOOL }),
      (ctx, input) => listPayrollMappings(ctx, as(input)),
    ),
    ctxAction(
      'payroll_year',
      'read',
      "The payroll year (Q05, lo-rep-year, lo-rep-headcount, lo-ye-recon): twelve months, each with the wage journal postings by run kind (regular, bonus, thirteenth, correction), how many stand and how many were reversed (wage_journal_reverse), the booked wage cost (net debit minus credit, base CHF, on the accounts of setting payroll.cost_accounts, default 5000-5999, of the journals that still stand), the postings themselves, and the headcount, summed employment percentage and full-time equivalents from the employees' start, end and percentage (setting payroll.headcount_basis: month_end, the default, or any_day; an archived person without an end date is not counted). recon compares the year's booked wage (every posted entry on the accounts of payroll.recon_accounts, default 5000-5099) with the newest AHV wage sum declared through payroll_ahv_declared_set: bookedRappen, declaredRappen, differenceRappen (null until declared) and the declaration history. A read: TILL computes no wage.",
      ctxSchema({ year: INT }, ['year']),
      (ctx, input) => payrollYear(ctx, as(input)),
    ),
    withPrevalidate(ctxAction(
      'payroll_ahv_declared_set',
      'write:correctable:internal',
      'Record the AHV wage sum the payroll declared for a year (Q05, lo-ye-recon), in integer Rappen, with an optional note. Append-only: a second declaration for the year is a new row and the newest is compared; the earlier ones stay in recon.history. Answers the reconciliation (booked wage on payroll.recon_accounts against the declared figure, and the difference). Not a posting: nothing reaches the ledger. Requires hr.manage. Idempotent under idempotencyKey.',
      ctxSchema({ year: INT, amountRappen: INT, note: STR, idempotencyKey: STR }, ['year', 'amountRappen', 'idempotencyKey']),
      (ctx, input) => setAhvDeclared(ctx, as(input)),
    ), (_ctx, input) => validateAhvDeclared(input)),
    withPrevalidate(ctxAction(
      'payroll_bexio_employees_import',
      'write:correctable:internal',
      "Take employees over from a bexio Lohn employee export (Q05, lo-imp-bexio), only while setting migration.bexio_payroll is on (else source_disabled). fileRef is a stored CSV (comma or semicolon) whose header carries bexio's payroll employee field names: first_name and last_name (required), ahv_number, personal_number, date_of_birth, email; columnMap renames any of them and may name starts_on, ends_on and employment_pct columns. startsOn (YYYY-MM-DD or DD.MM.YYYY) and employmentPct (1 to 100, at most two decimals, default 100) apply to rows without those columns; startsOn is required when no starts_on column is mapped. Without confirm it previews each row as create or skip (exists: a person with the same first name, last name and start date is already an employee; duplicate_in_file) and writes nothing. With confirm:true it creates each new person through E02's own employee upsert. The AHV number is taken only when the caller holds hr.sensitive; otherwise it is left out and the answer says so (ahvIncluded:false). Employees only, never wage history. Requires hr.manage. Idempotent under idempotencyKey, and a re-import creates nobody twice.",
      ctxSchema({ fileRef: STR, startsOn: STR, employmentPct: NUM, columnMap: OBJ, confirm: BOOL, idempotencyKey: STR }, ['fileRef', 'idempotencyKey']),
      (ctx, input) => importBexioEmployees(ctx, as(input)),
    ), (_ctx, input) => validateBexioImport(input)),
  ];
}
