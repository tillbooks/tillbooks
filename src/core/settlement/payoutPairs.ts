/**
 * A42 section 19, EQUAL PAYOUTS OF ONE SOURCE: which payout a bank line gets when several payouts of one source have
 * the same amount. The design is `docs/planning/design/equal-payouts-paper.md` (fourth version); its section numbers
 * are cited below as "point N".
 *
 * Two tries before this one answered one payout from days alone and both gave a line a LATER payout while its own was
 * free, so a sale was booked before its day. This module answers one payout only where the book can be sure, and a
 * PICK (the payouts that fit, for a person) everywhere else:
 *
 *  1. A line that was booked with a payout KEEPS it (`settlement_payout_line`, written by the booking). Line and payout
 *     are a FIXED PAIR while the line's decision and its entry stand. A fixed payout is never offered to a second line.
 *  2. A line is the provider's only when its payer is a KNOWN PAYER of the source: the payer of a fixed pair, or a name
 *     a person keeps (`settlement.payout_payers`).
 *  3. The ROW of a line is everything that hangs together through line and payout at most `PAYOUT_MATCH_DAYS` apart,
 *     among free payouts and open lines. No window.
 *  4. One payout is answered only if every line of the row has a known payer, no free payout lies loose in the ten days
 *     before the row, no stranger (a decided line of this amount) is in reach of an uneven row, no fixed pair lies
 *     across the answered pair, the row is even or short only at its late end, and pairing in order keeps each pair in
 *     reach.
 *  5. Otherwise the answer is a pick, and the caller (the bank proposal ladder) ends there: no rule books the line.
 *  6. `settlement.equal_payouts` = `ask`: more than one free match is always a pick; one free match is judged as under `pair`.
 *
 * Under `settlement.book_with_bank_line` = `transfer_only` nothing here is asked: the payout rung is silent as before.
 *
 * Reads only, except the two writers at the end (`recordPayoutLine`, `recordPayoutAnswer`), which run inside the
 * caller's transaction. Section H-TENANT: every query names the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { getSetting } from '../settings/settings.js';
import { normalizeIban } from '../setup/iban.js';
import { normalisedName } from '../banking/bankProposals.js';
import { accountAt, clearingAccountOfEntry, clearingListOf, type ClearingRow } from './clearingDays.js';
import { PAYOUT_MATCH_DAYS } from './revenueAccounts.js';
import { activeOverridesOf, standingMarksOf } from './overrides.js';
import { isTestEvent, testEventsModeOf } from './flags.js';
import { swissTodayOf } from './dayMode.js';
import { readingRefsOf } from './readingKeys.js';
import { ReadingBook } from './readings.js';
import type { FeedEventRow } from './payoutLink.js';

/** Point 4: a free payout this many days before the row's first payout (the tenth day counts) is a loose end. */
export const LOOSE_END_DAYS = 10;
/** Point 3: a longer row is a person's. */
export const ROW_LIMIT = 200;

export const EQUAL_PAYOUTS_MODES = ['pair', 'ask'] as const;
export type EqualPayoutsMode = (typeof EQUAL_PAYOUTS_MODES)[number];

/** `settlement.equal_payouts`: `pair` (the default) unless the setting reads `ask`. */
export function equalPayoutsModeOf(ctx: WorkspaceContext): EqualPayoutsMode {
  try {
    return getSetting<string>(ctx, 'settlement.equal_payouts') === 'ask' ? 'ask' : 'pair';
  } catch {
    return 'pair';
  }
}

/** Why a line gets a pick instead of one payout (point 4, in the order they are checked). */
export const PICK_REASONS = [
  'two_sources',
  'setting_ask',
  'row_too_long',
  'payer_unknown',
  'loose_payout',
  'more_lines',
  'payout_overdue',
  'stranger',
  'out_of_reach',
  'pair_across',
] as const;
export type PickReason = (typeof PICK_REASONS)[number];

/** One payout a line can be, as `payoutsMatching` answers it. */
export interface PayoutFound {
  row: FeedEventRow;
  clearingAccountId: string;
  dayDistance: number;
}

export type PayoutAnswer =
  /** No free payout fits the line. */
  | { kind: 'none' }
  /** A person said the line is no payout. */
  | { kind: 'no_payout' }
  /** The line was booked with this payout and the booking stands. */
  | { kind: 'fixed'; match: PayoutFound }
  /** The rule answers this payout. `alike`: the other free payouts the line itself matches. `candidates`: every payout a person may take instead. */
  | { kind: 'one'; match: PayoutFound; alike: number; candidates: PayoutFound[] }
  /** The book is not sure: a person picks among `candidates` (nearest first), or says it is no payout. */
  | { kind: 'pick'; why: PickReason; candidates: PayoutFound[] };

// Without the producer's words (`description`): nothing here reads or answers them.
const EVENT_COLUMNS = 'rowid, source_system, source_processor, event_id, kind, day, amount_minor, net_minor, vat_minor, payout_ref, test, refs_json';

const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00.000Z`) / 86_400_000);
const apart = (a: string, b: string): number => Math.abs(dayNumber(a) - dayNumber(b));
const sourceKeyOf = (system: string, processor: string): string => JSON.stringify([system, processor]);
const payoutKeyOf = (system: string, processor: string, eventId: string): string => JSON.stringify([system, processor, eventId]);

interface LineRow {
  id: string;
  seq: number;
  booking_date: string | null;
  value_date: string | null;
  created_at: string;
  payer_name: string | null;
  counterparty_name: string | null;
  counterparty_iban: string | null;
  state: string | null;
  entry_id: string | null;
}

interface LineInfo {
  id: string;
  seq: number;
  day: string;
  payerKeys: string[];
  /** A standing decision of any kind. */
  decided: boolean;
  ignored: boolean;
  entryId: string | null;
  /** The newest answer of the line is "no payout". */
  saidNone: boolean;
  /** The payout the line took, while the booking stands. */
  fixed: string | null;
}

interface PayoutInfo {
  key: string;
  sourceKey: string;
  row: FeedEventRow;
  /** From which day which clearing account of the source counts («gilt ab», section 18): the account is the one of the LINE's day. */
  clearingRows: readonly ClearingRow[];
  /** Not taken by a line, not kept off by a person, counted by its reading, not a test payout that is not booked. */
  free: boolean;
  /** The line that took it. */
  fixedTo: string | null;
}

/**
 * The payer of a line the way the bank inbox reads one (`lineCounterpartyOf`): its IBAN and its normalised name. Both
 * are kept, so a provider that pays from one account under two spellings, or from two accounts under one name, is one
 * payer. A counterparty TILL only derived from the line's text is no payer here.
 */
function payerKeysOf(row: Pick<LineRow, 'payer_name' | 'counterparty_name' | 'counterparty_iban'>): string[] {
  const out: string[] = [];
  const iban = (row.counterparty_iban ?? '').trim();
  if (iban.length > 0) out.push(`iban:${normalizeIban(iban)}`);
  const name = normalisedName(row.counterparty_name ?? row.payer_name);
  if (name !== null) out.push(`name:${name}`);
  return out;
}

/**
 * `settlement.payout_payers`: the payers a person keeps, separated by `;` or a line break. An entry is a name or an
 * IBAN, for every source, or `system/processor=name` for one source.
 */
export function keptPayersOf(ctx: WorkspaceContext, system: string, processor: string): string[] {
  let text = '';
  try {
    text = getSetting<string>(ctx, 'settlement.payout_payers') ?? '';
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const raw of String(text).split(/[;\n]/)) {
    const entry = raw.trim();
    if (entry.length === 0) continue;
    const cut = entry.indexOf('=');
    let value = entry;
    if (cut >= 0) {
      const source = entry.slice(0, cut).trim().toLowerCase();
      if (source !== `${system}/${processor}`.toLowerCase()) continue;
      value = entry.slice(cut + 1).trim();
    }
    const compact = value.replace(/\s+/g, '').toUpperCase();
    if (/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(compact)) {
      out.push(`iban:${normalizeIban(compact)}`);
      continue;
    }
    const name = normalisedName(value);
    if (name !== null) out.push(`name:${name}`);
  }
  return out;
}

/**
 * Everything the rule reads about ONE amount: the lines coming in with it, the payouts stating it, and which line took
 * which payout. Built once per question (or once per inbox read and amount, `PayoutBookCache`); it is a snapshot, so a
 * caller that books between two questions builds it again.
 */
class PayoutBook {
  readonly lines: LineInfo[];
  readonly payouts: PayoutInfo[];
  private readonly lineById = new Map<string, LineInfo>();
  private readonly payoutByKey = new Map<string, PayoutInfo>();
  private readonly knownPayers = new Map<string, Set<string>>();
  private readUpTo: string | undefined;

  constructor(
    private readonly ctx: WorkspaceContext,
    readonly amountMinor: number,
  ) {
    this.payouts = this.loadPayouts();
    for (const p of this.payouts) this.payoutByKey.set(p.key, p);
    this.lines = this.loadLines();
    for (const l of this.lines) this.lineById.set(l.id, l);
    this.judgeReadings();
  }

  line(id: string): LineInfo | undefined {
    return this.lineById.get(id);
  }

  payout(key: string): PayoutInfo | undefined {
    return this.payoutByKey.get(key);
  }

  private loadPayouts(): PayoutInfo[] {
    const { ctx } = this;
    const rows = ctx.store.db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM settlement_feed_event WHERE workspace_id = ? AND kind = 'bank_payout' AND amount_minor = ? ORDER BY day, rowid`)
      .all(ctx.workspaceId, 0 - this.amountMinor) as FeedEventRow[];
    const clearingOf = new Map<string, readonly ClearingRow[] | null>();
    const keptOff = new Map<string, Set<string>>();
    const skipTests = testEventsModeOf(ctx) === 'skip';
    const out: PayoutInfo[] = [];
    for (const row of rows) {
      const sourceKey = sourceKeyOf(row.source_system, row.source_processor);
      if (!clearingOf.has(sourceKey)) {
        clearingOf.set(sourceKey, clearingListOf(ctx, row.source_system, row.source_processor)?.rows ?? null);
        // Point 1, the hand link: a payout a person marked handled outside or ignored is not free while that answer stands.
        keptOff.set(sourceKey, new Set(activeOverridesOf(ctx, row.source_system, row.source_processor).keys()));
      }
      const clearing = clearingOf.get(sourceKey) ?? null;
      if (clearing === null) continue;
      // P10: a test payout is in no row unless `settlement.test_events` books test events.
      if (skipTests && isTestEvent(ctx, row.source_system, row.source_processor, row.event_id)) continue;
      out.push({
        key: payoutKeyOf(row.source_system, row.source_processor, row.event_id),
        sourceKey,
        row,
        clearingRows: clearing,
        free: !(keptOff.get(sourceKey) as Set<string>).has(row.event_id),
        fixedTo: null,
      });
    }
    return out;
  }

  private loadLines(): LineInfo[] {
    const { ctx } = this;
    const rows = ctx.store.db
      .prepare(
        `SELECT t.id, t.rowid AS seq, t.booking_date, t.value_date, t.created_at, t.payer_name,
                x.counterparty_name, x.counterparty_iban, d.state, d.entry_id
           FROM bank_txn t
           LEFT JOIN bank_txn_detail x ON x.workspace_id = t.workspace_id AND x.bank_txn_id = t.id
           LEFT JOIN bank_line_decision d ON d.workspace_id = t.workspace_id AND d.bank_txn_id = t.id AND d.superseded_at IS NULL
          WHERE t.workspace_id = ? AND t.credit_debit = 'CRDT' AND t.currency = ? AND t.amount_minor = ? AND t.reversal_ind = 0
          ORDER BY t.rowid`,
      )
      .all(ctx.workspaceId, baseCurrencyOf(ctx), this.amountMinor) as LineRow[];
    const answers = new Map<string, { answer: string; system: string | null; processor: string | null; eventId: string | null; entryId: string | null }>();
    for (const a of ctx.store.db
      .prepare(
        `SELECT p.bank_txn_id AS id, p.answer, p.source_system AS system, p.source_processor AS processor, p.payout_event_id AS eventId, p.entry_id AS entryId
           FROM settlement_payout_line p
           JOIN bank_txn t ON t.workspace_id = p.workspace_id AND t.id = p.bank_txn_id
          WHERE p.workspace_id = ? AND t.amount_minor = ?
          ORDER BY p.rowid`,
      )
      .all(ctx.workspaceId, this.amountMinor) as { id: string; answer: string; system: string | null; processor: string | null; eventId: string | null; entryId: string | null }[]) {
      answers.set(a.id, a);
      if (a.answer === 'payout') this.recorded.add(a.id);
    }
    const seen = new Set<string>();
    const out: LineInfo[] = [];
    for (const r of rows) {
      // One line, one standing decision; a second joined row of the same line (it should not exist) is not a second line.
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const decided = r.state !== null;
      const newest = answers.get(r.id);
      const info: LineInfo = {
        id: r.id,
        seq: r.seq,
        day: r.booking_date ?? r.value_date ?? r.created_at.slice(0, 10),
        payerKeys: payerKeysOf(r),
        decided,
        ignored: r.state === 'ignored',
        entryId: r.entry_id,
        saidNone: newest?.answer === 'none',
        fixed: null,
      };
      if (decided && !info.ignored && r.entry_id !== null) {
        const taken = this.payoutTakenBy(info, newest);
        const payout = taken === null ? undefined : this.payoutByKey.get(taken);
        // A payout names one line: the first line (oldest booking in the table's order) keeps it.
        if (payout !== undefined && payout.fixedTo === null) {
          payout.fixedTo = info.id;
          payout.free = false;
          info.fixed = payout.key;
        }
      }
      out.push(info);
    }
    return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.seq - b.seq));
  }

  /**
   * Point 1: the payout a decided line took, or null (the line is a stranger). In this order: the booking's own record,
   * a payout a person linked to the line's entry by hand, and for a line booked before the record existed the one
   * payout of this amount that the members of the booking's entries name.
   */
  private payoutTakenBy(line: LineInfo, newest: { answer: string; system: string | null; processor: string | null; eventId: string | null; entryId: string | null } | undefined): string | null {
    const { ctx } = this;
    const entryId = line.entryId as string;
    if (!isLiveNow(ctx, entryId)) return null;
    if (newest !== undefined && newest.answer === 'payout' && newest.entryId === entryId && newest.system !== null && newest.processor !== null && newest.eventId !== null) {
      return payoutKeyOf(newest.system, newest.processor, newest.eventId);
    }
    // The hand link (`resolve_settlement_event` with an entry): the override row is the record.
    const sources = new Map<string, { system: string; processor: string }>();
    for (const p of this.payouts) sources.set(p.sourceKey, { system: p.row.source_system, processor: p.row.source_processor });
    for (const s of sources.values()) {
      for (const [eventId, entries] of this.marksOf(s.system, s.processor)) {
        if (!entries.includes(entryId)) continue;
        const key = payoutKeyOf(s.system, s.processor, eventId);
        if (this.payoutByKey.has(key)) return key;
      }
    }
    // An older booking, from before the record existed. A line that has a record is never read this way: its standing
    // booking wrote none, so it is no payout (critic 1, B1: a line reopened and booked as something else kept its payout
    // through the reversed side entry of the first booking).
    if (this.recorded.has(line.id)) return null;
    // The entries of the booking are its line entry and its side entries (key `payout-side-<line>-`), those that stand.
    const prefix = `payout-side-${line.id}-`;
    const side = ctx.store.db
      .prepare('SELECT id FROM journal_entry WHERE workspace_id = ? AND substr(idempotency_key, 1, ?) = ?')
      .all(ctx.workspaceId, prefix.length, prefix) as { id: string }[];
    const entries = new Set([entryId, ...side.map((e) => e.id).filter((id) => isLiveNow(ctx, id))]);
    const named = new Set<string>();
    for (const s of sources.values()) {
      // Only marks that stand (`standingMarksOf`): a reversed entry's marks and a link a person took back name nothing.
      const members = [...this.marksOf(s.system, s.processor)].filter(([, booked]) => booked.some((e) => entries.has(e))).map(([eventId]) => eventId);
      if (members.length === 0) continue;
      const mine = new Set<string>();
      for (const eventId of members) {
        for (const r of ctx.store.db
          .prepare('SELECT payout_ref AS ref FROM settlement_feed_payout_ref WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?')
          .all(ctx.workspaceId, s.system, s.processor, eventId) as { ref: string }[]) {
          mine.add(r.ref);
        }
      }
      for (const p of this.payouts) {
        if (p.row.source_system !== s.system || p.row.source_processor !== s.processor) continue;
        const stated = ctx.store.db
          .prepare('SELECT payout_ref AS ref FROM settlement_feed_payout_ref WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?')
          .all(ctx.workspaceId, s.system, s.processor, p.row.event_id) as { ref: string }[];
        if (stated.some((x) => mine.has(x.ref))) named.add(p.key);
      }
    }
    return named.size === 1 ? ([...named][0] as string) : null;
  }

  /** The lines a payout was ever recorded for: their bookings are never read the old way. */
  private readonly recorded = new Set<string>();
  private readonly marks = new Map<string, Map<string, string[]>>();
  private marksOf(system: string, processor: string): Map<string, string[]> {
    const key = sourceKeyOf(system, processor);
    let m = this.marks.get(key);
    if (m === undefined) {
      m = standingMarksOf(this.ctx, system, processor);
      this.marks.set(key, m);
    }
    return m;
  }

  /**
   * A43 section 2a, two readings: one source read in two ways shows one payout twice. The reading is judged over fixed
   * and free payouts together, BEFORE fixed payouts go out, so the twin of a payout a line took is not free either: a
   * payout whose reading does not count is free only where no counting payout of its source lies within reach of it.
   */
  private judgeReadings(): void {
    const books = new Map<string, ReadingBook>();
    const counts = new Map<PayoutInfo, boolean>();
    for (const p of this.payouts) {
      const book = books.get(p.sourceKey) ?? new ReadingBook(this.ctx, p.row.source_system, p.row.source_processor);
      books.set(p.sourceKey, book);
      counts.set(p, !book.hold || book.counts(book.keys.of(readingRefsOf(p.row.refs_json)), p.row.day) === true);
    }
    for (const p of this.payouts) {
      if (counts.get(p) === true) continue;
      if (this.payouts.some((q) => q !== p && q.sourceKey === p.sourceKey && counts.get(q) === true && apart(q.row.day, p.row.day) <= PAYOUT_MATCH_DAYS)) p.free = false;
    }
  }

  /** Point 2: the known payers of one source. */
  knownPayersOf(system: string, processor: string): Set<string> {
    const key = sourceKeyOf(system, processor);
    const cached = this.knownPayers.get(key);
    if (cached !== undefined) return cached;
    const { ctx } = this;
    const known = new Set<string>(keptPayersOf(ctx, system, processor));
    // The fixed pairs of this amount (recorded, linked by hand, or read from an older booking).
    for (const l of this.lines) {
      if (l.fixed !== null && this.payoutByKey.get(l.fixed)?.sourceKey === key) for (const k of l.payerKeys) known.add(k);
    }
    // The recorded pairs of the source with any other amount, while their booking stands.
    const rows = ctx.store.db
      .prepare(
        `SELECT p.entry_id AS entryId, t.payer_name, x.counterparty_name, x.counterparty_iban
           FROM settlement_payout_line p
           JOIN bank_txn t ON t.workspace_id = p.workspace_id AND t.id = p.bank_txn_id
           JOIN bank_line_decision d ON d.workspace_id = p.workspace_id AND d.bank_txn_id = p.bank_txn_id AND d.superseded_at IS NULL AND d.entry_id = p.entry_id
           LEFT JOIN bank_txn_detail x ON x.workspace_id = t.workspace_id AND x.bank_txn_id = t.id
          WHERE p.workspace_id = ? AND p.answer = 'payout' AND p.source_system = ? AND p.source_processor = ? AND t.amount_minor <> ?`,
      )
      .all(ctx.workspaceId, system, processor, this.amountMinor) as (Pick<LineRow, 'payer_name' | 'counterparty_name' | 'counterparty_iban'> & { entryId: string })[];
    for (const r of rows) if (isLiveNow(ctx, r.entryId)) for (const k of payerKeysOf(r)) known.add(k);
    // A book from before the record: a bank line whose standing booking marked events of this source as booked with it
    // (the line entry, or a side entry under its key `payout-side-<line>-`) was a payout of the source, whatever its amount.
    const older = ctx.store.db
      .prepare(
        `SELECT DISTINCT d.entry_id AS entryId, o.entry_id AS markEntryId, t.payer_name, x.counterparty_name, x.counterparty_iban
           FROM settlement_event_override o
           JOIN journal_entry e ON e.workspace_id = o.workspace_id AND e.id = o.entry_id
           JOIN bank_line_decision d ON d.workspace_id = o.workspace_id AND d.superseded_at IS NULL AND d.entry_id IS NOT NULL
            AND (d.entry_id = o.entry_id OR substr(e.idempotency_key, 1, length('payout-side-' || d.bank_txn_id || '-')) = 'payout-side-' || d.bank_txn_id || '-')
           JOIN bank_txn t ON t.workspace_id = d.workspace_id AND t.id = d.bank_txn_id
           LEFT JOIN bank_txn_detail x ON x.workspace_id = t.workspace_id AND x.bank_txn_id = t.id
          WHERE o.workspace_id = ? AND o.source_system = ? AND o.source_processor = ? AND o.resolution = 'handled_outside' AND o.entry_id IS NOT NULL
            AND o.reason = 'booked with bank line ' || d.bank_txn_id`,
      )
      .all(ctx.workspaceId, system, processor) as (Pick<LineRow, 'payer_name' | 'counterparty_name' | 'counterparty_iban'> & { entryId: string; markEntryId: string })[];
    // Both must stand: the line's decision entry and the entry that marked the event (a reversed booking teaches no payer).
    for (const r of older) if (isLiveNow(ctx, r.entryId) && isLiveNow(ctx, r.markEntryId)) for (const k of payerKeysOf(r)) known.add(k);
    this.knownPayers.set(key, known);
    return known;
  }

  /**
   * Point 4, "can still arrive": the day up to which the bank is read, the latest `to_date` over the bank accounts. An
   * account whose statements state no day counts as read up to today, and so does a book without a statement; taking
   * the latest errs towards a pick.
   */
  bankReadUpTo(): string {
    if (this.readUpTo !== undefined) return this.readUpTo;
    const today = swissTodayOf(this.ctx);
    const rows = this.ctx.store.db
      .prepare('SELECT MAX(to_date) AS day FROM bank_statement WHERE workspace_id = ? GROUP BY bank_account_id')
      .all(this.ctx.workspaceId) as { day: string | null }[];
    let latest = rows.length === 0 ? today : '';
    for (const r of rows) {
      const day = r.day ?? today;
      if (day > latest) latest = day;
    }
    this.readUpTo = latest;
    return latest;
  }
}

/** One inbox read asks about many lines: the books it built, by amount. Never kept across a write. */
export type PayoutBookCache = Map<number, unknown>;

function bookOf(ctx: WorkspaceContext, amountMinor: number, cache: PayoutBookCache | undefined): PayoutBook {
  const cached = cache?.get(amountMinor) as PayoutBook | undefined;
  if (cached !== undefined) return cached;
  const book = new PayoutBook(ctx, amountMinor);
  cache?.set(amountMinor, book);
  return book;
}

const found = (p: PayoutInfo, day: string): PayoutFound => ({ row: p.row, clearingAccountId: accountAt(p.clearingRows, day), dayDistance: apart(p.row.day, day) });
const nearestFirst = (a: PayoutFound, b: PayoutFound): number => a.dayDistance - b.dayDistance || a.row.rowid - b.row.rowid;

/**
 * Which payout ONE bank line gets (module header). The asked line is read as an open line even when it is decided
 * another way (a caller that warns about a payout line booked as a plain transfer asks after the booking); a line that
 * took a payout answers that payout. `clearingAccountId` narrows the answer to sources that book on it.
 */
export function payoutAnswerOf(
  ctx: WorkspaceContext,
  bankTxnId: string,
  opts: { clearingAccountId?: string | null; cache?: PayoutBookCache; asIfAsked?: boolean } = {},
): PayoutAnswer {
  const txn = ctx.store.db
    .prepare('SELECT amount_minor AS amountMinor, credit_debit AS cd, currency, reversal_ind AS reversal FROM bank_txn WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, bankTxnId) as { amountMinor: number; cd: string; currency: string; reversal: number } | undefined;
  if (txn === undefined || txn.cd !== 'CRDT' || txn.amountMinor <= 0 || txn.reversal === 1 || txn.currency !== baseCurrencyOf(ctx)) return { kind: 'none' };
  const book = bookOf(ctx, txn.amountMinor, opts.cache);
  const line = book.line(bankTxnId);
  if (line === undefined) return { kind: 'none' };
  const clearing = opts.clearingAccountId ?? null;
  const onClearing = (p: PayoutInfo): boolean => clearing === null || accountAt(p.clearingRows, line.day) === clearing;

  if (line.fixed !== null) {
    const own = book.payout(line.fixed);
    if (own === undefined) return { kind: 'none' };
    // A fixed pair is ON the books: its account is the one its entry used, which a later «Gilt ab» does not move and a
    // change day between the payout's day and the line's day does not guess (A42 section 18).
    const list = line.entryId !== null ? clearingListOf(ctx, own.row.source_system, own.row.source_processor) : null;
    const account = list !== null ? clearingAccountOfEntry(ctx, list, line.entryId as string) : accountAt(own.clearingRows, line.day);
    return clearing === null || account === clearing ? { kind: 'fixed', match: { ...found(own, line.day), clearingAccountId: account } } : { kind: 'none' };
  }
  // `asIfAsked`: what the line would be offered if the person took «Keine Auszahlung» back (the chooser shows it).
  if (line.saidNone && opts.asIfAsked !== true) return { kind: 'no_payout' };

  const free = book.payouts.filter((p) => p.free && onClearing(p));
  const reach = free.filter((p) => apart(p.row.day, line.day) <= PAYOUT_MATCH_DAYS);
  if (reach.length === 0) return { kind: 'none' };
  const sources = new Set(reach.map((p) => p.sourceKey));
  const reachFound = reach.map((p) => found(p, line.day)).sort(nearestFirst);
  // Point 4, one source: a line that matches free payouts of two sources is a pick over both.
  if (sources.size > 1) return { kind: 'pick', why: 'two_sources', candidates: reachFound };

  const sourceKey = reach[0]!.sourceKey;
  const { source_system: system, source_processor: processor } = reach[0]!.row;
  const freeOfSource = free.filter((p) => p.sourceKey === sourceKey);
  // Point 3: open lines. The asked line counts as open; a line answered "no payout" and an ignored line are in no row.
  const open = book.lines.filter((l) => l.id === line.id || (!l.decided && !l.saidNone));

  // Point 3: the row, walked outwards from the asked line through pairs in reach.
  const rowLines = new Set<LineInfo>([line]);
  const rowPayouts = new Set<PayoutInfo>();
  const todo: (LineInfo | PayoutInfo)[] = [line];
  let tooLong = false;
  while (todo.length > 0 && !tooLong) {
    const at = todo.pop() as LineInfo | PayoutInfo;
    if ('row' in at) {
      for (const l of open) {
        if (rowLines.has(l) || apart(l.day, at.row.day) > PAYOUT_MATCH_DAYS) continue;
        rowLines.add(l);
        todo.push(l);
      }
    } else {
      for (const p of freeOfSource) {
        if (rowPayouts.has(p) || apart(p.row.day, at.day) > PAYOUT_MATCH_DAYS) continue;
        rowPayouts.add(p);
        todo.push(p);
      }
    }
    if (rowLines.size > ROW_LIMIT || rowPayouts.size > ROW_LIMIT) tooLong = true;
  }
  if (tooLong) return { kind: 'pick', why: 'row_too_long', candidates: reachFound };

  const lines = [...rowLines].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.seq - b.seq));
  const payouts = [...rowPayouts].sort((a, b) => (a.row.day < b.row.day ? -1 : a.row.day > b.row.day ? 1 : a.row.rowid - b.row.rowid));
  const firstDay = dayNumber(payouts[0]!.row.day);
  // Point 4: a free payout of the source in the ten days before the row's first payout (the tenth day counts), not in the row.
  const loose = freeOfSource.filter((p) => !rowPayouts.has(p) && dayNumber(p.row.day) < firstDay && dayNumber(p.row.day) >= firstDay - LOOSE_END_DAYS);
  // Point 5 (third read, blocking 1): a person may take any free payout of the row and any loose end before it.
  const candidates = [...payouts, ...loose].map((p) => found(p, line.day)).sort(nearestFirst);
  const pick = (why: PickReason): PayoutAnswer => ({ kind: 'pick', why, candidates });

  // Point 6: under `ask` more than one free match is always a pick. A line with one free match is judged by the same
  // rule as under `pair` (critic 1: `ask` must never be the laxer of the two).
  if (equalPayoutsModeOf(ctx) === 'ask' && reach.length > 1) return pick('setting_ask');

  // Point 4, in order. Every line of the row has a known payer of the source.
  const known = book.knownPayersOf(system, processor);
  if (lines.some((l) => !l.payerKeys.some((k) => known.has(k)))) return pick('payer_unknown');
  if (loose.length > 0) return pick('loose_payout');
  if (lines.length > payouts.length) return pick('more_lines');
  // Short only at the late end: every payout left over can still arrive.
  const readUpTo = dayNumber(book.bankReadUpTo());
  if (payouts.slice(lines.length).some((p) => dayNumber(p.row.day) + PAYOUT_MATCH_DAYS < readUpTo)) return pick('payout_overdue');
  // A stranger in reach of the row, unless the row is even without it.
  if (payouts.length !== lines.length) {
    const strangers = book.lines.filter((l) => l.id !== line.id && l.decided && !l.ignored && (l.fixed === null || book.payout(l.fixed)?.sourceKey !== sourceKey));
    if (strangers.some((s) => payouts.some((p) => apart(s.day, p.row.day) <= PAYOUT_MATCH_DAYS))) return pick('stranger');
  }
  // In order, each pair in reach.
  for (let i = 0; i < lines.length; i += 1) {
    if (apart(lines[i]!.day, payouts[i]!.row.day) > PAYOUT_MATCH_DAYS) return pick('out_of_reach');
  }
  const mine = payouts[lines.indexOf(line)] as PayoutInfo;
  // No fixed pair of the source lies across the answered pair: a later line with an earlier payout.
  const across = book.lines.some((l) => {
    if (l.fixed === null) return false;
    const taken = book.payout(l.fixed);
    if (taken === undefined || taken.sourceKey !== sourceKey) return false;
    return (l.day > line.day || (l.day === line.day && l.seq > line.seq)) && (taken.row.day < mine.row.day || (taken.row.day === mine.row.day && taken.row.rowid < mine.row.rowid));
  });
  if (across) return pick('pair_across');
  return { kind: 'one', match: found(mine, line.day), alike: reach.filter((p) => p !== mine).length, candidates };
}

/**
 * May this payout be booked on this line, and how did it come to it: `answered` (the rule's answer, or the line's own
 * fixed payout) or `picked` (a candidate a person took against it or from a pick). Null when the line cannot take it.
 */
export function payoutOfferedTo(
  ctx: WorkspaceContext,
  bankTxnId: string,
  payout: { system: string; processor: string; payoutEventId: string },
): { how: 'answered' | 'picked'; dayDistance: number } | null {
  const answer = payoutAnswerOf(ctx, bankTxnId);
  const is = (m: PayoutFound): boolean => m.row.source_system === payout.system && m.row.source_processor === payout.processor && m.row.event_id === payout.payoutEventId;
  if (answer.kind === 'fixed' || answer.kind === 'one') {
    if (is(answer.match)) return { how: 'answered', dayDistance: answer.match.dayDistance };
  }
  if (answer.kind === 'one' || answer.kind === 'pick') {
    const taken = answer.candidates.find(is);
    // A payout beyond `PAYOUT_MATCH_DAYS` is a person's to take only where the line is a pick (point 5); on a line the
    // rule answered, another payout within reach may be taken against the answer.
    if (taken !== undefined && (answer.kind === 'pick' || taken.dayDistance <= PAYOUT_MATCH_DAYS)) return { how: 'picked', dayDistance: taken.dayDistance };
  }
  return null;
}

/**
 * What an answer «Keine Auszahlung» (or taking it back) for this line stands on, as an agent's proposal pins it: the line
 * itself, whether it is decided and by what, and the payouts it could be. A line called no payout names what it would be
 * offered again. Why the book asks (`why`) is left out: another line that arrives can change the reason and leave the same
 * payouts to choose from. The candidates come in one fixed order, so the pin does not hang on how they are listed.
 */
export function payoutAnswerBasis(ctx: WorkspaceContext, bankTxnId: string): unknown {
  const line = ctx.store.db
    .prepare(
      `SELECT t.amount_minor, t.credit_debit, t.currency, t.reversal_ind, t.booking_date, t.value_date, t.payer_name, x.counterparty_name, x.counterparty_iban, d.state, d.entry_id
         FROM bank_txn t
         LEFT JOIN bank_txn_detail x ON x.workspace_id = t.workspace_id AND x.bank_txn_id = t.id
         LEFT JOIN bank_line_decision d ON d.workspace_id = t.workspace_id AND d.bank_txn_id = t.id AND d.superseded_at IS NULL
        WHERE t.workspace_id = ? AND t.id = ?`,
    )
    .get(ctx.workspaceId, bankTxnId);
  if (line === undefined) return null;
  const facts = (p: PayoutFound): unknown[] => [p.row.source_system, p.row.source_processor, p.row.event_id, p.row.day, p.row.amount_minor];
  const said = (a: PayoutAnswer): unknown => ({
    kind: a.kind,
    payout: a.kind === 'one' || a.kind === 'fixed' ? facts(a.match) : null,
    candidates: a.kind === 'one' || a.kind === 'pick' ? a.candidates.map((p) => JSON.stringify(facts(p))).sort() : [],
  });
  const answer = payoutAnswerOf(ctx, bankTxnId);
  return { line, answer: said(answer), offered: answer.kind === 'no_payout' ? said(payoutAnswerOf(ctx, bankTxnId, { asIfAsked: true })) : null };
}

/**
 * The OPEN bank lines a person called no payout (the newest answer of the line is `none`). The bank inbox marks them,
 * so the chooser can show the answer and the way back.
 */
export function linesSaidNoPayout(ctx: WorkspaceContext): Set<string> {
  const out = new Set<string>();
  for (const r of ctx.store.db
    .prepare(
      `SELECT p.bank_txn_id AS id, p.answer
         FROM settlement_payout_line p
        WHERE p.workspace_id = ?
        ORDER BY p.rowid`,
    )
    .all(ctx.workspaceId) as { id: string; answer: string }[]) {
    if (r.answer === 'none') out.add(r.id);
    else out.delete(r.id);
  }
  return out;
}

/** The free payouts a line can be: its answer, or what a person may pick. Empty for a line that took one or is none. */
export function payoutCandidatesOf(ctx: WorkspaceContext, bankTxnId: string): PayoutFound[] {
  const answer = payoutAnswerOf(ctx, bankTxnId);
  return answer.kind === 'one' || answer.kind === 'pick' ? answer.candidates : [];
}

/**
 * Point 1: keep which payout the line took. INSIDE the transaction that books the payout from the bank line, after its
 * entry is posted: the row and the entry commit together or not at all, and a replayed key never reaches here.
 */
export function recordPayoutLine(
  ctx: WorkspaceContext,
  pair: { bankTxnId: string; system: string; processor: string; payoutEventId: string; entryId: string; how: 'answered' | 'picked'; dayDistance: number },
): string {
  const id = ctx.ids.next('stlpol');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, source_system, source_processor, payout_event_id, entry_id, how, day_distance, actor, at)
       VALUES (?, ?, ?, 'payout', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, pair.bankTxnId, pair.system, pair.processor, pair.payoutEventId, pair.entryId, pair.how, pair.dayDistance, ctx.actor, now);
  ctx.audit.record({ entityKind: 'settlement_payout_line', entityId: id, action: 'create', actor: ctx.actor, at: now });
  return id;
}

/** Point 5: a person's answer "this line is no payout" (`none`), or taking it back (`ask`). Inside the caller's transaction. */
export function recordPayoutAnswer(ctx: WorkspaceContext, bankTxnId: string, answer: 'none' | 'ask'): string {
  const id = ctx.ids.next('stlpol');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare('INSERT INTO settlement_payout_line (id, workspace_id, bank_txn_id, answer, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, bankTxnId, answer, ctx.actor, now);
  ctx.audit.record({ entityKind: 'settlement_payout_line', entityId: id, action: 'create', actor: ctx.actor, at: now });
  return id;
}
