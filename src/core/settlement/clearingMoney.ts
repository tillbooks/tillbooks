/**
 * WHOSE MONEY STANDS ON A CLEARING ACCOUNT (A42 section 18): kept when it is booked, compared when it is asked.
 *
 *  - `noteClearing`: one row per entry, source and account (`settlement_clearing_entry`), in the transaction that posts the
 *    entry. Its source always gets one, with 0 where the entry leaves nothing on the account. An entry that pays another source
 *    gets one for that source as well. What a kind books on its other side gets none, whatever the list says later.
 *  - `clearingAccountNoted`: the account an entry was booked on, as a fact (`clearingAccountsNoted` for many at once).
 *  - `bookedMoneyOn`: what each of TILL's bookings of a source did to one account. A caller offers that money only where nothing else put
 *    any there, so whatever nobody thought of withholds the offer.
 *
 * OLD BOOKS. An entry without any row is from before they were kept, when every booking stood on the account the template named at
 * that moment. The changes of the template keep that moment, so it is read, not guessed (`TemplatesThen`). Two changes in the same
 * millisecond, a history that starts later, a payment nobody kept the amount of: `unknown`, and an unknown is named, never 0.
 *
 * This module reads no list of days: the lists are read with it (`clearingDays.ts`), and a list changed today says nothing about
 * what was booked before.
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { isLiveNow } from '../ledger/reversalChain.js';

interface Source {
  system: string;
  processor: string;
}

/** What an entry pays for another source, on that source's account. Debit positive. */
export interface PaidFor {
  of: Source;
  accountId: string;
  amountMinor: number;
}

const movedOn = (ctx: WorkspaceContext, entryId: string, accountId: string): number =>
  (
    ctx.store.db
      .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS minor FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ?')
      .get(ctx.workspaceId, entryId, accountId) as { minor: number }
  ).minor;

/** INSIDE the transaction that posted the entry, or that linked it (`linkId`: the row of a person's link, which can be taken back). */
export function noteClearing(ctx: WorkspaceContext, entryId: string, own: Source & { accountId: string }, pays: readonly PaidFor[] = [], linkId: string | null = null): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO settlement_clearing_entry (id, workspace_id, entry_id, source_system, source_processor, account_id, amount_minor, link_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  const write = (s: Source, accountId: string, minor: number): void => void insert.run(ctx.ids.next('stlclm'), ctx.workspaceId, entryId, s.system, s.processor, accountId, minor, linkId, now);
  const paid = new Map<string, PaidFor>();
  for (const p of pays) {
    const key = JSON.stringify([p.of.system, p.of.processor, p.accountId]);
    paid.set(key, { ...p, amountMinor: p.amountMinor + (paid.get(key)?.amountMinor ?? 0) });
  }
  const others = [...paid.values()];
  // The lines say what the entry left there; a payment that stands on the same account is the other source's part of it.
  write(own, own.accountId, movedOn(ctx, entryId, own.accountId) - others.reduce((sum, p) => sum + (p.accountId === own.accountId ? p.amountMinor : 0), 0));
  for (const p of others) write(p.of, p.accountId, p.amountMinor);
}

/** `o`: a mark or a link nobody took back. One made again is a row of its own. */
export const NOT_TAKEN_BACK = `NOT EXISTS (SELECT 1 FROM settlement_event_override w WHERE w.workspace_id = @ws AND w.source_system = o.source_system AND w.source_processor = o.source_processor
                      AND w.event_id = o.event_id AND w.entry_id = o.entry_id AND w.resolution = 'withdraw_handled' AND w.rowid > o.rowid)`;
/** `r`: a row whose link, if it has one, stands. */
const LINK_STANDS = `(r.link_id IS NULL OR EXISTS (SELECT 1 FROM settlement_event_override o WHERE o.workspace_id = @ws AND o.id = r.link_id AND ${NOT_TAKEN_BACK}))`;

/** The accounts the templates named at a moment, each history read once: one, several within one millisecond, or none that is known. */
class TemplatesThen {
  private readonly kept = new Map<string, { at: string; accountId: string | null }[]>();

  constructor(private readonly ctx: WorkspaceContext) {}

  private named(s: Source, moment: string): string[] {
    const key = JSON.stringify([s.system, s.processor]);
    const rows =
      this.kept.get(key) ??
      (this.ctx.store.db
        .prepare(
          `SELECT c.at, json_extract(c.new_json, '$.clearingAccountId') AS accountId
             FROM settlement_template_change c JOIN settlement_template t ON t.workspace_id = c.workspace_id AND t.id = c.template_id
            WHERE c.workspace_id = ? AND t.source_system = ? AND t.source_processor = ? ORDER BY c.rowid`,
        )
        .all(this.ctx.workspaceId, s.system, s.processor) as { at: string; accountId: string | null }[]);
    this.kept.set(key, rows);
    const before = rows.filter((r) => r.at < moment).slice(-1);
    return [...new Set([...before, ...rows.filter((r) => r.at === moment)].flatMap((r) => (r.accountId === null ? [] : [r.accountId])))];
  }

  /** The one account of an old booking: what the template named then, or the only one of several that the entry touches. */
  accountOf(s: Source, entryId: string, moment: string): string | null {
    const named = this.named(s, moment);
    if (named.length <= 1) return named[0] ?? null;
    const touched = named.filter((id) => this.ctx.store.db.prepare('SELECT 1 FROM journal_line WHERE entry_id = ? AND account_id = ?').get(entryId, id) !== undefined);
    return touched.length === 1 ? (touched[0] as string) : null;
  }
}

/** The entries of a source from before the rows were kept, with the moment each was booked or linked. A link taken back is none. */
const OLD = `SELECT s.entry_id AS entryId, s.source_system AS system, s.source_processor AS processor, s.event_id AS eventId, s.kind, e.created_at AS moment
    FROM settlement_event s JOIN journal_entry e ON e.workspace_id = s.workspace_id AND e.id = s.entry_id
   WHERE s.workspace_id = @ws AND NOT EXISTS (SELECT 1 FROM settlement_clearing_entry r WHERE r.workspace_id = @ws AND r.entry_id = s.entry_id)
  UNION ALL
  SELECT o.entry_id, o.source_system, o.source_processor, o.event_id,
         (SELECT f.kind FROM settlement_feed_event f WHERE f.workspace_id = @ws AND f.source_system = o.source_system AND f.source_processor = o.source_processor AND f.event_id = o.event_id LIMIT 1), o.at
    FROM settlement_event_override o
   WHERE o.workspace_id = @ws AND o.entry_id IS NOT NULL AND o.resolution = 'handled_outside'
     AND NOT EXISTS (SELECT 1 FROM settlement_clearing_entry r WHERE r.workspace_id = @ws AND r.entry_id = o.entry_id)
     AND ${NOT_TAKEN_BACK}`;

/** The clearing account an entry of the source was booked on, as it was kept or as the template named it then; null: nobody can say. */
export function clearingAccountNoted(ctx: WorkspaceContext, s: Source, entryId: string): string | null {
  return clearingAccountsNoted(ctx, [entryId])(s, entryId);
}

/** `clearingAccountNoted` for many entries: the rows, the old bookings and each template's history are read once, however many entries are asked. */
export function clearingAccountsNoted(ctx: WorkspaceContext, entryIds: readonly string[]): (s: Source, entryId: string) => string | null {
  const db = ctx.store.db;
  const keyOf = (entryId: string, system: string, processor: string): string => JSON.stringify([entryId, system, processor]);
  const kept = new Map<string, string>();
  const old = new Map<string, string>();
  const unkept = new Set(entryIds);
  // The newest row of an entry and source counts.
  for (const r of db
    .prepare(
      `SELECT entry_id AS entryId, source_system AS system, source_processor AS processor, account_id AS id FROM settlement_clearing_entry
        WHERE workspace_id = ? AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
    )
    .all(ctx.workspaceId, JSON.stringify(entryIds)) as { entryId: string; system: string; processor: string; id: string }[]) {
    kept.set(keyOf(r.entryId, r.system, r.processor), r.id);
    unkept.delete(r.entryId);
  }
  // An entry from before the rows: the first moment the book gives for it. Asked only for entries without a row, because it reads every override.
  if (unkept.size > 0)
    for (const r of db
      .prepare(`SELECT entryId, system, processor, moment FROM (${OLD}) WHERE entryId IN (SELECT value FROM json_each(@ids))`)
      .all({ ws: ctx.workspaceId, ids: JSON.stringify([...unkept]) }) as { entryId: string; system: string; processor: string; moment: string }[]) {
      const key = keyOf(r.entryId, r.system, r.processor);
      if (!old.has(key)) old.set(key, r.moment);
    }
  const templates = new TemplatesThen(ctx);
  return (s, entryId) => {
    const key = keyOf(entryId, s.system, s.processor);
    const row = kept.get(key);
    if (row !== undefined) return row;
    const moment = old.get(key);
    return moment === undefined ? null : templates.accountOf(s, entryId, moment);
  };
}

/** Every entry booked for a source, or as a payment of its sales: what an account was in use for. A link taken back is no use. Parameters `@ws`, `@system`, `@processor`. */
export const OF_SOURCE = `SELECT entry_id FROM settlement_event WHERE workspace_id = @ws AND source_system = @system AND source_processor = @processor
  UNION SELECT o.entry_id FROM settlement_event_override o WHERE o.workspace_id = @ws AND o.source_system = @system AND o.source_processor = @processor AND o.entry_id IS NOT NULL
           AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}
  UNION SELECT r.entry_id FROM settlement_clearing_entry r WHERE r.workspace_id = @ws AND r.source_system = @system AND r.source_processor = @processor AND ${LINK_STANDS}
  UNION SELECT b.entry_id FROM settlement_booking b WHERE b.workspace_id = @ws AND b.of_system = @system AND b.of_processor = @processor
           AND (b.made_by <> 'hand' OR EXISTS (SELECT 1 FROM settlement_event_override o WHERE o.workspace_id = @ws AND o.source_system = b.source_system AND o.source_processor = b.source_processor
                                                  AND o.event_id = b.event_id AND o.entry_id = b.entry_id AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}))`;
/** Every entry TILL booked for any source, and those a person linked. One whose link was taken back is a booking by hand again. */
export const OF_ANY = `SELECT entry_id FROM settlement_event WHERE workspace_id = @ws UNION SELECT entry_id FROM settlement_clearing_entry WHERE workspace_id = @ws AND link_id IS NULL
  UNION SELECT o.entry_id FROM settlement_event_override o WHERE o.workspace_id = @ws AND o.entry_id IS NOT NULL AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}`;

/** From which moment TILL had money of the source on each account, by the rows kept or by the template of then. */
export function bookedSince(ctx: WorkspaceContext, s: Source): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const note = (id: string, at: string): void => {
    if (at < (out.get(id) ?? '~')) out.set(id, at);
  };
  const args = { ws: ctx.workspaceId, system: s.system, processor: s.processor };
  for (const r of ctx.store.db
    .prepare(`SELECT r.account_id AS id, MIN(r.at) AS at FROM settlement_clearing_entry r WHERE r.workspace_id = @ws AND r.source_system = @system AND r.source_processor = @processor AND r.amount_minor <> 0 AND ${LINK_STANDS} GROUP BY r.account_id`)
    .all(args) as { id: string; at: string }[])
    note(r.id, r.at);
  const templates = new TemplatesThen(ctx);
  for (const o of ctx.store.db.prepare(`SELECT entryId, moment FROM (${OLD}) WHERE system = @system AND processor = @processor`).all(args) as { entryId: string; moment: string }[]) {
    const id = templates.accountOf(s, o.entryId, o.moment);
    if (id !== null) note(id, o.moment);
  }
  return out;
}

/** What each standing booking of TILL did to the account for the source. `unknown`: an old booking stands there and nobody can say whose it is. */
export function bookedMoneyOn(ctx: WorkspaceContext, s: Source, accountId: string): { entries: Map<string, number>; unknown: boolean } {
  const db = ctx.store.db;
  const at = { ws: ctx.workspaceId, system: s.system, processor: s.processor, account: accountId };
  const out = { entries: new Map<string, number>(), unknown: false };
  const add = (entryId: string, minor: number): void => void out.entries.set(entryId, (out.entries.get(entryId) ?? 0) + minor);
  for (const r of db
    .prepare(`SELECT r.entry_id AS entryId, r.amount_minor AS minor, EXISTS (SELECT 1 FROM journal_entry v WHERE v.workspace_id = @ws AND v.reverses_entry_id = r.entry_id) AS reversed FROM settlement_clearing_entry r WHERE r.workspace_id = @ws AND r.source_system = @system AND r.source_processor = @processor AND r.account_id = @account AND ${LINK_STANDS}`)
    .all(at) as { entryId: string; minor: number; reversed: number }[])
    if (r.reversed === 0 || isLiveNow(ctx, r.entryId)) add(r.entryId, r.minor);

  const seen = new Set<string>();
  const templates = new TemplatesThen(ctx);
  for (const o of db
    .prepare(
      `SELECT x.entryId, x.system, x.processor, x.eventId, x.kind, x.moment, b.booked_as AS bookedAs, b.of_system AS ofSystem, b.of_processor AS ofProcessor, b.made_by AS madeBy, b.amount_minor AS amountMinor, b.at AS bookedAt, EXISTS (SELECT 1 FROM journal_entry v WHERE v.workspace_id = @ws AND v.reverses_entry_id = x.entryId) AS reversed
         FROM (${OLD}) x LEFT JOIN settlement_booking b ON b.workspace_id = @ws AND b.source_system = x.system AND b.source_processor = x.processor AND b.event_id = x.eventId AND b.entry_id = x.entryId
        WHERE x.entryId IN (SELECT l.entry_id FROM journal_line l WHERE l.account_id = @account)`,
    )
    .all(at) as { entryId: string; system: string; processor: string; eventId: string; kind: string | null; moment: string; bookedAs: string | null; ofSystem: string | null; ofProcessor: string | null; madeBy: string | null; amountMinor: number | null; bookedAt: string | null; reversed: number }[]) {
    if (o.reversed === 1 && !isLiveNow(ctx, o.entryId)) continue;
    const then = templates.accountOf(o, o.entryId, o.moment);
    if (o.system === s.system && o.processor === s.processor) {
      if (seen.has(o.entryId)) continue;
      seen.add(o.entryId);
      if (then === null) out.unknown = true;
      else if (then === accountId) add(o.entryId, movedOn(ctx, o.entryId, accountId));
      continue;
    }
    if (then === accountId) continue; // where the other source itself cleared
    if (o.bookedAs === null) out.unknown ||= o.kind === null || o.kind === 'sale' || o.kind === 'refund';
    else if (o.bookedAs === 'payment_of' && o.ofSystem === s.system && o.ofProcessor === s.processor) {
      const paidOn = templates.accountOf(s, o.entryId, o.bookedAt as string);
      const minor = o.madeBy === 'hand' ? movedOn(ctx, o.entryId, accountId) : o.amountMinor === null ? null : -o.amountMinor;
      if (paidOn === null || minor === null) out.unknown = true;
      else if (paidOn === accountId) add(o.entryId, minor);
    }
  }
  return out;
}
