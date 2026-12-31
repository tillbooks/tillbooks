/**
 * WHICH ENTRIES BOOKED A CARD PAYOUT. Read by what learns from past bookings (`banking/pastBookings.ts`).
 *
 * The entry a payout's bank line was booked by is found by the marks its booking left on the sales (`markBookedMembers`),
 * one group per line and moment:
 *  1. a mark names the line's own entry (a sale booked with it);
 *  2. every sale went to an entry of an earlier period: the last booking to accounts the named line had by that moment;
 *  3. the same in a restored company, where the reason still names the line by its old id: the booking was written in the
 *     transaction of the marks, so it is the last booking to accounts just before them.
 * READS only, §H-TENANT on every query. Two plain reads joined here: in SQL the lines have no index to join on.
 */
import type { Database } from 'better-sqlite3';
import type { WorkspaceContext } from '../context.js';

/** How the booking of a payout's bank line opens the reason of the marks it leaves (`bankBooking.ts`); the line's id follows. */
export const PAYOUT_MARK = 'booked with bank line ';

interface Booking {
  line: string;
  entry_id: string;
  at: string;
}

/** The marks are written in the transaction of the booking, right after it. */
const SAME_BOOKING_MS = 60_000;

/** The last of these bookings (oldest first) that was written by `at`. */
function lastBy(bookings: readonly Booking[], at: string): Booking | undefined {
  let low = 0;
  let high = bookings.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (bookings[mid]!.at <= at) low = mid + 1;
    else high = mid;
  }
  return bookings[low - 1];
}

function payoutEntries(db: Database, ws: string): Set<string> {
  const found = new Set<string>();
  const marks = db
    .prepare('SELECT DISTINCT substr(reason, ?) AS line, at, entry_id FROM settlement_event_override WHERE workspace_id = ? AND entry_id IS NOT NULL AND substr(reason, 1, ?) = ?')
    .all(PAYOUT_MARK.length + 1, ws, PAYOUT_MARK.length, PAYOUT_MARK) as { line: string; at: string; entry_id: string }[];
  const groups = new Map<string, { line: string; at: string; entries: string[] }>();
  for (const m of marks) {
    const key = `${m.at} ${m.line}`;
    const group = groups.get(key) ?? { line: m.line, at: m.at, entries: [] };
    group.entries.push(m.entry_id);
    groups.set(key, group);
  }
  const open = [...groups.values()].filter((g) => !g.entries.some((id) => found.has(id)));
  if (open.length === 0) return found;
  const bookings = db
    .prepare("SELECT bank_txn_id AS line, entry_id, created_at AS at FROM bank_line_decision WHERE workspace_id = ? AND target_kind = 'accounts' AND entry_id IS NOT NULL ORDER BY created_at, rowid")
    .all(ws) as Booking[];
  const entries = new Set(bookings.map((b) => b.entry_id));
  const byLine = new Map<string, Booking[]>();
  for (const b of bookings) byLine.set(b.line, [...(byLine.get(b.line) ?? []), b]);
  const known = db.prepare('SELECT 1 FROM bank_txn WHERE workspace_id = ? AND id = ?');
  for (const group of open) {
    const own = group.entries.filter((id) => entries.has(id));
    if (own.length > 0) {
      for (const id of own) found.add(id);
      continue;
    }
    const ofLine = byLine.get(group.line);
    const last = lastBy(ofLine ?? bookings, group.at);
    if (last === undefined) continue;
    if (ofLine === undefined && (known.get(ws, group.line) !== undefined || Date.parse(group.at) - Date.parse(last.at) > SAME_BOOKING_MS)) continue;
    found.add(last.entry_id);
  }
  return found;
}

export function payoutEntryIds(ctx: WorkspaceContext): ReadonlySet<string> {
  return payoutEntries(ctx.store.db, ctx.workspaceId);
}
