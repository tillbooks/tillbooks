/** The answers the Journal page asks for, built from the rows a test names: `journal_summary` and the drafts' `list_journal`. */
import type { JournalEntry, JournalFold, JournalHeadValues } from './types';

const NO_VALUES: JournalHeadValues = { text: [], debit: [], credit: [], amount: [], receipt: [] };

export function summaryOf(rows: readonly (JournalEntry | { fold: JournalFold })[] = [], over: Record<string, unknown> = {}) {
  const days = new Map<string, number>();
  let count = 0;
  for (const row of rows) {
    if ('fold' in row) {
      count += row.fold.count;
      continue;
    }
    count += 1;
    days.set(row.date, (days.get(row.date) ?? 0) + 1);
  }
  return {
    ok: true as const,
    count,
    total: count,
    days: [...days].map(([date, n]) => ({ date, count: n })),
    values: NO_VALUES,
    baseCurrency: 'CHF',
    items: rows.map((row) => ('fold' in row ? row : { entry: row })),
    itemCount: rows.length,
    nextCursor: null,
    ...over,
  };
}
