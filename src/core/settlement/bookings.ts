/**
 * WHAT A SALE OR REFUND WAS BOOKED AS (A43 §2c), one append-only row per booking (`settlement_booking`), written in the
 * transaction that posts the entry, from the lines it posted:
 *
 *  - `turnover`: a line of it carries a tax code or stands on a revenue account.
 *  - `payment_of`: it went against the clearing account of another source (`of`), gross and without a code. `word` keeps what
 *    said so.
 *  - `pays_invoice`: a payment of an invoice or credit note of the company.
 *  - `other`: neither, on an account of the balance sheet that is no other source's clearing account by the days told (A42 §18), and
 *    was none when the entry was made. Never named.
 *
 * Nothing changes a row: a clearing account given to another source later, a template or an answer says nothing about what
 * is on the books. An event may have several bookings (reversed and booked again); each is judged by itself.
 *
 * A booking from before this table has no row and is read from its lines: a `payment` with the entry is `pays_invoice`; a line
 * without a code on what was another source's clearing account when the entry was made is `payment_of`; what cannot be read is
 * `turnover`, so it is named and not hidden.
 *
 * WHETHER IT STANDS is asked of the whole chain of reversals: today (`isLiveNow`) by the acts, through the last day of a period
 * (`standsIn`) by the check before filing.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { isLiveNowChain, reversalChainOf, signedCountThrough } from '../ledger/reversalChain.js';
import { accountAt, clearingAccountOfEntry, ClearingBook, holderOf } from './clearingDays.js';
import type { ClearingList } from './clearingDays.js';
import { payoutEntriesOf } from './payoutParts.js';
import { isRevenueAccount } from './revenueAccounts.js';

export const BOOKED_AS = ['turnover', 'payment_of', 'pays_invoice', 'other'] as const;
export type BookedAs = (typeof BOOKED_AS)[number];
/** Who booked it: the import, its payout, its payment, or a person by hand (`resolve_settlement_event` with `entryId`). */
export type MadeBy = 'import' | 'payout' | 'payment' | 'hand';
/** What said that it is a payment of the other source: an answer to the one sale, a statement of the pair, the template, or a person who posted or moved it. */
export type BookedWord = 'answer' | 'statement' | 'template' | 'hand';

interface SourceKey {
  system: string;
  processor: string;
}

export interface SaleBooking {
  eventId: string;
  entryId: string;
  as: BookedAs;
  of: SourceKey | null;
  /** For `payment_of`, else null. A booking that kept none is the template's: before the words were kept nothing else booked one. */
  word: BookedWord | null;
  madeBy: MadeBy;
  /** When it was booked or linked; for a booking from before the rows were kept, when its entry was made. */
  bookedAt: string;
  /** The date of the entry. */
  entryDay: string;
  /** The figures it was booked from: the gross, and the VAT stated. */
  amountMinor: number | null;
  vatMinor: number | null;
}

export interface BookedLine {
  accountId: string;
  number: string;
  type: string;
  taxCode: string | null;
}

/** The two kinds this is kept for. */
export const isSaleKind = (kind: string): boolean => kind === 'sale' || kind === 'refund';

const isTurnoverLine = (l: BookedLine): boolean => l.taxCode !== null || isRevenueAccount({ number: l.number, type: l.type });

export function linesOfEntry(ctx: WorkspaceContext, entryId: string): (BookedLine & { signedMinor: number })[] {
  return ctx.store.db
    .prepare(
      `SELECT l.account_id AS accountId, a.number, a.type, l.tax_code AS taxCode, l.base_debit_minor - l.base_credit_minor AS signedMinor
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND l.entry_id = ? ORDER BY l.rowid`,
    )
    .all(ctx.workspaceId, entryId) as (BookedLine & { signedMinor: number })[];
}

/** What the lines of one event are, where its booking did not say whose payment it is. */
export const kindOfLines = (lines: readonly BookedLine[]): 'turnover' | 'other' => (lines.some(isTurnoverLine) ? 'turnover' : 'other');

/**
 * What lines are where no word said whose payment they are (a sale of its own by the template, an account a person chose):
 * turnover, a payment of the source whose clearing account they stand on (`on`), or `other`. `own`: the account the sale itself
 * stands on. It is no payment of anybody, whoever has or takes that account.
 */
export function bookedByLines(ctx: WorkspaceContext, s: SourceKey, lines: readonly BookedLine[], word: 'template' | 'hand', day: string, own: string | null = null): Pick<SaleBooking, 'as' | 'of' | 'word'> & { on: string | null } {
  if (kindOfLines(lines) === 'turnover') return { as: 'turnover', of: null, word: null, on: null };
  const found = sourceOfLines(new ClearingThen(ctx), s, lines, null, day, own);
  return found === null ? { as: 'other', of: null, word: null, on: null } : { as: 'payment_of', of: found.of, word, on: found.on };
}

function sourceOfLines(clearing: ClearingThen, s: SourceKey, lines: readonly BookedLine[], postedAt: string | null, day: string, own: string | null): { of: SourceKey; on: string } | null {
  for (const l of lines) {
    if (l.accountId === own) continue;
    const of = clearing.on(l.accountId, day, s) ?? (postedAt === null ? null : clearing.at(l.accountId, postedAt, s)) ?? clearing.holder(l.accountId, day, s);
    if (of !== null) return { of, on: l.accountId };
  }
  return null;
}

/** INSIDE the transaction that posted the entry. Sales and refunds only. */
export function recordBooking(ctx: WorkspaceContext, s: SourceKey, b: Omit<SaleBooking, 'of' | 'word' | 'entryDay' | 'bookedAt'> & { of?: SourceKey | null; word?: BookedWord | null; kind: string }): void {
  if (!isSaleKind(b.kind)) return;
  ctx.store.db
    .prepare(
      `INSERT OR IGNORE INTO settlement_booking (id, workspace_id, source_system, source_processor, event_id, entry_id, booked_as, of_system, of_processor, made_by, word, amount_minor, vat_minor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('stlbkg'), ctx.workspaceId, s.system, s.processor, b.eventId, b.entryId, b.as, b.of?.system ?? null, b.of?.processor ?? null, b.madeBy, b.word ?? null, b.amountMinor, b.vatMinor, ctx.clock.now(),
    );
}

/** Which source an account was the clearing account of at a moment, by the kept changes of the templates. */
class ClearingThen {
  private changes: { system: string; processor: string; at: string; accountId: string | null }[] | null = null;
  private lists: readonly ClearingList[] | null = null;

  constructor(private readonly ctx: WorkspaceContext) {}

  /** Whose it is on a day of the books, by the days a person told (`clearingDays.ts`); null where nobody told any. */
  on(accountId: string, day: string, not: SourceKey): SourceKey | null {
    const has = this.all().filter((l) => l.confirmed && accountAt(l.rows, day) === accountId);
    if (has.some((l) => l.system === not.system && l.processor === not.processor)) return null;
    return has[0] === undefined ? null : { system: has[0].system, processor: has[0].processor };
  }

  /** Without a word on the day or the moment: `holderOf`, the rule that sends a sale. */
  holder(accountId: string, day: string, not: SourceKey): SourceKey | null {
    const mine = this.all().find((l) => l.system === not.system && l.processor === not.processor);
    const of = holderOf(this.all().filter((l) => l !== mine), (l) => l.rows, mine?.rows ?? [], accountId, day);
    return of === null ? null : { system: of.system, processor: of.processor };
  }

  /** The clearing account an entry of the source stands on. */
  ownOf(s: SourceKey, entryId: string): string | null {
    const mine = this.all().find((l) => l.system === s.system && l.processor === s.processor);
    return mine === undefined ? null : clearingAccountOfEntry(this.ctx, mine, entryId);
  }

  private all(): readonly ClearingList[] {
    return (this.lists ??= new ClearingBook(this.ctx).lists);
  }

  /** By the changes of the templates, at the moment something was booked. */
  at(accountId: string, moment: string, not: SourceKey): SourceKey | null {
    this.changes ??= this.ctx.store.db
      .prepare(
        `SELECT t.source_system AS system, t.source_processor AS processor, c.at, json_extract(c.new_json, '$.clearingAccountId') AS accountId
           FROM settlement_template_change c JOIN settlement_template t ON t.workspace_id = c.workspace_id AND t.id = c.template_id
          WHERE c.workspace_id = ? ORDER BY c.rowid`,
      )
      .all(this.ctx.workspaceId) as { system: string; processor: string; at: string; accountId: string | null }[];
    const then = new Map<string, { system: string; processor: string; accountId: string | null }>();
    for (const c of this.changes) if (c.at <= moment) then.set(JSON.stringify([c.system, c.processor]), c);
    if (then.get(JSON.stringify([not.system, not.processor]))?.accountId === accountId) return null;
    const hit = [...then.values()].find((c) => c.accountId === accountId);
    return hit === undefined ? null : { system: hit.system, processor: hit.processor };
  }
}

/** The bookings of the company's sales and refunds, as the books stand now. Made for one act or read: it keeps what it read. */
export class Bookings {
  private readonly kept = new Map<string, Map<string, SaleBooking[]>>();
  private readonly chains = new Map<string, ReturnType<typeof reversalChainOf>>();
  private reversed: Set<string> | null = null;
  private readonly clearing: ClearingThen;
  private parts: Map<string, BookedLine[]> | null = null;

  constructor(readonly ctx: WorkspaceContext) {
    this.clearing = new ClearingThen(ctx);
  }

  /** Every booking a source's sales and refunds ever had, reversed ones included, oldest first. */
  of(s: SourceKey): Map<string, SaleBooking[]> {
    const key = JSON.stringify([s.system, s.processor]);
    const known = this.kept.get(key);
    if (known !== undefined) return known;
    const rows = this.ctx.store.db
      .prepare(
        `WITH made AS (
           SELECT s.event_id AS eventId, s.entry_id AS entryId, 'import' AS madeBy, s.kind, s.amount_minor AS amountMinor, s.vat_minor AS vatMinor, 0 AS late, s.rowid AS place
             FROM settlement_event s WHERE s.workspace_id = @ws AND s.source_system = @system AND s.source_processor = @processor
           UNION ALL
           SELECT x.event_id, x.entry_id, 'payout', f.kind, NULL, NULL, 1, x.place
             FROM (SELECT o.event_id, o.entry_id, o.resolution, MAX(o.rowid) AS place FROM settlement_event_override o
                    WHERE o.workspace_id = @ws AND o.source_system = @system AND o.source_processor = @processor AND o.entry_id IS NOT NULL GROUP BY o.event_id, o.entry_id) x
             JOIN settlement_feed_event f ON f.workspace_id = @ws AND f.source_system = @system AND f.source_processor = @processor AND f.event_id = x.event_id
            WHERE x.resolution = 'handled_outside')
         SELECT m.eventId, m.entryId, COALESCE(b.made_by, m.madeBy) AS madeBy, COALESCE(b.amount_minor, m.amountMinor) AS amountMinor, COALESCE(b.vat_minor, m.vatMinor) AS vatMinor,
                b.booked_as AS bookedAs, b.of_system AS ofSystem, b.of_processor AS ofProcessor, b.word, e.created_at AS postedAt, COALESCE(b.at, e.created_at) AS bookedAt, e.date AS entryDay,
                EXISTS (SELECT 1 FROM payment p WHERE p.workspace_id = @ws AND p.journal_entry_id = m.entryId) AS pays
           FROM made m
           JOIN journal_entry e ON e.workspace_id = @ws AND e.id = m.entryId AND e.status = 'posted'
           LEFT JOIN settlement_booking b ON b.workspace_id = @ws AND b.source_system = @system AND b.source_processor = @processor AND b.event_id = m.eventId AND b.entry_id = m.entryId
          WHERE m.kind IN ('sale', 'refund') ORDER BY m.late, m.place`,
      )
      .all({ ws: this.ctx.workspaceId, system: s.system, processor: s.processor }) as (Omit<SaleBooking, 'as' | 'of' | 'word'> & {
      bookedAs: BookedAs | null;
      word: BookedWord | null;
      ofSystem: string | null;
      ofProcessor: string | null;
      postedAt: string;
      pays: number;
    })[];
    const out = new Map<string, SaleBooking[]>();
    for (const { bookedAs, ofSystem, ofProcessor, word, postedAt, pays, ...r } of rows) {
      // `other` is read again: its account may have become the clearing account of another source since.
      const read =
        bookedAs !== null && bookedAs !== 'other'
          ? { as: bookedAs, of: ofSystem === null || ofProcessor === null ? null : { system: ofSystem, processor: ofProcessor }, word: bookedAs === 'payment_of' ? (word ?? 'template') : null }
          : pays === 1
            ? { as: 'pays_invoice' as const, of: null, word: null }
            : this.readFromLines(s, r, postedAt, r.entryDay);
      out.set(r.eventId, [...(out.get(r.eventId) ?? []), { ...r, ...read }]);
    }
    this.kept.set(key, out);
    return out;
  }

  /** A booking from before the rows were kept (module header). */
  private readFromLines(s: SourceKey, b: { eventId: string; entryId: string; madeBy: MadeBy }, postedAt: string, day: string): Pick<SaleBooking, 'as' | 'of' | 'word'> {
    const lines = b.madeBy === 'import' ? linesOfEntry(this.ctx, b.entryId) : this.partOf(s, b.entryId, b.eventId);
    if (lines.length === 0 || lines.some(isTurnoverLine)) return { as: 'turnover', of: null, word: null };
    const found = sourceOfLines(this.clearing, s, lines, postedAt, day, b.madeBy === 'import' ? this.clearing.ownOf(s, b.entryId) : null);
    return found === null ? { as: 'other', of: null, word: null } : { as: 'payment_of', of: found.of, word: b.madeBy === 'hand' ? 'hand' : 'template' };
  }

  /** The lines a payout's entry booked one event with; none when the entry cannot be told apart. */
  private partOf(s: SourceKey, entryId: string, eventId: string): BookedLine[] {
    if (this.parts === null) {
      this.parts = new Map();
      for (const e of payoutEntriesOf(this.ctx, '0000-01-01', '9999-12-31'))
        for (const p of e.parts) if (p.role === 'event' && p.event !== null) this.parts.set(JSON.stringify([e.system, e.processor, e.id, p.event.id]), p.lines);
    }
    return this.parts.get(JSON.stringify([s.system, s.processor, entryId, eventId])) ?? [];
  }

  private chainOf(entryId: string): ReturnType<typeof reversalChainOf> {
    const chain = this.chains.get(entryId) ?? reversalChainOf(this.ctx, entryId);
    this.chains.set(entryId, chain);
    return chain;
  }

  /** Does an entry stand today, or (with a day) did it stand through that day? One dated after the day stands as it does today. */
  stands(entryId: string, through?: string): boolean {
    this.reversed ??= new Set(
      (this.ctx.store.db.prepare("SELECT reverses_entry_id AS id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id IS NOT NULL AND status = 'posted'").all(this.ctx.workspaceId) as { id: string }[]).map((r) => r.id),
    );
    return !this.reversed.has(entryId) || standsThrough(this.chainOf(entryId), through);
  }

  /** The bookings of one source that stand (`stands`), by event. */
  standing(s: SourceKey, through?: string): Map<string, SaleBooking[]> {
    const out = new Map<string, SaleBooking[]>();
    for (const [id, list] of this.of(s)) {
      const stand = list.filter((b) => this.stands(b.entryId, through));
      if (stand.length > 0) out.set(id, stand);
    }
    return out;
  }

  /**
   * The events whose booking came to stand in a period, whatever their own day: its entry is dated in it, or its reversal was
   * reversed in it. The return of that period shows them, so its check looks at them too.
   */
  enteredIn(s: SourceKey, from: string, to: string): Set<string> {
    const before = dayBefore(from);
    const out = new Set<string>();
    for (const [id, list] of this.standing(s, to))
      if (list.some((b) => (b.entryDay >= from ? b.entryDay <= to : !this.stands(b.entryId, before)))) out.add(id);
    return out;
  }

  /** Something was booked since. */
  forget(): void {
    this.kept.clear();
    this.chains.clear();
    this.reversed = null;
    this.parts = null;
  }
}

function dayBefore(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function standsThrough(chain: ReturnType<typeof reversalChainOf>, through?: string): boolean {
  if (chain.length === 0) return false;
  return through === undefined || (chain[0] as { date: string }).date > through ? isLiveNowChain(chain) : signedCountThrough(chain, through) >= 1;
}

/** One entry, asked alone. */
export const standsIn = (ctx: WorkspaceContext, entryId: string, through?: string): boolean => standsThrough(reversalChainOf(ctx, entryId), through);
