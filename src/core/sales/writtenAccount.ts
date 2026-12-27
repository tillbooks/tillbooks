/**
 * The account a draft or order line was written with (`written_account_id`; VAT benchmark of 26.12.2026, error V7).
 *
 * ONE definition: what `revenueAccountFor` answered for the line at the moment its item (or its free text) came onto it.
 * It is the engine's, never read from a call, and the issue compares it with what `revenueAccountFor` answers then
 * (`draftAccount.ts`). NULL: a line from before the column, a credit note's line (it books through its attribution), or a
 * line on the default account while `invoices.draft_account_default_change` = `follow`. Such a line is never asked about.
 *
 * Every write of the column is here or in the line writer (`lineWriter.ts`: the two INSERTs and the rewrite);
 * `test/vat/written-account.test.mjs` holds that. A path that knows better than "fresh" says so with `WRITTEN`.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { activitiesByAccount } from './draftAccount.js';
import { bookToday } from './documentNumbering.js';
import { defaultRevenueAccountId, ownRevenueAccountFor, revenueAccountFor } from './revenueAccount.js';

export const DRAFT_ACCOUNT_COPY_KEY = 'invoices.draft_account_copy';
export const DRAFT_ACCOUNT_DEFAULT_CHANGE_KEY = 'invoices.draft_account_default_change';

/** The stamp a path hands to the line writer: an account, or null for none. Absent: the line is stamped afresh. A symbol, so no call can send it. */
export const WRITTEN: unique symbol = Symbol('till.sales.writtenAccount');

/** `WRITTEN` of a line, to spread onto the line a path builds from it. */
export function writtenOf(line: object | null | undefined): { [WRITTEN]?: string | null } {
  const value = (line as { [WRITTEN]?: string | null } | null | undefined)?.[WRITTEN];
  return value === undefined ? {} : { [WRITTEN]: value };
}

interface AccountLine {
  item_id: string | null;
  account_override_id?: string | null;
}

/** The stamp of a line that is written now. */
export function freshStamp(ctx: WorkspaceContext, line: AccountLine): string | null {
  const own = ownRevenueAccountFor(ctx, line);
  if (own !== undefined) return own;
  return getSetting<string>(ctx, DRAFT_ACCOUNT_DEFAULT_CHANGE_KEY) === 'follow' ? null : (defaultRevenueAccountId(ctx) ?? null);
}

/** A stored line a copy is made of: a `document_line` or a `so_line`. */
export interface WrittenSource {
  written_account_id?: string | null;
  revenue_account_id?: string | null;
  document_id?: string;
  position?: number;
}

/**
 * The stamp of a copy, to spread onto it. Under `source` (default) the copy means what its source meant: the account an
 * issued source booked, else the source's own stamp (none stays none). Under `own_day` the copy is stamped on its own day.
 */
export function copiedStamp(ctx: WorkspaceContext, row: WrittenSource): { [WRITTEN]?: string | null } {
  if (getSetting<string>(ctx, DRAFT_ACCOUNT_COPY_KEY) === 'own_day') return {};
  // A container line that charged a deposit booked the deposit account, which is no account of its item.
  const booked = row.revenue_account_id != null && !chargedDeposit(ctx, row) ? row.revenue_account_id : null;
  return { [WRITTEN]: booked ?? row.written_account_id ?? null };
}

function chargedDeposit(ctx: WorkspaceContext, row: WrittenSource): boolean {
  if (row.document_id === undefined || row.position === undefined) return false;
  return ctx.store.db.prepare('SELECT 1 FROM container_deposit WHERE workspace_id = ? AND document_id = ? AND position = ?').get(ctx.workspaceId, row.document_id, row.position) !== undefined;
}

/** A stored line as a rewrite finds it (`SELECT *`). */
export interface StampedLine extends AccountLine {
  id: string;
  written_account_id?: string | null | undefined;
}

/** A line of a rewrite: its item, the stored line it is (when it is one), and the gone lines it could be as well (`LineSuccession.twins`). */
export interface NextLine {
  itemId: string | null;
  id: string | undefined;
  twins?: readonly string[] | undefined;
}

/**
 * The stamps of a rewrite, by index: an account, null for none, undefined for a fresh one.
 *
 * A line that is a stored one and names the same item keeps its stamp, unless nobody named it and a stored line is gone
 * that it could be as well. The match that gave the line its id says so (`draftLineMatch.ts`), so there is one definition of «reads the same». The other lines take the stamps that are left of their
 * item, in order when there are as many as lines. Where the order says nothing (`undecided`), a line takes a stamp the
 * issue would ask about, so a move is never hidden. A line of an item the draft did not have is stamped afresh.
 */
export function carriedStamps(ctx: WorkspaceContext, stored: readonly StampedLine[], next: readonly NextLine[]): (string | null | undefined)[] {
  const byId = new Map(stored.map((s) => [s.id, s]));
  const same = (n: NextLine): StampedLine | undefined => {
    const was = n.id === undefined ? undefined : byId.get(n.id);
    return was !== undefined && was.item_id === n.itemId ? was : undefined;
  };
  const stayed = new Set(next.flatMap((n) => same(n)?.id ?? []));
  const left = new Map<string | null, StampedLine[]>();
  for (const s of stored) {
    if (stayed.has(s.id)) continue;
    // A free line that books on an override (billed hours) is not the free line somebody typed instead.
    if (s.item_id === null && s.account_override_id != null) continue;
    left.set(s.item_id, [...(left.get(s.item_id) ?? []), s]);
  }
  const takers = new Map<string | null, number>();
  for (const n of next) if (same(n) === undefined) takers.set(n.itemId, (takers.get(n.itemId) ?? 0) + 1);
  const nth = new Map<string | null, number>();
  return next.map((n) => {
    const was = same(n);
    const gone = left.get(n.itemId) ?? [];
    const matched = gone.length === (takers.get(n.itemId) ?? 0);
    if (was !== undefined) {
      const twins = matched ? [] : gone.filter((s) => n.twins?.includes(s.id) === true);
      return twins.length === 0 ? (was.written_account_id ?? null) : undecided(ctx, was, [was, ...twins]);
    }
    const at = nth.get(n.itemId) ?? 0;
    nth.set(n.itemId, at + 1);
    if (gone.length === 0) return undefined;
    if (matched) return (gone[at] as StampedLine).written_account_id ?? null;
    // Only lines from before the column: as many stay without as there were, one more is a new line.
    if (gone.every((s) => s.written_account_id == null) && at >= gone.length) return undefined;
    return undecided(ctx, { item_id: n.itemId }, gone);
  });
}

/**
 * Of several stored lines a line may be, the stamp the issue asks about: of another Tätigkeit than today's account, else
 * another account, else any. An account that is archived or gone is never asked about (`planDraftAccounts`), so it comes last.
 */
function undecided(ctx: WorkspaceContext, line: AccountLine, candidates: readonly StampedLine[]): string | null {
  const today = revenueAccountFor(ctx, line);
  const known = candidates.flatMap((s) => s.written_account_id ?? []);
  const live = ctx.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND id = ? AND archived = 0');
  const others = known.filter((s) => s !== today && live.get(ctx.workspaceId, s) !== undefined);
  if (others.length === 0) return known.find((s) => s === today) ?? known[0] ?? null;
  const activity = today === undefined ? null : activitiesByAccount(ctx, bookToday(ctx));
  return others.find((s) => activity !== null && activity.get(s)?.id !== activity.get(today as string)?.id) ?? (others[0] as string);
}

/** The account a line without an item account books on (billed hours, a fee), with its stamp. Unchanged: nothing is written. */
export function setAccountOverride(ctx: WorkspaceContext, lineId: string, accountId: string): void {
  const line = ctx.store.db.prepare('SELECT item_id, account_override_id FROM document_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lineId) as AccountLine | undefined;
  if (line === undefined || line.account_override_id === accountId) return;
  ctx.store.db
    .prepare('UPDATE document_line SET account_override_id = ?, written_account_id = ? WHERE workspace_id = ? AND id = ?')
    .run(accountId, freshStamp(ctx, { item_id: line.item_id, account_override_id: accountId }), ctx.workspaceId, lineId);
}

/** The take of an item's new account (`document_item_changes_apply`): whoever took it is not asked again. Answers the rows changed. */
export function takeAccount(ctx: WorkspaceContext, lineId: string, accountId: string): number {
  return ctx.store.db.prepare('UPDATE document_line SET filled_account_id = ?, written_account_id = ? WHERE workspace_id = ? AND id = ?').run(accountId, accountId, ctx.workspaceId, lineId).changes;
}

/** The engine's own marks of a line, which no payload carries, as a restored state of the draft had them. */
export function restoreLineMarks(ctx: WorkspaceContext, documentId: string, line: { id: string; source_line_position?: unknown; account_override_id?: unknown; written_account_id?: unknown }): void {
  ctx.store.db
    .prepare('UPDATE document_line SET source_line_position = ?, account_override_id = ?, written_account_id = ? WHERE workspace_id = ? AND document_id = ? AND id = ?')
    .run((line.source_line_position ?? null) as number | null, (line.account_override_id ?? null) as string | null, (line.written_account_id ?? null) as string | null, ctx.workspaceId, documentId, line.id);
}
