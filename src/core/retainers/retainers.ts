/**
 * B04, retainers & mandates: the agreement half (create / update / close / list). The money-touching
 * generation half lives in `draws.ts`; this file mints and governs the `retainer` row and never posts
 * (P3). Disjoint from B01's `time/` and B02's `billing/`: B04 consumes B01's approved time and B02's
 * round-once pricing, it does not fork either.
 *
 * §H-TENANT: every read and write scopes to `ctx.workspaceId`; a foreign contact/project/retainer id
 * resolves to nothing, so a cross-tenant caller can neither read nor mutate another book's mandate.
 *
 * §H-IDEMPOTENT: every write takes an idempotency key and keeps all state-dependent work inside the
 * `run` closure (the B00/B01 shape), so a replayed key answers the stored result.
 *
 * THE TX-ATOMICITY DISCIPLINE (the C02/D03 bug class this must not reintroduce): `ctx.store.tx` and
 * `rememberIdempotent` roll back ONLY on a throw. A `run` callback that writes and then RETURNS a P9
 * err commits the partial write while reporting failure. So every refusable condition
 * (invalid_fee/invalid_hours, retainer_not_found, retainer_not_active, period_pending, cross-tenant)
 * is pre-checked as a pure READ before any write and returns its err directly.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { applySavedView } from '../customization/views.js';
import { resolveRate, entryValueMinor } from '../time/index.js';
import { isCurrencyCode } from '../fx/rateMath.js';
import { getSetting } from '../settings/settings.js';
import { wrongVatDirection } from '../sales/lineGuards.js';
import { contactPrefillTaxCode, hasTaxCode, isVatRegisteredFrom, itemDefaultTaxCode } from '../vat/generatedLineTax.js';
import {
  isOneOf,
  isRetainerPeriod,
  RETAINER_CAP_MODES,
  RETAINER_FEE_TIMINGS,
  RETAINER_OVERUSE,
  RETAINER_PERIODS,
} from './enums.js';
import type { RetainerPeriod } from './enums.js';
import { isPeriodKey, periodEndExclusive, periodHasEnded, periodKeyOf, periodLastDay, periodStart } from './periods.js';
import { settledPeriodKeys } from './coverage.js';
import { bookToday } from '../time/day.js';
import { customerLeavesRecord } from '../sales/customerRecordWas.js';

export interface RetainerRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  project_id: string | null;
  period: string;
  fee_rappen: number;
  included_hours: number;
  cap_rappen: number | null;
  rollover: number;
  currency: string;
  starts_on: string;
  status: string;
  created_at: string;
  updated_at: string;
  /** US-B04.6: the Mandat's own VAT code (NULL on a row from before, or in a book not registered). */
  tax_code: string | null;
  /** US-B04.7: the item the fee line carries, so A11 books its revenue account. */
  fee_item_id: string | null;
  /** D234 W1 (US-B04.17): the included time in minutes (NULL: `included_hours` * 60, every row from before). */
  included_minutes?: number | null;
  /** D234 W1 (US-B04.18): the one pending change, JSON (NULL: none). */
  pending_change?: string | null;
  /** D234 W1 (US-B04.19): `arrears` (NULL) or `advance`. */
  fee_timing?: string | null;
  /** D234 W1 (US-B04.21): `bill` (NULL) or `carry`. */
  overuse?: string | null;
  /** D234 W1 (US-B04.21): the most minutes a period carries forward (NULL: no limit). */
  rollover_max_minutes?: number | null;
  /** D234 W1 (US-B04.22): `coverage` (NULL) or `ceiling`. */
  cap_mode?: string | null;
  /** D234 W1 (US-B04.20): the agreed last day (NULL: open-ended). */
  ends_on?: string | null;
  /** D234 W1 (US-B04.20): the agreed notice period in days (NULL: none agreed). */
  notice_days?: number | null;
  /** D234 W1 (US-B04.15): the Mandat's own name, its fee text and its payment terms. */
  name?: string | null;
  fee_text?: string | null;
  due_days?: number | null;
}

/** US-B04.17: the included time in minutes, the ONE read every coverage computation uses. */
export function includedMinutesOf(row: Pick<RetainerRow, 'included_hours' | 'included_minutes'>): number {
  return typeof row.included_minutes === 'number' ? row.included_minutes : row.included_hours * 60;
}

/** US-B04.18: a fee or hours change that applies from a set period. */
export interface PendingChange {
  effectiveFrom: string;
  feeRappen?: number;
  includedMinutes?: number;
}

/** The Mandat's pending change, or null. */
export function pendingChangeOf(row: Pick<RetainerRow, 'pending_change'>): PendingChange | null {
  if (typeof row.pending_change !== 'string' || row.pending_change.length === 0) return null;
  try {
    return JSON.parse(row.pending_change) as PendingChange;
  } catch {
    return null;
  }
}

/**
 * D234 W3: how a contact timeline note names a Mandat: by its name («Gartenpflege»), never by its row id. An id in
 * free text is a source id a restore beside the original cannot remap (`test/data/restore-chokepoint.test.mjs`).
 */
function mandateWords(row: Pick<RetainerRow, 'name'>): string {
  return typeof row.name === 'string' && row.name.trim().length > 0 ? `Mandat «${row.name.trim()}»` : 'Mandat';
}

/**
 * US-B04.18: the Mandat's terms for one period. A period on or after the pending change's `effectiveFrom`
 * is planned at the changed fee and hours; every earlier period, billed late, keeps the stored terms.
 */
export function termsFor(row: RetainerRow, periodKey: string): RetainerRow {
  const change = pendingChangeOf(row);
  if (change === null || periodKey < change.effectiveFrom) return row;
  return {
    ...row,
    ...(change.feeRappen !== undefined ? { fee_rappen: change.feeRappen } : {}),
    ...(change.includedMinutes !== undefined ? { included_minutes: change.includedMinutes, included_hours: Math.floor(change.includedMinutes / 60) } : {}),
  };
}

/** D234 W1: the stored choices, NULL read as the default (today's behaviour). */
export function feeTimingOf(row: RetainerRow): 'arrears' | 'advance' {
  return row.fee_timing === 'advance' ? 'advance' : 'arrears';
}
export function overuseOf(row: RetainerRow): 'bill' | 'carry' {
  return row.overuse === 'carry' ? 'carry' : 'bill';
}
export function capModeOf(row: RetainerRow): 'coverage' | 'ceiling' {
  return row.cap_mode === 'ceiling' ? 'ceiling' : 'coverage';
}

export function mapRetainer(row: RetainerRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contactId: row.contact_id,
    projectId: row.project_id,
    period: row.period,
    feeRappen: row.fee_rappen,
    // US-B04.17: `includedHours` is a read alias of the minutes (7.5 for 450 minutes).
    includedHours: includedMinutesOf(row) / 60,
    includedMinutes: includedMinutesOf(row),
    capRappen: row.cap_rappen,
    rollover: row.rollover === 1,
    currency: row.currency,
    startsOn: row.starts_on,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    taxCode: row.tax_code ?? null,
    feeItemId: row.fee_item_id ?? null,
    feeTiming: feeTimingOf(row),
    overuse: overuseOf(row),
    rolloverMaxMinutes: row.rollover_max_minutes ?? null,
    capMode: capModeOf(row),
    endsOn: row.ends_on ?? null,
    noticeDays: row.notice_days ?? null,
    name: row.name ?? null,
    feeText: row.fee_text ?? null,
    dueDays: row.due_days ?? null,
    pendingChange: pendingChangeOf(row),
  };
}

/** The most characters a Mandat's name or fee text holds (US-B04.15). */
const TEXT_MAX = 500;

/** D234 W1: the record fields W1 adds, as their stored columns. */
interface W1Fields {
  fee_timing: string | null;
  overuse: string | null;
  rollover_max_minutes: number | null;
  cap_mode: string | null;
  notice_days: number | null;
  name: string | null;
  fee_text: string | null;
  due_days: number | null;
}

/**
 * D234 W1: validate the W1 members of a create input or an update patch onto `base` (the stored values,
 * or all NULL on create). A refusal names its field (`invalid_input`). Pure: reads nothing.
 */
function applyW1Fields(base: W1Fields, source: Record<string, unknown>): { ok: true; fields: W1Fields } | { ok: false; result: Result } {
  const f = { ...base };
  const bad = (field: string): { ok: false; result: Result } => ({ ok: false, result: err('invalid_input', { field }) });
  if ('feeTiming' in source && source.feeTiming !== undefined) {
    if (source.feeTiming !== null && !isOneOf(RETAINER_FEE_TIMINGS, source.feeTiming)) return bad('feeTiming');
    f.fee_timing = source.feeTiming === 'advance' ? 'advance' : null;
  }
  if ('overuse' in source && source.overuse !== undefined) {
    if (source.overuse !== null && !isOneOf(RETAINER_OVERUSE, source.overuse)) return bad('overuse');
    f.overuse = source.overuse === 'carry' ? 'carry' : null;
  }
  if ('capMode' in source && source.capMode !== undefined) {
    if (source.capMode !== null && !isOneOf(RETAINER_CAP_MODES, source.capMode)) return bad('capMode');
    f.cap_mode = source.capMode === 'ceiling' ? 'ceiling' : null;
  }
  for (const [member, column] of [
    ['rolloverMaxMinutes', 'rollover_max_minutes'],
    ['noticeDays', 'notice_days'],
    ['dueDays', 'due_days'],
  ] as const) {
    if (member in source && source[member] !== undefined) {
      const v = source[member];
      if (v === null) f[column] = null;
      else if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 100_000_000) return bad(member);
      else f[column] = v as number;
    }
  }
  for (const [member, column] of [
    ['name', 'name'],
    ['feeText', 'fee_text'],
  ] as const) {
    if (member in source && source[member] !== undefined) {
      const v = source[member];
      if (v === null || v === '') f[column] = null;
      else if (typeof v !== 'string' || v.trim().length > TEXT_MAX) return bad(member);
      else f[column] = v.trim().length === 0 ? null : v.trim();
    }
  }
  return { ok: true, fields: f };
}

/** US-B04.22: a Kostendach needs a cap, and the fee alone may not already exceed it. */
function judgeCeiling(capMode: string | null, capRappen: number | null, feeRappen: number): Result | null {
  if (capMode !== 'ceiling') return null;
  if (capRappen === null) return err('invalid_input', { field: 'capRappen', reason: 'ceiling_needs_cap' });
  if (capRappen < feeRappen) return err('invalid_input', { field: 'capRappen', reason: 'ceiling_below_fee' });
  return null;
}

/**
 * US-B04.7: the account a fee line without an item books, A11's `invoices.default_revenue_account`
 * (D232, US-A11.15). The ONE read of that key on the Mandat path: the fee's prefilled code and the
 * non-registered fallback both come from this account's `vat_code_default`.
 */
export function mandateRevenueAccount(ctx: WorkspaceContext): string {
  return getSetting<string>(ctx, 'invoices.default_revenue_account');
}

/** The revenue account's default VAT code, or null (P6, one resolve; the B02 `billingTaxCode` shape). */
export function mandateAccountTaxCode(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT vat_code_default FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, mandateRevenueAccount(ctx)) as { vat_code_default: string | null } | undefined;
  return hasTaxCode(row?.vat_code_default) ? (row?.vat_code_default as string) : null;
}

/**
 * Critic 0424 (finding 3): does a VAT-code change re-price a waiting period? Setting the MISSING code is not a
 * re-price when the NULL could bill nothing (a registered book refuses a Mandat without a code) or billed at
 * the very code now stated (the revenue account's default). Every other change counts.
 */
function taxCodeReprices(ctx: WorkspaceContext, stored: string | null, next: string | null): boolean {
  if (next === stored) return false;
  if (stored === null && next !== null) return !(isVatRegisteredFrom(ctx) || next === mandateAccountTaxCode(ctx));
  return true;
}

/** A stated code must exist in THIS book (or be `none`) and be a sales code (US-A10.7's direction). */
function judgeTaxCode(ctx: WorkspaceContext, code: string): Result | null {
  if (code !== 'none') {
    const row = ctx.store.db
      .prepare('SELECT 1 AS one FROM tax_code WHERE workspace_id = ? AND code = ? LIMIT 1')
      .get(ctx.workspaceId, code);
    if (row === undefined) return err('invalid_reference', { field: 'taxCode', taxCode: code });
  }
  const direction = wrongVatDirection(ctx, code, 1);
  return direction === null ? null : err('wrong_vat_direction', { field: 'taxCode', taxCode: code });
}

/** US-B04.7: a fee item must be this book's (not_found otherwise) and priced in the Mandat's currency. */
function judgeFeeItem(ctx: WorkspaceContext, itemId: string, currency: string): Result | null {
  const item = ctx.store.db
    .prepare('SELECT id, currency FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as { id: string; currency: string } | undefined;
  if (item === undefined) return err('not_found', { field: 'feeItemId', feeItemId: itemId });
  if (item.currency !== currency) {
    return err('currency_mismatch', { field: 'feeItemId', feeItemId: itemId, itemCurrency: item.currency, currency });
  }
  return null;
}

/**
 * US-B04.6: the Mandat's code after a write. A stated code wins; else the fee item's default code;
 * else the revenue account's default code. In a registered book the result is required: null refuses
 * `invalid_input` (field `taxCode`). In a book that is not registered a missing code stays null and the
 * fee keeps today's behaviour (the account default at generation).
 */
function resolveMandateTaxCode(
  ctx: WorkspaceContext,
  stated: string | null,
  feeItemId: string | null,
  contactId: string | null = null,
): { ok: true; taxCode: string | null } | { ok: false; result: Result } {
  if (stated !== null) {
    const judged = judgeTaxCode(ctx, stated);
    if (judged !== null) return { ok: false, result: judged };
    return { ok: true, taxCode: stated };
  }
  if (!isVatRegisteredFrom(ctx)) return { ok: true, taxCode: null };
  // D234 W3 (A12 US-A12.11): a customer taxed as a business abroad prefills the not-taxable code first.
  const prefilled =
    contactPrefillTaxCode(ctx, contactId) ?? (feeItemId !== null ? itemDefaultTaxCode(ctx, feeItemId) : null) ?? mandateAccountTaxCode(ctx);
  if (prefilled === null) {
    return {
      ok: false,
      result: err('invalid_input', {
        field: 'taxCode',
        reason: 'tax_code_required',
        detail: 'this book is registered for VAT: the Mandat needs a VAT code (choose "none" for a supply that is not taxable)',
      }),
    };
  }
  return { ok: true, taxCode: prefilled };
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && ISO_DAY_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** The bare day from the injected clock (never the wall clock). */
function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/** Load a retainer, tenant-scoped. A foreign or missing id resolves to undefined (the §H-TENANT wall). */
export function readRetainer(ctx: WorkspaceContext, retainerId: string): RetainerRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM retainer WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, retainerId) as RetainerRow | undefined;
}

/**
 * The cap-below-included WARNING (US-B04.1 boundary), computed round-once from the resolved rate
 * (OP1). Never an error: the verb accepts the retainer and the UI shows a ⚠ hint, and the cap then
 * truncates coverage before the hours do (§4). Returns null when there is no cap, no included hours,
 * or no resolvable rate (a warning we cannot substantiate is not raised).
 */
function capWarning(
  ctx: WorkspaceContext,
  args: { contactId: string; projectId: string | null; capRappen: number | null; includedMinutes: number; at: string },
): boolean {
  if (args.capRappen === null || args.includedMinutes <= 0) return false;
  const rate = resolveRate(ctx, {
    contactId: args.contactId,
    ...(args.projectId !== null ? { projectId: args.projectId } : {}),
    at: args.at,
  });
  // No resolvable rate (US-B01.5's `no_rate_defined`): a warning we cannot substantiate is not raised.
  if (!rate.ok) return false;
  const resolved = (rate as unknown as { resolved: { rateMinor: number } }).resolved;
  const includedValue = entryValueMinor(args.includedMinutes, resolved.rateMinor);
  return args.capRappen < includedValue;
}

export interface RetainerCreateInput {
  contactId?: string;
  projectId?: string;
  period?: string;
  feeRappen?: number;
  includedHours?: number;
  /** D234 W1 (US-B04.17): the included time in minutes (quarter hours in the Studio); wins over includedHours. */
  includedMinutes?: number;
  capRappen?: number;
  rollover?: boolean;
  currency?: string;
  startsOn?: string;
  /** US-B04.6: the fee's VAT code; required in a VAT-registered book (prefilled from the item or account). */
  taxCode?: string | null;
  /** US-B04.7: the item the fee line carries (its revenue account and VAT default). */
  feeItemId?: string | null;
  /** D234 W1: US-B04.19 `arrears` | `advance`; US-B04.21 `bill` | `carry` and the rollover limit;
   *  US-B04.22 `coverage` | `ceiling`; US-B04.20 the notice period; US-B04.15 name, fee text, terms. */
  feeTiming?: string | null;
  overuse?: string | null;
  rolloverMaxMinutes?: number | null;
  capMode?: string | null;
  noticeDays?: number | null;
  name?: string | null;
  feeText?: string | null;
  dueDays?: number | null;
  idempotencyKey?: string;
}

const NO_W1_FIELDS: W1Fields = {
  fee_timing: null,
  overuse: null,
  rollover_max_minutes: null,
  cap_mode: null,
  notice_days: null,
  name: null,
  fee_text: null,
  due_days: null,
};

/**
 * US-B04.1: define a retainer. Validates the money-path inputs BEFORE any write (fee > 0, hours >= 0),
 * mints an `active` row, and returns a `cap_below_included` warning when the cap undercuts the
 * included hours at the resolved rate. Idempotent on `idempotencyKey`.
 */
export function createRetainer(ctx: WorkspaceContext, input: RetainerCreateInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'retainer_create');
    if (replay !== undefined) return replay;
  }

  if (!isRetainerPeriod(input.period)) {
    return err('invalid_input', { field: 'period', known: RETAINER_PERIODS });
  }
  const period: RetainerPeriod = input.period;
  // fee is stored, never derived, and a retainer bills availability, so a zero or negative fee is a
  // structured refusal (US-B04.1 error), never a 500 (P9).
  if (!Number.isInteger(input.feeRappen) || (input.feeRappen as number) <= 0) {
    return err('invalid_fee', { field: 'feeRappen' });
  }
  const feeRappen = input.feeRappen as number;
  let includedHours = input.includedHours ?? 0;
  if (!Number.isInteger(includedHours) || includedHours < 0) {
    return err('invalid_hours', { field: 'includedHours' });
  }
  let includedMinutes: number | null = null;
  if (input.includedMinutes !== undefined && input.includedMinutes !== null) {
    if (!Number.isInteger(input.includedMinutes) || input.includedMinutes < 0) return err('invalid_hours', { field: 'includedMinutes' });
    includedMinutes = input.includedMinutes;
    includedHours = Math.floor(includedMinutes / 60);
  }
  let capRappen: number | null = null;
  if (input.capRappen !== undefined && input.capRappen !== null) {
    if (!Number.isInteger(input.capRappen) || input.capRappen <= 0) {
      return err('invalid_input', { field: 'capRappen' });
    }
    capRappen = input.capRappen;
  }
  if (!isIsoDay(input.startsOn)) return err('invalid_input', { field: 'startsOn' });
  const startsOn = input.startsOn;
  const currency = input.currency ?? 'CHF';
  if (!isCurrencyCode(currency)) return err('invalid_input', { field: 'currency' });
  const rollover = input.rollover === true ? 1 : 0;

  // §H-TENANT: the mandate's debtor must be THIS tenant's contact. A foreign or missing id gets the
  // same structured refusal so an id can never be probed across tenants.
  if (typeof input.contactId !== 'string' || input.contactId.length === 0) {
    return err('invalid_input', { field: 'contactId' });
  }
  const contact = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.contactId) as { id: string } | undefined;
  if (contact === undefined) return err('invalid_reference', { field: 'contactId', contactId: input.contactId });
  const contactId = input.contactId;

  let projectId: string | null = null;
  if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
    const project = ctx.store.db
      .prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.projectId) as { id: string } | undefined;
    if (project === undefined) return err('invalid_reference', { field: 'projectId', projectId: input.projectId });
    projectId = input.projectId;
  }

  // US-B04.7: the fee item, checked before any write.
  let feeItemId: string | null = null;
  if (input.feeItemId !== undefined && input.feeItemId !== null && input.feeItemId !== '') {
    if (typeof input.feeItemId !== 'string') return err('invalid_input', { field: 'feeItemId' });
    const itemRefused = judgeFeeItem(ctx, input.feeItemId, currency);
    if (itemRefused !== null) return itemRefused;
    feeItemId = input.feeItemId;
  }
  // US-B04.6: the Mandat's VAT code, through the generated-line chokepoint's rule.
  if (input.taxCode !== undefined && input.taxCode !== null && typeof input.taxCode !== 'string') {
    return err('invalid_input', { field: 'taxCode' });
  }
  const taxResolved = resolveMandateTaxCode(ctx, hasTaxCode(input.taxCode) ? input.taxCode.trim() : null, feeItemId, contactId);
  if (!taxResolved.ok) return taxResolved.result;
  const taxCode = taxResolved.taxCode;

  const w1 = applyW1Fields(NO_W1_FIELDS, input as unknown as Record<string, unknown>);
  if (!w1.ok) return w1.result;
  const extra = w1.fields;
  const ceiling = judgeCeiling(extra.cap_mode, capRappen, feeRappen);
  if (ceiling !== null) return ceiling;

  const warning = capWarning(ctx, { contactId, projectId, capRappen, includedMinutes: includedMinutes ?? includedHours * 60, at: startsOn });

  const run = (): Result => {
    const id = ctx.ids.next('retainer');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO retainer (id, workspace_id, contact_id, project_id, period, fee_rappen, included_hours,
                               cap_rappen, rollover, currency, starts_on, status, created_at, updated_at,
                               tax_code, fee_item_id, fee_timing, overuse, rollover_max_minutes, cap_mode,
                               notice_days, name, fee_text, due_days, included_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, contactId, projectId, period, feeRappen, includedHours, capRappen, rollover, currency, startsOn, now, now, taxCode, feeItemId,
        extra.fee_timing, extra.overuse, extra.rollover_max_minutes, extra.cap_mode, extra.notice_days, extra.name, extra.fee_text, extra.due_days, includedMinutes);
    recordRetainerHistory(ctx, id, 'retainer_created');
    const retainer = mapRetainer(readRetainer(ctx, id) as RetainerRow);
    return warning ? ok({ retainer, warning: 'cap_below_included' }) : ok({ retainer });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'retainer_create', run);
  }
  return ctx.store.tx(run);
}

/** Does this retainer have ANY draw yet? Once it does, its identity-defining fields freeze. */
function hasAnyDraw(ctx: WorkspaceContext, retainerId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT 1 FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? LIMIT 1')
    .get(ctx.workspaceId, retainerId) as { 1: number } | undefined;
  return row !== undefined;
}

export interface RetainerUpdateInput {
  retainerId?: string;
  patch?: Record<string, unknown>;
  /** US-B04.11: let a coverage change reach the closed periods still waiting to be billed. */
  applyToPending?: boolean;
  /** US-B04.11: required with `applyToPending`, recorded on the audit trail and the contact's timeline. */
  reason?: string;
  /** D234 W1 (US-B04.18): the period key from which a fee or hours change applies (one pending change). */
  effectiveFrom?: string;
  idempotencyKey?: string;
}

/** The longest reason a per-call override records (the contact override's bound). */
const PENDING_REASON_MAX = 500;

/**
 * US-B04.11: record an accepted `applyToPending` override. The reason goes on the contact's timeline (who,
 * when and why, the OP5 seam a person reads) and the act on the hash-chained audit trail, inside the
 * update's transaction, so a rolled-back update records nothing (the K2 contact-override shape).
 */
function recordPendingOverride(ctx: WorkspaceContext, retainer: RetainerRow, periods: readonly string[], reason: string, now: string): void {
  ctx.store.db
    .prepare(
      `INSERT INTO contact_activity (
         id, workspace_id, contact_id, deal_id, kind, body, occurred_at, user_id, created_at
       ) VALUES (?, ?, ?, NULL, 'note', ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('activity'),
      ctx.workspaceId,
      retainer.contact_id,
      `${mandateWords(retainer)}: geänderte Bedingungen gelten auch für ${periods.join(', ')}. Grund: ${reason}`,
      now,
      ctx.actor,
      now,
    );
  ctx.audit.record({ entityKind: 'retainer', entityId: retainer.id, action: 'retainer_pending_override', actor: ctx.actor, at: now });
}

/**
 * US-B04.1 edit: patch a retainer. A BILLED period stored its fee and its draws, so a later edit never
 * rewrites it (§H-AUDIT spirit). Generation reads the row live, so a coverage change (fee, included
 * hours, cap, rollover, VAT code, fee item) would also re-price a CLOSED period that still waits to be
 * billed: US-B04.11 (D234) refuses that with `period_pending` naming the periods, unless the call sets
 * `applyToPending: true` with a required reason (the agreed terms really changed), which is audited.
 * The identity fields (period, contact, project) freeze once ANY draw exists, because a period_key's
 * meaning and a draw's debtor cannot change under it.
 */
export function updateRetainer(ctx: WorkspaceContext, input: RetainerUpdateInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'retainer_update');
    if (replay !== undefined) return replay;
  }
  if (typeof input.retainerId !== 'string' || input.retainerId.length === 0) {
    return err('invalid_input', { field: 'retainerId' });
  }
  const patch = input.patch ?? {};
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return err('invalid_input', { field: 'patch' });
  }
  // Critic 0424 round 4 (minor 4): a Mandat's currency is fixed at creation (every draw and carry is in it). A
  // patch naming it was answered ok and ignored; it refuses instead, so no caller believes it changed.
  if ('currency' in patch) {
    return err('invalid_input', { field: 'currency', reason: 'a Mandat keeps the currency it was created in; end it and create a new one' });
  }

  const retainer = readRetainer(ctx, input.retainerId);
  if (retainer === undefined) return err('retainer_not_found', { retainerId: input.retainerId });
  if (retainer.status === 'ended') return err('retainer_ended', { retainerId: retainer.id });

  if (input.effectiveFrom !== undefined && input.effectiveFrom !== null) return storePendingChange(ctx, retainer, patch, input);

  const frozen = hasAnyDraw(ctx, retainer.id);
  const next = {
    fee_rappen: retainer.fee_rappen,
    included_hours: retainer.included_hours,
    included_minutes: retainer.included_minutes ?? null,
    cap_rappen: retainer.cap_rappen,
    rollover: retainer.rollover,
    period: retainer.period,
    contact_id: retainer.contact_id,
    project_id: retainer.project_id,
    tax_code: retainer.tax_code ?? null,
    fee_item_id: retainer.fee_item_id ?? null,
  };

  if ('feeRappen' in patch) {
    if (!Number.isInteger(patch.feeRappen) || (patch.feeRappen as number) <= 0) return err('invalid_fee', { field: 'feeRappen' });
    next.fee_rappen = patch.feeRappen as number;
  }
  if ('includedHours' in patch) {
    if (!Number.isInteger(patch.includedHours) || (patch.includedHours as number) < 0) return err('invalid_hours', { field: 'includedHours' });
    next.included_hours = patch.includedHours as number;
    next.included_minutes = null;
  }
  if ('includedMinutes' in patch) {
    const m = patch.includedMinutes;
    if (!Number.isInteger(m) || (m as number) < 0) return err('invalid_hours', { field: 'includedMinutes' });
    next.included_minutes = m as number;
    next.included_hours = Math.floor((m as number) / 60);
  }
  if ('capRappen' in patch) {
    const c = patch.capRappen;
    if (c === null) next.cap_rappen = null;
    else if (!Number.isInteger(c) || (c as number) <= 0) return err('invalid_input', { field: 'capRappen' });
    else next.cap_rappen = c as number;
  }
  if ('rollover' in patch) {
    if (typeof patch.rollover !== 'boolean') return err('invalid_input', { field: 'rollover' });
    next.rollover = patch.rollover ? 1 : 0;
  }
  if ('period' in patch) {
    if (frozen) return err('retainer_has_draws', { field: 'period' });
    if (!isRetainerPeriod(patch.period)) return err('invalid_input', { field: 'period', known: RETAINER_PERIODS });
    next.period = patch.period;
  }
  if ('projectId' in patch) {
    if (frozen) return err('retainer_has_draws', { field: 'projectId' });
    const pid = patch.projectId;
    if (pid === null || pid === '') next.project_id = null;
    else {
      const project = ctx.store.db
        .prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, pid) as { id: string } | undefined;
      if (project === undefined) return err('invalid_reference', { field: 'projectId', projectId: pid });
      next.project_id = pid as string;
    }
  }
  if ('contactId' in patch) {
    if (frozen) return err('retainer_has_draws', { field: 'contactId' });
    const cid = patch.contactId;
    const contact = ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, cid) as { id: string } | undefined;
    if (contact === undefined) return err('invalid_reference', { field: 'contactId', contactId: cid });
    next.contact_id = cid as string;
  }

  if ('feeItemId' in patch) {
    const fid = patch.feeItemId;
    if (fid === null || fid === '') next.fee_item_id = null;
    else if (typeof fid !== 'string') return err('invalid_input', { field: 'feeItemId' });
    else {
      const itemRefused = judgeFeeItem(ctx, fid, retainer.currency);
      if (itemRefused !== null) return itemRefused;
      next.fee_item_id = fid;
    }
  }
  if ('taxCode' in patch) {
    const tc = patch.taxCode;
    if (tc !== null && tc !== undefined && typeof tc !== 'string') return err('invalid_input', { field: 'taxCode' });
    next.tax_code = hasTaxCode(tc) ? tc.trim() : null;
  }
  // US-B04.6: the code after the patch, through the same rule as create (a stated code is judged; a
  // missing one is prefilled from the fee item or the account, and required in a registered book).
  if ('taxCode' in patch || 'feeItemId' in patch || (next.tax_code === null && isVatRegisteredFrom(ctx))) {
    const resolved = resolveMandateTaxCode(ctx, next.tax_code, next.fee_item_id, retainer.contact_id);
    if (!resolved.ok) return resolved.result;
    next.tax_code = resolved.taxCode;
  }

  // D234 W1: the record fields W1 adds (fee timing, overuse, rollover limit, cap mode, notice, name, text, terms).
  const storedW1: W1Fields = {
    fee_timing: retainer.fee_timing ?? null,
    overuse: retainer.overuse ?? null,
    rollover_max_minutes: retainer.rollover_max_minutes ?? null,
    cap_mode: retainer.cap_mode ?? null,
    notice_days: retainer.notice_days ?? null,
    name: retainer.name ?? null,
    fee_text: retainer.fee_text ?? null,
    due_days: retainer.due_days ?? null,
  };
  const w1 = applyW1Fields(storedW1, patch);
  if (!w1.ok) return w1.result;
  const nextW1 = w1.fields;
  const ceiling = judgeCeiling(nextW1.cap_mode, next.cap_rappen, next.fee_rappen);
  if (ceiling !== null) return ceiling;

  // US-B04.11: a coverage change while a closed period waits to be billed would re-price that period
  // (generation reads this row live). Refused by default; the per-call override needs a reason. W1: the
  // fee timing, overuse, rollover limit and cap mode decide what a period bills, so they count too.
  const coverageChanged =
    nextW1.fee_timing !== storedW1.fee_timing ||
    nextW1.overuse !== storedW1.overuse ||
    nextW1.rollover_max_minutes !== storedW1.rollover_max_minutes ||
    nextW1.cap_mode !== storedW1.cap_mode ||
    next.fee_rappen !== retainer.fee_rappen ||
    includedMinutesOf(next) !== includedMinutesOf(retainer) ||
    next.cap_rappen !== retainer.cap_rappen ||
    next.rollover !== retainer.rollover ||
    taxCodeReprices(ctx, retainer.tax_code ?? null, next.tax_code) ||
    next.fee_item_id !== (retainer.fee_item_id ?? null);
  let overrideReason: string | null = null;
  let overriddenPeriods: string[] = [];
  if (coverageChanged) {
    const pending = pendingPeriods(ctx, retainer, today(ctx));
    if (pending.length > 0) {
      if (input.applyToPending !== true) {
        return err('period_pending', { retainerId: retainer.id, periods: pending, wayOut: 'retainer_generate_invoice' });
      }
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (reason.length === 0 || reason.length > PENDING_REASON_MAX) {
        return err('invalid_input', { field: 'reason', reason: 'applyToPending needs the reason the agreed terms changed', max: PENDING_REASON_MAX });
      }
      overrideReason = reason;
      overriddenPeriods = pending;
    }
  }

  const run = (): Result => {
    const now = ctx.clock.now();
    customerLeavesRecord(ctx, 'retainer', retainer.id, next.contact_id);
    ctx.store.db
      .prepare(
        `UPDATE retainer SET fee_rappen = ?, included_hours = ?, cap_rappen = ?, rollover = ?, period = ?,
                             contact_id = ?, project_id = ?, tax_code = ?, fee_item_id = ?, fee_timing = ?,
                             overuse = ?, rollover_max_minutes = ?, cap_mode = ?, notice_days = ?, name = ?,
                             fee_text = ?, due_days = ?, included_minutes = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
      )
      .run(next.fee_rappen, next.included_hours, next.cap_rappen, next.rollover, next.period, next.contact_id, next.project_id, next.tax_code, next.fee_item_id,
        nextW1.fee_timing, nextW1.overuse, nextW1.rollover_max_minutes, nextW1.cap_mode, nextW1.notice_days, nextW1.name, nextW1.fee_text, nextW1.due_days,
        next.included_minutes, now, ctx.workspaceId, retainer.id);
    recordRetainerHistory(ctx, retainer.id, 'retainer_updated');
    if (overrideReason !== null) recordPendingOverride(ctx, retainer, overriddenPeriods, overrideReason, now);
    const updated = mapRetainer(readRetainer(ctx, retainer.id) as RetainerRow);
    return overrideReason !== null
      ? ok({ retainer: updated, appliedToPending: overriddenPeriods, reason: overrideReason })
      : ok({ retainer: updated });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'retainer_update', run);
  }
  return ctx.store.tx(run);
}

/**
 * US-B04.18 (D234 W1): store ONE pending fee or hours change from `effectiveFrom`. Only `feeRappen`,
 * `includedHours` and `includedMinutes` may change this way (anything else: `invalid_input`, field `patch`).
 * The key must be of the Mandat's period type and no earlier than the running period, and no fee may be drawn
 * on or after it (`invalid_period_key`); a second pending change refuses `invalid_state`. Generation plans every
 * period on or after the key at the changed terms and applies the change to the record once no earlier
 * period waits (`draws.ts`). Posts nothing; earlier periods keep their own terms (US-B04.11 holds).
 */
function storePendingChange(ctx: WorkspaceContext, retainer: RetainerRow, patch: Record<string, unknown>, input: RetainerUpdateInput): Result {
  const period = retainer.period as RetainerPeriod;
  const key = input.effectiveFrom as unknown;
  if (!isPeriodKey(period, key)) return err('invalid_period_key', { field: 'effectiveFrom', period });
  if (key < periodKeyOf(period, today(ctx))) return err('invalid_period_key', { field: 'effectiveFrom', reason: 'before_running_period' });
  const billedFrom = ctx.store.db
    .prepare("SELECT 1 AS one FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee' AND period_key >= ? LIMIT 1")
    .get(ctx.workspaceId, retainer.id, key);
  if (billedFrom !== undefined) return err('invalid_period_key', { field: 'effectiveFrom', reason: 'period_already_billed' });
  if (pendingChangeOf(retainer) !== null) return err('invalid_state', { field: 'effectiveFrom', reason: 'pending_change_exists', pendingChange: pendingChangeOf(retainer) });
  const allowed = new Set(['feeRappen', 'includedHours', 'includedMinutes']);
  const extra = Object.keys(patch).filter((k) => !allowed.has(k));
  if (extra.length > 0 || Object.keys(patch).length === 0) return err('invalid_input', { field: 'patch', allowed: [...allowed] });
  const change: PendingChange = { effectiveFrom: key };
  if ('feeRappen' in patch) {
    if (!Number.isInteger(patch.feeRappen) || (patch.feeRappen as number) <= 0) return err('invalid_fee', { field: 'feeRappen' });
    change.feeRappen = patch.feeRappen as number;
  }
  if ('includedHours' in patch) {
    if (!Number.isInteger(patch.includedHours) || (patch.includedHours as number) < 0) return err('invalid_hours', { field: 'includedHours' });
    change.includedMinutes = (patch.includedHours as number) * 60;
  }
  if ('includedMinutes' in patch) {
    if (!Number.isInteger(patch.includedMinutes) || (patch.includedMinutes as number) < 0) return err('invalid_hours', { field: 'includedMinutes' });
    change.includedMinutes = patch.includedMinutes as number;
  }
  const ceiling = judgeCeiling(retainer.cap_mode ?? null, retainer.cap_rappen, change.feeRappen ?? retainer.fee_rappen);
  if (ceiling !== null) return ceiling;
  const run = (): Result => {
    ctx.store.db
      .prepare('UPDATE retainer SET pending_change = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(JSON.stringify(change), ctx.clock.now(), ctx.workspaceId, retainer.id);
    recordRetainerHistory(ctx, retainer.id, 'retainer_change_planned');
    return ok({ retainer: mapRetainer(readRetainer(ctx, retainer.id) as RetainerRow), pendingChange: change });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'retainer_update', run);
  }
  return ctx.store.tx(run);
}

/**
 * US-B04.18: once a fee is drawn on or after the pending change's key and no earlier period waits, the change
 * becomes the record's terms and is cleared. Called inside the generation's transaction.
 */
export function settlePendingChange(ctx: WorkspaceContext, retainerId: string, asOf: string): void {
  const row = readRetainer(ctx, retainerId);
  if (row === undefined) return;
  const change = pendingChangeOf(row);
  if (change === null) return;
  const drawn = ctx.store.db
    .prepare("SELECT 1 AS one FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee' AND period_key >= ? LIMIT 1")
    .get(ctx.workspaceId, retainerId, change.effectiveFrom);
  if (drawn === undefined) return;
  if (pendingPeriods(ctx, row, asOf).some((k) => k < change.effectiveFrom)) return;
  const applied = termsFor(row, change.effectiveFrom);
  ctx.store.db
    .prepare('UPDATE retainer SET fee_rappen = ?, included_hours = ?, included_minutes = ?, pending_change = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(applied.fee_rappen, applied.included_hours, applied.included_minutes ?? null, ctx.clock.now(), ctx.workspaceId, retainerId);
  recordRetainerHistory(ctx, retainerId, 'retainer_pending_change_applied');
}

/**
 * D234 W1 (US-B04.19): is a period's FEE due at `asOf`? Arrears (default): once the period has ended.
 * Advance: from its first day. A period that starts after the Mandat's agreed end (US-B04.20) is never due.
 */
export function feeIsDue(retainer: RetainerRow, key: string, asOf: string): boolean {
  const period = retainer.period as RetainerPeriod;
  if (startsAfterEnd(retainer, key)) return false;
  return feeTimingOf(retainer) === 'advance' ? asOf >= periodStart(period, key) : periodHasEnded(period, key, asOf);
}

/** US-B04.20: does the period start after the Mandat's agreed last day? */
function startsAfterEnd(retainer: RetainerRow, key: string): boolean {
  return typeof retainer.ends_on === 'string' && periodStart(retainer.period as RetainerPeriod, key) > retainer.ends_on;
}

/** The periods from the Mandat's first one while its fee is due or it has ended at `asOf`, in order. */
export function periodsThrough(retainer: RetainerRow, asOf: string): string[] {
  const period = retainer.period as RetainerPeriod;
  const keys: string[] = [];
  let key = periodKeyOf(period, retainer.starts_on);
  // Bounded by the span from starts_on to asOf, which is finite.
  let guard = 0;
  while (!startsAfterEnd(retainer, key) && (feeIsDue(retainer, key, asOf) || periodHasEnded(period, key, asOf)) && guard < 600) {
    keys.push(key);
    key = periodKeyOf(period, addOnePeriod(period, key));
    guard += 1;
  }
  return keys;
}

/** The periods whose FEE is due at `asOf` and not drawn yet (what `runDue` drafts, in order). */
export function feePendingPeriods(ctx: WorkspaceContext, retainer: RetainerRow, asOf: string): string[] {
  const invoiced = new Set(
    (ctx.store.db
      .prepare("SELECT period_key FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee'")
      .all(ctx.workspaceId, retainer.id) as { period_key: string }[]).map((r) => r.period_key),
  );
  return periodsThrough(retainer, asOf).filter((k) => feeIsDue(retainer, k, asOf) && !invoiced.has(k));
}

/**
 * The pending set: every period whose fee is due and not drawn yet, plus (D234 W1, US-B04.19) every ENDED
 * period whose fee was billed in advance and whose time is not settled yet. Under `arrears` (default, every
 * Mandat before W1) this is exactly "every ended period with no fee draw", today's set.
 */
export function pendingPeriods(ctx: WorkspaceContext, retainer: RetainerRow, asOf: string): string[] {
  const period = retainer.period as RetainerPeriod;
  const feePending = new Set(feePendingPeriods(ctx, retainer, asOf));
  const settled = settledPeriodKeys(ctx, retainer.id);
  return periodsThrough(retainer, asOf).filter((k) => feePending.has(k) || (periodHasEnded(period, k, asOf) && !settled.has(k)));
}

/** One Mandat's first unbilled fee period whose last day is on or after a given day. */
export interface MandatePeriodReaching {
  retainer: RetainerRow;
  periodKey: string;
  periodStart: string;
  /** The Leistungsdatum of the fee line (US-B04.8). */
  periodLastDay: string;
  feeMinor: number;
}

/**
 * A05 US-A05.7 (`vat-change`): per running Mandat the first fee not billed yet whose period reaches `day`, at the fee of that
 * period (a pending change included). A Mandat that ends before is left out. A pure read, §H-TENANT.
 */
export function mandatesReaching(ctx: WorkspaceContext, day: string): MandatePeriodReaching[] {
  const rows = ctx.store.db
    .prepare("SELECT * FROM retainer WHERE workspace_id = ? AND status = 'active' ORDER BY created_at, id")
    .all(ctx.workspaceId) as RetainerRow[];
  const out: MandatePeriodReaching[] = [];
  for (const retainer of rows) {
    const period = retainer.period as RetainerPeriod;
    // Far enough that the first unbilled period after `day` is due under either timing: two of the longest periods.
    const from = retainer.starts_on > day ? retainer.starts_on : day;
    const asOf = `${Number(from.slice(0, 4)) + 2}${from.slice(4, 8)}28`;
    const key = feePendingPeriods(ctx, retainer, asOf).find((k) => periodLastDay(period, k) >= day);
    if (key === undefined) continue;
    out.push({ retainer, periodKey: key, periodStart: periodStart(period, key), periodLastDay: periodLastDay(period, key), feeMinor: termsFor(retainer, key).fee_rappen });
  }
  return out;
}

/** The ISO day one period after the start of `key` (used only to step `pendingPeriods`). */
function addOnePeriod(period: RetainerPeriod, key: string): string {
  return periodEndExclusive(period, key);
}

export interface RetainerCloseInput {
  retainerId?: string;
  skipFinal?: boolean;
  /** D234 W1 (US-B04.20): the agreed last day; a future day keeps the Mandat running until then. */
  endsOn?: string;
  /** US-B04.20: an end inside the agreed notice period goes ahead once confirmed, with a reason. */
  confirm?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

/** ISO day plus n days (UTC calendar). */
function plusDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * US-B04.5: end a mandate. `active -> ended`. OR 404 Abs. 1 makes a mandate terminable at any time, so
 * close must always be REACHABLE: it refuses only while a closed period is still unbilled, and
 * `skipFinal:true` overrides even that. Closing an already-ended retainer settles to the same answer
 * (idempotent), because a replay of a completed close must answer what the first call made true.
 */
export function closeRetainer(ctx: WorkspaceContext, input: RetainerCloseInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'retainer_close');
    if (replay !== undefined) return replay;
  }
  if (typeof input.retainerId !== 'string' || input.retainerId.length === 0) {
    return err('invalid_input', { field: 'retainerId' });
  }
  const retainer = readRetainer(ctx, input.retainerId);
  if (retainer === undefined) return err('retainer_not_found', { retainerId: input.retainerId });
  if (retainer.status === 'ended') {
    return ok({ retainer: mapRetainer(retainer), alreadyEnded: true });
  }

  // US-B04.20 (D234 W1): an agreed last day. Before the Mandat's start it is malformed.
  let endsOn: string | null = null;
  if (input.endsOn !== undefined && input.endsOn !== null) {
    if (!isIsoDay(input.endsOn) || input.endsOn < retainer.starts_on) return err('invalid_input', { field: 'endsOn' });
    endsOn = input.endsOn;
  }
  const day = today(ctx);
  // OR Art. 404: a mandate ends at any time. An end before the agreed notice runs out is asked once and
  // its reason recorded, never refused.
  let noticeReason: string | null = null;
  if (typeof retainer.notice_days === 'number' && retainer.notice_days > 0) {
    const earliest = plusDays(day, retainer.notice_days);
    const end = endsOn ?? day;
    if (end < earliest) {
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (input.confirm !== true) {
        return err('needs_confirmation', { retainerId: retainer.id, reason: 'before_notice_period', noticeDays: retainer.notice_days, earliestEnd: earliest });
      }
      if (reason.length === 0 || reason.length > PENDING_REASON_MAX) return err('invalid_input', { field: 'reason', max: PENDING_REASON_MAX });
      noticeReason = reason;
    }
  }
  const view: RetainerRow = endsOn !== null ? { ...retainer, ends_on: endsOn } : retainer;
  // A future last day keeps the Mandat running; `runDue` bills its last period and ends it after that day.
  const endsLater = endsOn !== null && endsOn >= day;

  if (input.skipFinal !== true && !endsLater) {
    const pending = pendingPeriods(ctx, view, day);
    if (pending.length > 0) return err('period_pending', { retainerId: retainer.id, periods: pending });
  }

  const run = (): Result => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE retainer SET status = ?, ends_on = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(endsLater ? 'active' : 'ended', endsOn ?? retainer.ends_on ?? null, now, ctx.workspaceId, retainer.id);
    recordRetainerHistory(ctx, retainer.id, endsLater ? 'retainer_end_planned' : 'retainer_closed');
    if (noticeReason !== null) {
      // US-B04.20: the reason goes on the contact's timeline (who, when, the end day and why, the OP5 seam a
      // person reads) and the act on the hash-chained audit trail, inside this transaction (the
      // recordPendingOverride shape), so a rolled-back close records nothing.
      ctx.store.db
        .prepare(
          `INSERT INTO contact_activity (
             id, workspace_id, contact_id, deal_id, kind, body, occurred_at, user_id, created_at
           ) VALUES (?, ?, ?, NULL, 'note', ?, ?, ?, ?)`,
        )
        .run(
          ctx.ids.next('activity'),
          ctx.workspaceId,
          retainer.contact_id,
          `${mandateWords(retainer)}: endet am ${endsOn ?? day}, vor Ablauf der Kündigungsfrist von ${retainer.notice_days} Tagen. Grund: ${noticeReason}`,
          now,
          ctx.actor,
          now,
        );
      ctx.audit.record({ entityKind: 'retainer', entityId: retainer.id, action: 'retainer_close_before_notice', actor: ctx.actor, at: now });
    }
    const closed = mapRetainer(readRetainer(ctx, retainer.id) as RetainerRow);
    return ok({ retainer: closed, ...(endsLater ? { endsOn } : {}), ...(noticeReason !== null ? { reason: noticeReason } : {}) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'retainer_close', run);
  }
  return ctx.store.tx(run);
}

/**
 * D234 W5 (A12 US-A12.23, the Mandat half; the Serie's twin is `RECURRING_HISTORY_ACTIONS`): one row of a Mandat's
 * history in the audit chain (A03): who, when, and the kind of change in the action. The chain row carries no field
 * values (its canonical content is fixed), so the "what" is the act. The two reason rows the trail already carried
 * (`retainer_pending_override`, `retainer_close_before_notice`) stand beside these and show in the same history.
 */
export const RETAINER_HISTORY_ACTIONS = [
  'retainer_created',
  'retainer_updated',
  'retainer_change_planned',
  'retainer_pending_change_applied',
  'retainer_end_planned',
  'retainer_closed',
  // Critic 0424: a Mandat draft was deleted, its period counts as unbilled again.
  'retainer_draft_voided',
  // Critic 0424 (generation 27): the upgrade gave a pre-W0 Mandat its VAT code (recorded by the migration).
  'retainer_tax_code_backfilled',
] as const;
export type RetainerHistoryAction = (typeof RETAINER_HISTORY_ACTIONS)[number];
/** Stamp one history row, inside the caller's transaction (a rolled-back write records nothing). */
export function recordRetainerHistory(ctx: WorkspaceContext, retainerId: string, action: RetainerHistoryAction): void {
  ctx.audit.record({ entityKind: 'retainer', entityId: retainerId, action, actor: ctx.actor, at: ctx.clock.now() });
}
/** A Mandat's history, oldest first, read from the audit chain (§H-TENANT). */
export function retainerHistoryOf(ctx: WorkspaceContext, retainerId: string): { action: string; actor: string | null; at: string }[] {
  return ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'retainer' AND entity_id = ? ORDER BY rowid ASC")
    .all(ctx.workspaceId, retainerId) as { action: string; actor: string | null; at: string }[];
}

export interface RetainerListFilter {
  contactId?: string;
  status?: string;
  savedViewId?: string;
}

/** US-B04.1/3: the Mandate list (P5), tenant-scoped, with the G00 saved-view seam (OP10). */
export function listRetainers(ctx: WorkspaceContext, filter: RetainerListFilter = {}): Result {
  const viewed = applySavedView(ctx, 'retainer', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;

  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.contactId !== undefined) {
    clauses.push('contact_id = ?');
    params.push(filter.contactId);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM retainer WHERE ${clauses.join(' AND ')} ORDER BY created_at, id`)
    .all(...params) as RetainerRow[];
  // US-B04.10/.11 (D234 W0): the Studio's edit reads whether the identity fields are frozen (any draw)
  // and which closed periods still wait to be billed (the coverage guard's notice), from the list.
  const asOf = today(ctx);
  return ok({
    retainers: rows.map((r) => ({
      ...mapRetainer(r),
      hasDraws: hasAnyDraw(ctx, r.id),
      pendingPeriods: r.status === 'active' ? pendingPeriods(ctx, r, asOf) : [],
      // US-B04.14 (D234 W1): the last run outcome (drafted | failed with its code), null before the first.
      lastRun: lastRunOf(ctx, r.id),
      // D234 W5 (US-A12.23, the Mandat half): who changed the Mandat, what kind of change and when, oldest first.
      history: retainerHistoryOf(ctx, r.id),
    })),
    // US-B04.14: every period whose drafting failed and is not solved yet (a later success settles it).
    failedRuns: (ctx.store.db
      .prepare("SELECT retainer_id, period_key, error_code, updated_at FROM retainer_run WHERE workspace_id = ? AND outcome = 'failed' ORDER BY retainer_id, period_key")
      .all(ctx.workspaceId) as { retainer_id: string; period_key: string; error_code: string | null; updated_at: string }[])
      .filter((f) => rows.some((r) => r.id === f.retainer_id))
      .map((f) => ({ retainerId: f.retainer_id, periodKey: f.period_key, error: f.error_code ?? 'unknown', at: f.updated_at })),
  });
}

/** US-B04.14: the last run outcome of a Mandat, or null before its first run. */
function lastRunOf(ctx: WorkspaceContext, retainerId: string): { periodKey: string; outcome: string; error: string | null; invoiceId: string | null } | null {
  const row = ctx.store.db
    .prepare('SELECT period_key, outcome, error_code, invoice_id FROM retainer_run WHERE workspace_id = ? AND retainer_id = ? ORDER BY period_key DESC LIMIT 1')
    .get(ctx.workspaceId, retainerId) as { period_key: string; outcome: string; error_code: string | null; invoice_id: string | null } | undefined;
  return row === undefined ? null : { periodKey: row.period_key, outcome: row.outcome, error: row.error_code, invoiceId: row.invoice_id };
}
