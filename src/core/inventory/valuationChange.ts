/**
 * J06, THE CHANGE A VALUATION RUN BOOKS: what the ledger says today, measured in one place (a leaf module: it reads
 * rows and imports leaves only, `stockAccount.ts` and what is known of write-downs, so the approval card can ask it without a module cycle).
 *
 * `stockChange` is the one arithmetic of the change, for a book with one stock account (`severalStockAccounts`, the gate,
 * is asked before it everywhere). `inventoryValuationPost` books exactly what it returns, and
 * every reader that names the change BEFORE it is booked (the run payload of a draft, the approval card) asks the same
 * function through `runChange`. The draft row itself never stores an amount: `delta_rappen` stays 0 until the run is
 * posted, because the change depends on what the books hold at that moment (another run posted in between moves it).
 * A waiting Vorschlag to post a draft is pinned to the change per account as well (`pinnedRunChange`, D309): what the
 * approval books is what the card showed, or nothing.
 *
 * Read-only, §H-TENANT on every query, integer Rappen throughout.
 */

import type { WorkspaceContext } from '../context.js';
import { firstRunWithoutStock, openStockEntries, severalStockAccounts, stockAccountBySetting, stockChange } from './stockAccount.js';
import type { AccountChange, ChangePart, RunScope, StockAccountInUse, StockEntryWord } from './stockAccount.js';
import { isOldRun, writeDownFingerprint } from './writedownFacts.js';
import { openWriteDowns } from './writedownQuestion.js';

/**
 * The GL balance of one account at a cut-off, in integer Rappen: the signed sum of posted base
 * debits minus base credits for entries dated on or before `asOf` (§H-TENANT). For an asset control
 * account this is the carrying value; the sign convention is debit-positive, which is what the delta
 * math below assumes when it debits the inventory account to RAISE the figure.
 */
export function glBalanceAt(ctx: WorkspaceContext, accountId: string, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(ctx.workspaceId, accountId, asOf) as { net: number };
  return row.net;
}

/**
 * A cheap fingerprint of the movement ledger up to a cut-off, for stale-draft detection (US-J06.7).
 * If any movement or write-down is added, removed or re-cost between a draft's calculation and its post, this string
 * changes and the post is refused with `stale_draft` rather than posting a figure the operator never
 * reviewed. Scoped by workspace and cut-off, so a later-dated movement never invalidates an older run.
 */
export function ledgerFingerprint(ctx: WorkspaceContext, asOf: string): string {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(MAX(created_at), '') AS mx, COALESCE(SUM(qty), 0) AS sq,
              COALESCE(SUM(COALESCE(unit_cost_minor, 0)), 0) AS sc,
              COALESCE(SUM(COALESCE(cost_amount_minor, 0)), 0) AS sa
         FROM stock_movement WHERE workspace_id = ? AND moved_at <= ?`,
    )
    .get(ctx.workspaceId, asOf) as { n: number; mx: string; sq: number; sc: number; sa: number };
  return `${row.n}:${row.mx}:${row.sq}:${row.sc}:${row.sa}${takenBackFingerprint(ctx, asOf)}${writeDownFingerprint(ctx, asOf)}`;
}

/**
 * The cancelled receipts and the supplier returns taken back up to a cut-off, when there are any. A draft calculated before
 * their pairs were read as such carries no such part, so its post is refused and it is calculated again instead of booking
 * the old figure.
 */
function takenBackFingerprint(ctx: WorkspaceContext, asOf: string): string {
  const part = (name: string, table: 'goods_receipt_doc_line' | 'supplier_return_line'): string => {
    const { n } = ctx.store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${table} l
           JOIN stock_movement m ON m.workspace_id = l.workspace_id AND m.id = l.reversal_movement_id
          WHERE l.workspace_id = ? AND m.moved_at <= ?`,
      )
      .get(ctx.workspaceId, asOf) as { n: number };
    return n === 0 ? '' : `|${name}:${n}`;
  };
  return part('cr', 'goods_receipt_doc_line') + part('sr', 'supplier_return_line');
}

/**
 * What a run's row says about its scope: its cut-off, its stock account, and the words given with the draft. A draft of a
 * version before the rule names its stock account in its lines, and without a line it is the one of the setting. Null when
 * that names no account: nothing can be worked out then.
 */
export function scopeOfRun(ctx: WorkspaceContext, run: { id: string; as_of: string; control_account_id: string | null; stock_entries_json: string | null }): RunScope | null {
  const db = ctx.store.db;
  const line = db.prepare('SELECT control_account_id AS id FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ? LIMIT 1').get(ctx.workspaceId, run.id) as { id: string } | undefined;
  const controlAccountId = run.control_account_id ?? line?.id ?? stockAccountBySetting(ctx).accountId;
  if (controlAccountId === null) return null;
  return { asOf: run.as_of, controlAccountId, words: run.stock_entries_json === null ? [] : (JSON.parse(run.stock_entries_json) as StockEntryWord[]), noStock: line === undefined };
}

/** What `runChange` reads of a run. */
export interface RunChangeRow {
  id: string;
  as_of: string;
  status: string;
  delta_rappen: number;
  ledger_fingerprint: string | null;
  control_account_id: string | null;
  stock_entries_json: string | null;
  change_parts_json: string | null;
}

/**
 * True when the movement ledger or a write-down changed since the draft was calculated, or an older version left the draft
 * behind (it knows no write-downs): the post refuses it (`stale_draft`). A list hands
 * in its own `fingerprintAt`, so drafts at one cut-off scan the movements once.
 */
export function isStaleDraft(ctx: WorkspaceContext, run: RunChangeRow, fingerprintAt = (asOf: string): string => ledgerFingerprint(ctx, asOf)): boolean {
  return run.status === 'draft' && ((run.ledger_fingerprint !== null && run.ledger_fingerprint !== fingerprintAt(run.as_of)) || isOldRun(ctx, run.id));
}

/** `ledgerFingerprint`, read once per cut-off: for one read-only pass over many runs. */
export function fingerprintsOnce(ctx: WorkspaceContext): (asOf: string) => string {
  const seen = new Map<string, string>();
  return (asOf) => {
    const known = seen.get(asOf) ?? ledgerFingerprint(ctx, asOf);
    seen.set(asOf, known);
    return known;
  };
}

/** What a draft's post would book now, or the stock accounts it is refused for. Null when no account can be named. */
function draftChange(ctx: WorkspaceContext, run: RunChangeRow): { several: StockAccountInUse[] } | { several: null; scope: RunScope; change: AccountChange } | null {
  const scope = scopeOfRun(ctx, run);
  if (scope === null) return null;
  const several = severalStockAccounts(ctx, scope.controlAccountId);
  if (several !== null) return { several };
  const { value } = ctx.store.db
    .prepare('SELECT COALESCE(SUM(value_rappen), 0) AS value FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ?')
    .get(ctx.workspaceId, run.id) as { value: number };
  return { several: null, scope, change: stockChange(ctx, value, scope) };
}

/**
 * The change a run stands for. A posted or reversed run: the amount it booked, from its row. A draft: the amount a
 * post would book now. A stale draft, and one in a book with several stock accounts: null, because the post refuses it, so
 * no amount can be promised.
 */
export function runChange(
  ctx: WorkspaceContext,
  run: RunChangeRow,
  fingerprintAt?: (asOf: string) => string,
): { deltaRappen: number | null; stale: boolean; parts: ChangePart[]; several?: StockAccountInUse[] } {
  if (run.status !== 'draft') return { deltaRappen: run.delta_rappen, stale: false, parts: run.change_parts_json === null ? [] : (JSON.parse(run.change_parts_json) as ChangePart[]) };
  if (isStaleDraft(ctx, run, fingerprintAt)) return { deltaRappen: null, stale: true, parts: [] };
  const now = draftChange(ctx, run);
  if (now === null) return { deltaRappen: null, stale: false, parts: [] };
  if (now.several !== null) return { deltaRappen: null, stale: false, parts: [], several: now.several };
  return { deltaRappen: now.change.delta, stale: false, parts: now.change.parts };
}

/** What the change is made of beside the goods, for a run id: what the approval card names under the amount. */
export function valuationRunChangeParts(ctx: WorkspaceContext, runId: string): ChangePart[] {
  const run = changeRowOf(ctx, runId);
  return run === undefined || asksFirst(ctx, run) ? [] : runChange(ctx, run).parts;
}

/**
 * True when the post would ask instead of booking: an entry made by hand since the draft has no word yet (§12), or an older
 * version wrote goods down in between and nobody said what they are worth (§11.12). Or refuse, because the draft carries a word
 * nothing would keep (`firstRunWithoutStock`). A book the gate refuses is not asked.
 */
function asksFirst(ctx: WorkspaceContext, run: RunChangeRow): boolean {
  if (run.status !== 'draft') return false;
  const now = draftChange(ctx, run);
  if (now === null || now.several !== null) return false;
  if (now.scope.words.length > 0 && firstRunWithoutStock(ctx, now.scope)) return true;
  return openWriteDowns(ctx, run.as_of).length > 0 || openStockEntries(ctx, now.change, now.scope).length > 0;
}

/** `runChange` for a run id: the amount the approval card names, or null when there is none to promise. */
export function valuationRunChangeRappen(ctx: WorkspaceContext, runId: string): number | null {
  const run = changeRowOf(ctx, runId);
  return run === undefined || asksFirst(ctx, run) ? null : runChange(ctx, run).deltaRappen;
}

function changeRowOf(ctx: WorkspaceContext, runId: string): RunChangeRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, as_of, status, delta_rappen, ledger_fingerprint, control_account_id, stock_entries_json, change_parts_json FROM inventory_valuation_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as RunChangeRow | undefined;
}

/**
 * What a Vorschlag to post this run is pinned to beside the run's own content (D309): the change per control account a
 * draft's post would book now and the reasons it is made of, null once the post would refuse the draft. Another run posted or reversed, a movement,
 * an entry made by hand on a stock account: whatever moves an amount moves the pin, and one taken back in full moves it back.
 */
export function pinnedRunChange(ctx: WorkspaceContext, runId: string): readonly { accountId: string; delta: number; parts: string[] }[] | null {
  const run = changeRowOf(ctx, runId);
  if (run === undefined || run.status !== 'draft' || isStaleDraft(ctx, run) || asksFirst(ctx, run)) return null;
  const now = draftChange(ctx, run);
  if (now === null || now.several !== null) return null;
  const { accountId, delta, parts } = now.change;
  return [{ accountId, delta, parts: parts.map((p) => `${p.kind}:${p.amountRappen}:${p.booked}:${p.entryId ?? p.voucherId ?? p.runAsOf}`) }];
}
