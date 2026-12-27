/**
 * A04 (US-A04.9 and US-A04.10), the opening position while it is being typed.
 *
 * A balance list has forty rows and a telephone that rings. Before this file the half-typed set lived in the page and
 * was gone with it, and it could not be handed to a colleague or to an agent. The draft keeps it: one per workspace,
 * in any state (it need not tie out), with nothing booked and no report reading it.
 *
 * NO SECOND SET OF RULES. Whether the draft could be booked is asked of `previewOpeningBalances`, which asks the post's
 * own checks, and its refusal is handed on unchanged under `check`. A draft is therefore saved while the book would
 * refuse it (it does not tie out yet, the year before is closed by now), and the reader sees the same answer the post
 * would give. Only what could never be stored honestly refuses a save: an account the chart lacks, one named
 * twice, a figure that is no whole number of Rappen, both sides on one row.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { optionalText, requireDate, requireString } from './inputGuards.js';
import { previewOpeningBalances, resolveAccountReference, type OpeningLineInput } from './openingBalances.js';
import { OPENING_ACCOUNTS_LISTED_SETTING } from './openingSettings.js';
import { fiscalYearOf, firstDayOf } from './periods.js';
import { PostingRuleAbort } from './postEntry.js';

interface DraftLine {
  readonly accountId: string;
  readonly debitMinor: number;
  readonly creditMinor: number;
}

interface DraftRow {
  readonly id: string;
  readonly revision: number;
  readonly as_of: string;
  readonly lines_json: string;
  readonly difference_account_id: string | null;
  readonly reference: string | null;
  readonly description: string | null;
  readonly saved_by: string;
  readonly saved_at: string;
}

interface ChartRow {
  readonly id: string;
  readonly number: string;
  readonly name: string;
  readonly type: string;
  readonly archived: number;
}

export interface SaveOpeningDraftInput {
  asOf?: string;
  lines: OpeningLineInput[];
  differenceAccount?: string;
  reference?: string;
  description?: string;
  /** The version the caller typed on, from `get_opening_draft` or the last save. */
  draftVersion?: string;
  idempotencyKey: string;
}

export interface DeleteOpeningDraftInput {
  draftVersion: string;
  idempotencyKey: string;
}

const BALANCE_SHEET: ReadonlySet<string> = new Set(['asset', 'liability', 'equity']);

const versionOf = (row: DraftRow): string => `${row.id}.${row.revision}`;

function draftOf(ctx: WorkspaceContext): DraftRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM opening_draft WHERE workspace_id = ?').get(ctx.workspaceId) as DraftRow | undefined;
}

const linesOf = (row: DraftRow): DraftLine[] => JSON.parse(row.lines_json) as DraftLine[];

function chartOf(ctx: WorkspaceContext): ChartRow[] {
  return ctx.store.db
    .prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? ORDER BY number')
    .all(ctx.workspaceId) as ChartRow[];
}

function yearStart(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start AS start FROM workspace WHERE id = ?').get(ctx.workspaceId) as { start: string } | undefined;
  return row?.start ?? '01-01';
}

function changed(row: DraftRow, reason: 'other_version' | 'version_missing'): Err {
  return err('draft_changed', { draftVersion: versionOf(row), savedBy: row.saved_by, savedAt: row.saved_at, reason });
}

/** What was typed, as it can be stored: every account of this chart, once, one side, whole Rappen. */
function typedLines(ctx: WorkspaceContext, input: SaveOpeningDraftInput): { lines: DraftLine[] } | { refusal: Err } {
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    return { refusal: err('invalid_input', { field: 'lines', reason: 'a draft holds at least one account' }) };
  }
  const lines: DraftLine[] = [];
  const seen = new Set<string>();
  for (const line of input.lines as (OpeningLineInput | null)[]) {
    if (typeof line !== 'object' || line === null || typeof line.account !== 'string' || line.account === '') {
      return { refusal: err('invalid_line', { reason: 'each line names an account' }) };
    }
    const debitMinor = line.debitMinor ?? 0;
    const creditMinor = line.creditMinor ?? 0;
    for (const [field, value] of [['debitMinor', debitMinor], ['creditMinor', creditMinor]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) {
        return { refusal: err('invalid_line', { account: line.account, field, reason: 'integer Rappen, not negative' }) };
      }
    }
    if (debitMinor > 0 && creditMinor > 0) {
      return { refusal: err('invalid_line', { account: line.account, reason: 'an opening position is one side, never both' }) };
    }
    const account = resolveAccountReference(ctx, line.account);
    if (account === undefined) return { refusal: err('unknown_account', { account: line.account }) };
    if (seen.has(account.id)) return { refusal: err('duplicate_account', { account: line.account, number: account.number }) };
    seen.add(account.id);
    lines.push({ accountId: account.id, debitMinor, creditMinor });
  }
  return { lines };
}

/** The draft as a reader sees it: every line with its account's name today, the sums, and what the post would say. */
function shown(ctx: WorkspaceContext, row: DraftRow, chart: readonly ChartRow[]) {
  const byId = new Map(chart.map((account) => [account.id, account]));
  const lines = linesOf(row).map((line) => {
    // Always there: `delete_account` refuses an account the draft names (`account_in_use`).
    const account = byId.get(line.accountId) as ChartRow;
    return {
      accountId: line.accountId,
      number: account.number,
      name: account.name,
      type: account.type,
      debitMinor: line.debitMinor,
      creditMinor: line.creditMinor,
    };
  });
  const totalDebitMinor = lines.reduce((sum, line) => sum + line.debitMinor, 0);
  const totalCreditMinor = lines.reduce((sum, line) => sum + line.creditMinor, 0);
  const difference = row.difference_account_id === null ? undefined : byId.get(row.difference_account_id);
  const answer = previewOpeningBalances(ctx, {
    asOf: row.as_of,
    lines: lines.map((line) => ({ account: line.accountId, debitMinor: line.debitMinor, creditMinor: line.creditMinor })),
    ...(row.difference_account_id !== null ? { differenceAccount: row.difference_account_id } : {}),
    ...(row.reference !== null ? { reference: row.reference } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
  });
  return {
    draftVersion: versionOf(row),
    asOf: row.as_of,
    year: fiscalYearOf(row.as_of, yearStart(ctx)),
    lines,
    differenceAccountId: row.difference_account_id,
    differenceAccountNumber: difference?.number ?? null,
    reference: row.reference,
    description: row.description,
    totalDebitMinor,
    totalCreditMinor,
    differenceMinor: totalDebitMinor - totalCreditMinor,
    // Income less expense of the lines: the result of the year so far. A profit is positive.
    resultMinor: resultSoFar(lines),
    savedBy: row.saved_by,
    savedAt: row.saved_at,
    check: answer.ok ? { bookable: true, refusal: null } : { bookable: false, refusal: answer },
  };
}

/** Income less expense of a set of lines, in Rappen: the result of the running year up to the opening's day. */
export function resultSoFar(lines: readonly { type: string; debitMinor: number; creditMinor: number }[]): number {
  return lines.reduce((sum, line) => (line.type === 'income' || line.type === 'expense' ? sum + line.creditMinor - line.debitMinor : sum), 0);
}

/**
 * Keep what was typed. The draft is replaced whole, so a caller who typed on an older version is refused
 * (`draft_changed`); one who names no version is refused where somebody else saved last, or always, as
 * `ledger.draft_check` says for every booking draft. The checks run under the write lock, so of two people who save at
 * once the second is refused.
 */
export function saveOpeningDraft(ctx: WorkspaceContext, input: SaveOpeningDraftInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    (input.asOf === undefined ? undefined : requireDate(input.asOf, 'asOf')) ??
    optionalText(input.reference, 'reference') ??
    optionalText(input.description, 'description') ??
    (input.draftVersion === undefined ? undefined : requireString(input.draftVersion, 'draftVersion')) ??
    (input.differenceAccount === undefined ? undefined : requireString(input.differenceAccount, 'differenceAccount'));
  if (guard) return guard;

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'save_opening_draft', () => {
    const typed = typedLines(ctx, input);
    if ('refusal' in typed) throw new PostingRuleAbort(typed.refusal);
    const difference = input.differenceAccount === undefined ? undefined : resolveAccountReference(ctx, input.differenceAccount);
    if (input.differenceAccount !== undefined && difference === undefined) {
      throw new PostingRuleAbort(err('unknown_account', { account: input.differenceAccount, role: 'differenceAccount' }));
    }
    const held = draftOf(ctx);
    if (held === undefined && input.draftVersion !== undefined) {
      // Booked or deleted by somebody else since: saving would bring back what they finished.
      throw new PostingRuleAbort(err('not_found', { draftVersion: input.draftVersion, reason: 'this draft was booked or deleted since; read get_opening_draft and save without a draftVersion to start a new one' }));
    }
    if (held !== undefined) {
      if (input.draftVersion === undefined) {
        if (held.saved_by !== ctx.actor || getSetting<string>(ctx, 'ledger.draft_check') === 'always') throw new PostingRuleAbort(changed(held, 'version_missing'));
      } else if (input.draftVersion !== versionOf(held)) {
        throw new PostingRuleAbort(changed(held, 'other_version'));
      }
    }
    const start = yearStart(ctx);
    const row: DraftRow = {
      id: held?.id ?? ctx.ids.next('opdraft'),
      revision: (held?.revision ?? 0) + 1,
      as_of: input.asOf ?? held?.as_of ?? firstDayOf(Number(fiscalYearOf(bookToday(ctx), start)), start),
      lines_json: JSON.stringify(typed.lines),
      difference_account_id: difference?.id ?? null,
      reference: input.reference ?? null,
      description: input.description ?? null,
      saved_by: ctx.actor,
      saved_at: ctx.clock.now(),
    };
    ctx.store.db
      .prepare(
        `INSERT INTO opening_draft (id, workspace_id, revision, as_of, lines_json, difference_account_id, reference, description, saved_by, saved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET revision = excluded.revision, as_of = excluded.as_of, lines_json = excluded.lines_json,
           difference_account_id = excluded.difference_account_id, reference = excluded.reference, description = excluded.description,
           saved_by = excluded.saved_by, saved_at = excluded.saved_at`,
      )
      .run(row.id, ctx.workspaceId, row.revision, row.as_of, row.lines_json, row.difference_account_id, row.reference, row.description, row.saved_by, row.saved_at);
    // The lines stay out of the answer: it is remembered under the key for good, and an account named in it could never be
    // deleted again, long after the draft is gone.
    const { lines, differenceAccountId, differenceAccountNumber, ...answer } = shown(ctx, row, chartOf(ctx));
    return ok({ ...answer, lineCount: lines.length });
  });
}

/** Throw the draft away. It names the version it means, so nobody deletes what somebody else typed meanwhile. */
export function deleteOpeningDraft(ctx: WorkspaceContext, input: DeleteOpeningDraftInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey') ?? requireString(input.draftVersion, 'draftVersion');
  if (guard) return guard;
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delete_opening_draft', () => {
    const refusal = deletionRefusal(ctx, input);
    if (refusal !== undefined) throw new PostingRuleAbort(refusal);
    ctx.store.db.prepare('DELETE FROM opening_draft WHERE workspace_id = ?').run(ctx.workspaceId);
    return ok({ deletedDraftVersion: input.draftVersion });
  });
}

function deletionRefusal(ctx: WorkspaceContext, input: DeleteOpeningDraftInput): Err | undefined {
  const held = draftOf(ctx);
  if (held === undefined) return err('not_found', { draftVersion: input.draftVersion });
  return versionOf(held) === input.draftVersion ? undefined : changed(held, 'other_version');
}

/** What a deletion would refuse, asked when an agent files it. */
export function prevalidateDeleteOpeningDraft(ctx: WorkspaceContext, input: DeleteOpeningDraftInput): Err | undefined {
  return requireString(input.draftVersion, 'draftVersion') ?? deletionRefusal(ctx, input);
}

/**
 * The draft, and the accounts to type on. Which accounts is `ledger.opening_accounts_listed`:
 *
 *  - `by_day` (default): on the first day of a business year the balance sheet, because income and expense start at zero
 *    there and the post refuses them; on any other day every account, because a book taken over in July has six months of
 *    income and expense behind it.
 *  - `balance_sheet` and `all`: always that.
 *
 * The setting decides what is offered, never what may be booked. An account that holds a figure in the draft is listed
 * whatever it says, so no figure is ever out of sight. Archived accounts are left out unless they hold one.
 */
export function getOpeningDraft(ctx: WorkspaceContext, input: { asOf?: string } = {}): Result {
  if (input.asOf !== undefined) {
    const guard = requireDate(input.asOf, 'asOf');
    if (guard) return guard;
  }
  const row = draftOf(ctx);
  const start = yearStart(ctx);
  const firstDay = firstDayOf(Number(fiscalYearOf(bookToday(ctx), start)), start);
  const asOf = input.asOf ?? row?.as_of ?? firstDay;
  const listing = getSetting<string>(ctx, OPENING_ACCOUNTS_LISTED_SETTING);
  const onFirstDay = asOf === firstDayOf(Number(fiscalYearOf(asOf, start)), start);
  const listed: 'balance_sheet' | 'all' = listing === 'all' || (listing !== 'balance_sheet' && !onFirstDay) ? 'all' : 'balance_sheet';
  const chart = chartOf(ctx);
  const typed = new Set(row === undefined ? [] : linesOf(row).filter((line) => line.debitMinor !== 0 || line.creditMinor !== 0).map((line) => line.accountId));
  const accounts = chart
    .filter((account) => typed.has(account.id) || (account.archived === 0 && (listed === 'all' || BALANCE_SHEET.has(account.type))))
    .map(({ id, number, name, type }) => ({ accountId: id, number, name, type }));
  return ok({
    asOf,
    year: fiscalYearOf(asOf, start),
    firstDayOfYear: onFirstDay,
    draft: row === undefined ? null : shown(ctx, row, chart),
    accountsListed: listed,
    accountsListedBy: listing,
    accounts,
    baseCurrency: baseCurrencyOf(ctx),
  });
}

/**
 * The opening was booked: the draft it came from is finished and goes, in the same transaction. A draft that says
 * something else (another day, another figure, a reference the booking lacks) is somebody's work and stays; its
 * `check` then answers `opening_balance_already_set`.
 */
export function dropBookedOpeningDraft(
  ctx: WorkspaceContext,
  booked: { asOf: string; positions: readonly { account: string; debit?: number; credit?: number }[]; reference?: string; description?: string },
): void {
  const row = draftOf(ctx);
  if (row === undefined || row.as_of !== booked.asOf) return;
  if (row.reference !== null && row.reference !== booked.reference) return;
  if (row.description !== null && row.description !== booked.description) return;
  const typed = linesOf(row).filter((line) => line.debitMinor !== 0 || line.creditMinor !== 0);
  if (typed.length !== booked.positions.length) return;
  const net = new Map(booked.positions.map((line) => [line.account, (line.debit ?? 0) - (line.credit ?? 0)]));
  if (!typed.every((line) => net.get(line.accountId) === line.debitMinor - line.creditMinor)) return;
  ctx.store.db.prepare('DELETE FROM opening_draft WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
}
