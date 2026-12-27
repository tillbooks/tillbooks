/**
 * F01 §0b: the four A08 statements as sources of a saved report. A list source is computed by F01 itself
 * (`sources.ts`); a statement is not: its figures stay A08's, and what is saved here is only HOW it is opened, i.e. the
 * period (a rule that moves with today, or two dates that stay), the comparison and, for a Kontoblatt, the account.
 *
 * NEVER A FIGURE. `normaliseStatement` rebuilds the stored object field by field and refuses a key it does not know, so
 * nothing a caller adds (a total, a balance) can reach the row.
 *
 * §H-TENANT: the account of a saved Kontoblatt is looked up under `ctx.workspaceId`; another workspace's account id is
 * `not_found`, the same answer an unknown id gets.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import type { Capability } from '../access/capabilities.js';
import {
  COMPARE_PRESETS,
  PERIOD_SPANS,
  PERIOD_WHICH,
  isIsoDate,
  resolvePeriod,
  statementInput,
} from '../reports/index.js';
import type { ComparePreset, PeriodSpan, PeriodWhich, SavedPeriod, StatementVerb } from '../reports/index.js';
import { bookToday } from '../time/day.js';

export interface StatementSourceDef {
  /** The source id, which is the A08 verb that computes it. */
  readonly id: StatementVerb;
  /** The `kind` of `export_statement`. */
  readonly kind: 'trial' | 'balance' | 'income' | 'ledger';
  readonly titleI18n: { readonly 'de-CH': string; readonly en: string };
}

export const STATEMENT_SOURCES: readonly StatementSourceDef[] = [
  { id: 'balance_sheet', kind: 'balance', titleI18n: { 'de-CH': 'Bilanz', en: 'Balance sheet' } },
  { id: 'income_statement', kind: 'income', titleI18n: { 'de-CH': 'Erfolgsrechnung', en: 'Income statement' } },
  { id: 'trial_balance', kind: 'trial', titleI18n: { 'de-CH': 'Saldenbilanz', en: 'Trial balance' } },
  { id: 'general_ledger', kind: 'ledger', titleI18n: { 'de-CH': 'Kontoblatt', en: 'General ledger' } },
];

/** The read right every statement verb carries, asserted here too so a saved report is no way around it. */
export const STATEMENT_READ_CAPABILITY: Capability = 'read_books';

export function statementSourceDef(id: unknown): StatementSourceDef | undefined {
  return STATEMENT_SOURCES.find((s) => s.id === id);
}

/** What `saved_reports.statement` holds. */
export interface StatementSettings {
  period: SavedPeriod;
  compare: ComparePreset;
  accountId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The first key of `value` outside `allowed`, or null. */
function unknownKey(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  return Object.keys(value).find((key) => !allowed.includes(key)) ?? null;
}

const refuse = (field: string, extra: Record<string, unknown> = {}): { ok: false; error: Result } => ({
  ok: false,
  error: err('invalid_input', { field, ...extra }),
});

function normalisePeriod(raw: unknown): { ok: true; period: SavedPeriod } | { ok: false; error: Result } {
  if (!isRecord(raw)) return refuse('statement.period');
  if (raw.mode === 'moving') {
    const extra = unknownKey(raw, ['mode', 'span', 'which']);
    if (extra !== null) return refuse(`statement.period.${extra}`);
    if (!PERIOD_SPANS.includes(raw.span as PeriodSpan)) return refuse('statement.period.span', { allowed: PERIOD_SPANS });
    if (!PERIOD_WHICH.includes(raw.which as PeriodWhich)) return refuse('statement.period.which', { allowed: PERIOD_WHICH });
    return { ok: true, period: { mode: 'moving', span: raw.span as PeriodSpan, which: raw.which as PeriodWhich } };
  }
  if (raw.mode === 'fixed') {
    const extra = unknownKey(raw, ['mode', 'from', 'to']);
    if (extra !== null) return refuse(`statement.period.${extra}`);
    if (typeof raw.from !== 'string' || !isIsoDate(raw.from)) return refuse('statement.period.from');
    if (typeof raw.to !== 'string' || !isIsoDate(raw.to)) return refuse('statement.period.to');
    if (raw.from > raw.to) return { ok: false, error: err('invalid_period', { periodStart: raw.from, periodEnd: raw.to }) };
    return { ok: true, period: { mode: 'fixed', from: raw.from, to: raw.to } };
  }
  return refuse('statement.period.mode', { allowed: ['moving', 'fixed'] });
}

/** Validate a statement's settings and rebuild them from the known fields only. Pure reads, before any write. */
export function normaliseStatement(
  ctx: WorkspaceContext,
  source: StatementSourceDef,
  raw: unknown,
): { ok: true; settings: StatementSettings } | { ok: false; error: Result } {
  if (!isRecord(raw)) return refuse('statement');
  const extra = unknownKey(raw, ['period', 'compare', 'accountId']);
  if (extra !== null) return refuse(`statement.${extra}`);

  const period = normalisePeriod(raw.period);
  if (!period.ok) return period;

  const compare = raw.compare ?? 'none';
  if (!COMPARE_PRESETS.includes(compare as ComparePreset)) return refuse('statement.compare', { allowed: COMPARE_PRESETS });

  if (source.id !== 'general_ledger') {
    if (raw.accountId !== undefined) return refuse('statement.accountId');
    return { ok: true, settings: { period: period.period, compare: compare as ComparePreset } };
  }
  if (compare !== 'none') return refuse('statement.compare', { allowed: ['none'] });
  if (typeof raw.accountId !== 'string' || raw.accountId.length === 0) return refuse('statement.accountId');
  const account = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, raw.accountId) as { id: string } | undefined;
  if (account === undefined) return { ok: false, error: err('not_found', { accountId: raw.accountId }) };
  return { ok: true, settings: { period: period.period, compare: 'none', accountId: account.id } };
}

/** The caller may read statements at all: asserted before a statement is saved, changed or run. */
export function assertStatementReadable(ctx: WorkspaceContext): Result | undefined {
  return ctx.capabilities.assert(STATEMENT_READ_CAPABILITY).ok
    ? undefined
    : err('permission_denied', { capability: STATEMENT_READ_CAPABILITY });
}

function fiscalYearStartOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { fiscal_year_start: string }
    | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

/** What the saved settings mean TODAY: the verb to call and its exact input. Recomputed on every read, never stored. */
export function openStatement(
  ctx: WorkspaceContext,
  source: StatementSourceDef,
  settings: StatementSettings,
): { verb: StatementVerb; input: Record<string, unknown>; from: string; to: string } {
  const range = resolvePeriod(settings.period, fiscalYearStartOf(ctx), bookToday(ctx));
  return { verb: source.id, input: statementInput(source.id, range, settings.compare, settings.accountId), from: range.from, to: range.to };
}
