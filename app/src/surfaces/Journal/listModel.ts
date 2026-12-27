/**
 * What stands on the Journal's screen, line by line, decided here and drawn in `JournalList.tsx`: the day heads, the
 * folds and their entries, where a date stands and where the one above it already said it, and where an account shows
 * its name (`journal.account_names`). Pure: the engine's answers in, lines out, no figure computed.
 */
import { accountNamer, type AccountNames } from '../../lib/accountNames';
import type { JournalEntry, JournalFold, JournalItem, JournalSideAccount } from './types';

export interface NameShown {
  readonly debit: boolean;
  readonly credit: boolean;
}
export type JournalLine =
  | { readonly t: 'group'; readonly key: string; readonly date: string | null; readonly count: number; readonly open: boolean }
  | { readonly t: 'entry'; readonly entry: JournalEntry; readonly names: NameShown; readonly showDate: boolean; readonly inFold: boolean }
  | { readonly t: 'fold'; readonly fold: JournalFold; readonly open: boolean; readonly names: NameShown; readonly showDate: boolean }
  | { readonly t: 'more'; readonly fold: string | null; readonly shown: number; readonly of: number };

/** The rows of an opened fold as loaded so far. */
export interface FoldRows {
  readonly entries: readonly JournalEntry[];
  readonly nextCursor: string | null;
}

export interface LineInput {
  readonly items: readonly JournalItem[];
  /** How many items there are in all, loaded or not. */
  readonly itemCount: number;
  readonly drafts: readonly JournalEntry[];
  readonly days: ReadonlyMap<string, number>;
  /** The day book: entries stand under their day. Off while a column sorts, and in the folded layout. */
  readonly byDay: boolean;
  readonly closed: ReadonlySet<string>;
  readonly openFolds: ReadonlySet<string>;
  readonly foldRows: ReadonlyMap<string, FoldRows>;
  readonly names: AccountNames;
  /** A list sorted by something else than the day says the date on every line: a run of one day means nothing there. */
  readonly everyDate?: boolean;
  /** The booking open below its row says its accounts there, so the row does not. */
  readonly openEntryId: string | null;
}

export const DRAFTS_KEY = 'drafts';

export function linesOf(input: LineInput): JournalLine[] {
  const out: JournalLine[] = [];
  const named = accountNamer(input.names);
  let lastDate: string | null = null;
  const shows = (account: JournalSideAccount | null | undefined): boolean => account !== null && account !== undefined && named(account.accountId);
  const dated = (date: string): boolean => {
    const first = input.everyDate === true || date !== lastDate;
    lastDate = date;
    return first;
  };
  const entryLine = (entry: JournalEntry, inFold: boolean): void => {
    const open = entry.id === input.openEntryId;
    const names = inFold || open ? { debit: false, credit: false } : { debit: shows(entry.debitAccount), credit: shows(entry.creditAccount) };
    // The opened row and a draft say their day whatever stands above them.
    if (open || entry.status !== 'posted') lastDate = null;
    out.push({ t: 'entry', entry, names, showDate: dated(entry.date), inFold });
    if (open || entry.status !== 'posted') lastDate = null;
  };

  if (input.drafts.length > 0) {
    const open = !input.closed.has(DRAFTS_KEY);
    if (input.byDay) out.push({ t: 'group', key: DRAFTS_KEY, date: null, count: input.drafts.length, open });
    if (open || !input.byDay) for (const draft of input.drafts) entryLine(draft, false);
  }
  let day: string | null = null;
  for (const item of input.items) {
    if ('fold' in item) {
      const { fold } = item;
      const open = input.openFolds.has(fold.key);
      const oneDay = fold.from === fold.to;
      const range = oneDay ? fold.to : `${fold.from}/${fold.to}`;
      out.push({ t: 'fold', fold, open, names: { debit: shows(fold.debitAccount), credit: shows(fold.creditAccount) }, showDate: dated(range) });
      if (!open) continue;
      const rows = input.foldRows.get(fold.key);
      if (rows === undefined) continue;
      if (!oneDay) lastDate = null;
      for (const entry of rows.entries) entryLine(entry, true);
      if (rows.nextCursor !== null) out.push({ t: 'more', fold: fold.key, shown: rows.entries.length, of: fold.count });
      if (!oneDay) lastDate = null;
      continue;
    }
    const { entry } = item;
    if (input.byDay && entry.date !== day) {
      day = entry.date;
      out.push({ t: 'group', key: day, date: day, count: input.days.get(day) ?? 0, open: !input.closed.has(day) });
    }
    if (input.byDay && input.closed.has(entry.date)) continue;
    entryLine(entry, false);
  }
  if (input.items.length < input.itemCount) out.push({ t: 'more', fold: null, shown: input.items.length, of: input.itemCount });
  return out;
}
