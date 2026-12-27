/**
 * D344 part 2 (US-A16.22) in the reminder run: what more time on an invoice does to an item somebody already proposed.
 *
 * The proposal froze the due day it saw. When that day has moved since (more time given, or taken back), issue judges
 * the item again on the day of the letter: late enough for its level, it goes out naming the agreed day and counting
 * from it; otherwise it leaves the run, as a paid one does. An item whose day has not moved is not touched at all.
 */

import type { OpenItem } from '../debtors/index.js';
import { daysPastDue } from '../debtors/dueDay.js';

export type MoreTimeVerdict = { readonly drop: true } | { readonly drop: false; readonly dueDate: string | null; readonly daysOverdue: number };

/**
 * `live` is the invoice's open item as of today (its `dueDate` is the day agreed now), `minDays` the lateness the
 * item's level asks for. Null when the due day is the one the proposal saw.
 */
export function moreTimeVerdict(
  item: { readonly due_date: string | null },
  live: OpenItem | undefined,
  letterDay: string,
  minDays: number,
): MoreTimeVerdict | null {
  if (live === undefined || live.dueDate === item.due_date) return null;
  const daysOverdue = daysPastDue(live.dueDate, letterDay);
  // A run may be dated before today: late on the letter's own day is what counts, and late today as well.
  if (!live.overdue || daysOverdue < Math.max(1, minDays)) return { drop: true };
  return { drop: false, dueDate: live.dueDate, daysOverdue };
}
