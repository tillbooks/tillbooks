/**
 * What one source read in two ways leaves for the check before filing (A43 §2a), read from the rows and the books as they
 * stand; nothing here is stored:
 *
 *  - `waiting`: events of a reading nobody has said anything about.
 *  - `both_booked`: two readings have events on the same day on the books, and nobody said that both have sales of their
 *    own (a book from before, or `settlement.same_event_again` = `book`). Read as the books stood through the period's last
 *    day: a double reversed in the next quarter stays named in the one whose return shows it.
 *
 * What stands outside is a list a person looks through, not a finding: a right answer would leave one for ever.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { isPayoutKind, ReadingBook } from './readings.js';
import type { HeldDay } from './readings.js';

export interface ReadingFinding {
  system: string;
  processor: string;
  what: 'waiting' | 'both_booked';
  readings: string[];
  from: string;
  to: string;
  days: number;
  events: number;
  amountMinor: number;
}

interface Dated {
  day: string;
  events: number;
  amountMinor: number;
}

function summed(list: readonly Dated[]): Pick<ReadingFinding, 'from' | 'to' | 'days' | 'events' | 'amountMinor'> {
  const days = [...new Set(list.map((d) => d.day))].sort();
  return { from: days[0] as string, to: days[days.length - 1] as string, days: days.length, events: list.reduce((s, d) => s + d.events, 0), amountMinor: list.reduce((s, d) => s + d.amountMinor, 0) };
}

export function readingFindingsOf(ctx: WorkspaceContext, periodStart: string, periodEnd: string): ReadingFinding[] {
  const out: ReadingFinding[] = [];
  const inPeriod = (d: { day: string }): boolean => d.day >= periodStart && d.day <= periodEnd;
  const sources = ctx.store.db
    .prepare(
      `SELECT source_system AS system, source_processor AS processor FROM settlement_feed_event WHERE workspace_id = ?
       UNION SELECT source_system, source_processor FROM settlement_reading_row WHERE workspace_id = ? ORDER BY 1, 2`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as { system: string; processor: string }[];
  for (const { system, processor } of sources) {
    const book = new ReadingBook(ctx, system, processor);
    const rows = book.rows(['waiting']).filter((r) => !isPayoutKind(r.kind) && inPeriod(r));
    const waiting = new Map<string, Dated[]>();
    for (const r of rows) waiting.set(r.reading, [...(waiting.get(r.reading) ?? []), { day: r.day, events: 1, amountMinor: r.amountMinor }]);
    for (const [reading, list] of waiting) out.push({ system, processor, what: 'waiting', readings: [reading], ...summed(list) });
    if ([...book.held().values()].filter((n) => n > 0).length < 2) continue;
    const held = book.heldDays(true, periodEnd).filter(inPeriod);
    out.push(...bothBooked(book, held).map((f) => ({ system, processor, ...f })));
  }
  return out;
}

/** The days on which two readings each have events, unless one of them was said to stand beside the others. */
function bothBooked(book: ReadingBook, held: readonly HeldDay[]): Pick<ReadingFinding, 'what' | 'readings' | 'from' | 'to' | 'days' | 'events' | 'amountMinor'>[] {
  const beside = (reading: string): boolean => book.standing().get(reading)?.answer === 'beside';
  const byDay = new Map<string, HeldDay[]>();
  for (const h of held) if (h.events > 0) byDay.set(h.day, [...(byDay.get(h.day) ?? []), h]);
  const groups = new Map<string, HeldDay[]>();
  for (const list of byDay.values()) {
    if (list.filter((h) => !beside(h.reading)).length < 2) continue;
    const key = list.map((h) => h.reading).sort().join(' ');
    groups.set(key, [...(groups.get(key) ?? []), ...list]);
  }
  return [...groups].map(([key, list]) => ({ what: 'both_booked' as const, readings: key.split(' '), ...summed(list) }));
}
