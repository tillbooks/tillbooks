/**
 * ONE SOURCE READ IN TWO WAYS (A43 §2a): a feed and a table, or a table under two id columns. The book does not know
 * whether an event of the one is a sale of the other, and no figure says so. So a DAY belongs to the reading that was
 * stated for it, by a person or by a Vorschlag a person approved (`state_settlement_reading`), and nothing is compared
 * to decide.
 *
 * FOR EVERY EVENT THAT ARRIVES (`ReadingBook.route`, asked by the import before anything of the event is written):
 *
 *  1. The book holds it from the same reading: as always, restatements included.
 *  2. No other reading of the source has a sale on the books: as always. A source read in one way is never asked.
 *  3. Nobody has said what this reading is: the event WAITS (`settlement_reading_row`), one question for the source.
 *  4. The reading counts on the event's day: it goes its normal way.
 *  5. It does not: the event stands OUTSIDE, in a list of its own, and never enters the book by itself.
 *
 * THE STATEMENT of a reading: `days` (from a day, to a day or open; `instead` names the readings that stop there),
 * `beside` (sales of its own, every day counts), `never`, `withdraw`. The newest of a reading holds. A reading that was
 * on the books before anybody stated anything is a BASE: it counts on every day no other reading took over.
 *
 * THE STORED ID. The id of one reading says nothing about the id of another, so an event whose id text another reading
 * holds is stored as `<id>~<4 hex of the reading>`. It depends on nothing but the reading and the
 * book, so an answer given to the event in a review still names it at the import. A fee (`<id>:fee`) takes its sale's.
 *
 * A PAYOUT books nothing while the template leaves its kind alone, so it is observed whatever its reading; which one a
 * bank line is offered is `payoutsMatching`'s.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { Bookings } from './bookings.js';
import type { DayEvent } from './dayMode.js';
import type { SettlementEvent } from './format.js';
import { activeOverridesOf, linkedEntriesOf } from './overrides.js';
import { mappingsOf, PRODUCER, ReadingKeys, readingOfMapping, readingRefsOf } from './readingKeys.js';
import { idColumnsOf } from './tableMapping.js';

export const READING_ANSWERS = ['days', 'beside', 'never', 'withdraw'] as const;
export type ReadingAnswer = (typeof READING_ANSWERS)[number];

/** `waiting`: nobody said what the reading is. `outside`: not its day. `seen`: outside, and a person looked at it. `taken_in`: on the books. */
export type RowState = 'waiting' | 'outside' | 'seen' | 'taken_in';

export interface Statement {
  seq: number;
  id: string;
  reading: string;
  answer: ReadingAnswer;
  from: string | null;
  to: string | null;
  instead: string[];
  /** The reading was on the books before it was first stated. */
  base: boolean;
  reason: string | null;
  actor: string;
  at: string;
}

export interface ReadingRow {
  seq: number;
  reading: string;
  mintedId: string;
  /** The id on the books; null while the row waits or stands outside. */
  eventId: string | null;
  state: RowState;
  byHand: boolean;
  kind: string;
  day: string;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
  documentNumber: string | null;
  payoutRef: string | null;
  /** The event as it was read (one of `till-settlement/v1`), while it is not on the books. */
  eventJson: string | null;
}

export type Routed = { to: 'book'; id: string; row: ReadingRow | undefined } | { to: 'waiting' | 'outside'; id: string; row: ReadingRow | undefined };

export const isPayoutKind = (kind: string | null): boolean => kind === 'bank_payout' || kind === 'bank_payout_summary';
/** A row that is not on the books and may come there. */
export const isOpenRow = (state: RowState): boolean => state === 'waiting' || state === 'outside' || state === 'seen';

/** `settlement.same_event_again`: `book` only when it says so. */
export const readingsHeldOf = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'settlement.same_event_again') !== 'book';

const NOT_PAYOUT = "kind NOT IN ('bank_payout', 'bank_payout_summary')";

/** The live events of one source, observed or booked, as a CTE `live`. Its parameters are the source twice. */
const LIVE_CTE = `WITH live AS (
  SELECT event_id, kind, day, amount_minor, net_minor, vat_minor, refs_json FROM settlement_feed_event
   WHERE workspace_id = ? AND source_system = ? AND source_processor = ?
  UNION ALL
  SELECT event_id, kind, day, amount_minor, net_minor, vat_minor, refs_json FROM settlement_event s
   WHERE workspace_id = ? AND source_system = ? AND source_processor = ?
     AND NOT EXISTS (SELECT 1 FROM settlement_feed_event f WHERE f.workspace_id = s.workspace_id AND f.source_system = s.source_system AND f.source_processor = s.source_processor AND f.event_id = s.event_id))`;
const REFS_COLUMNS = `CASE WHEN json_valid(refs_json) THEN json_extract(refs_json, '$.tableReading') END AS reading,
  CASE WHEN json_valid(refs_json) THEN json_extract(refs_json, '$.tableIdRecipe') END AS recipe`;

const ROW_COLUMNS = `r.rowid AS seq, r.reading, r.minted_id AS mintedId, r.event_id AS eventId, r.state, r.by_hand AS byHand, r.kind, r.day, r.amount_minor AS amountMinor,
  r.net_minor AS netMinor, r.vat_minor AS vatMinor, r.document_number AS documentNumber, r.payout_ref AS payoutRef, r.event_json AS eventJson`;

export interface LiveEvent {
  eventId: string;
  mintedId: string;
  reading: string;
  kind: string;
  day: string;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
}

/** The sales and the rest of one reading on one day, payouts left out. */
export interface HeldDay {
  reading: string;
  day: string;
  events: number;
  amountMinor: number;
}

/** An id without the ending a reading gives one whose text another reading holds. */
export const plainIdOf = (id: string): string => id.replace(/~[0-9a-f]{4}(\.\d+)?(?=(:fee)?$)/, '');
const suffixOf = (reading: string): string => createHash('sha256').update(reading).digest('hex').slice(0, 4);

export class ReadingBook {
  readonly hold: boolean;
  readonly keys: ReadingKeys;
  private readonly source: readonly [string, string, string];
  private heldCounts: Map<string, number> | undefined;
  private stated: Statement[] | undefined;
  private newest: Map<string, Statement> | undefined;
  private waitUnsaid: Set<string> | undefined;

  constructor(
    readonly ctx: WorkspaceContext,
    readonly system: string,
    readonly processor: string,
  ) {
    this.hold = readingsHeldOf(ctx);
    this.keys = new ReadingKeys(ctx, system, processor);
    this.source = [ctx.workspaceId, system, processor];
  }

  /** A question asked for every event of a file is compiled once. */
  private readonly compiled = new Map<string, Database.Statement<unknown[]>>();
  private query(sql: string): Database.Statement<unknown[]> {
    let q = this.compiled.get(sql);
    if (q === undefined) this.compiled.set(sql, (q = this.ctx.store.db.prepare<unknown[]>(sql)));
    return q;
  }

  // --- what was stated -----------------------------------------------------------------------------------------

  statements(): Statement[] {
    this.stated ??= (
      this.ctx.store.db
        .prepare(
          `SELECT rowid AS seq, id, reading, answer, from_day, to_day, instead_json, base, reason, actor, at FROM settlement_source_statement
            WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND topic = 'reading' ORDER BY rowid`,
        )
        .all(...this.source) as { seq: number; id: string; reading: string; answer: ReadingAnswer; from_day: string | null; to_day: string | null; instead_json: string; base: number; reason: string | null; actor: string; at: string }[]
    ).map((s) => ({ seq: s.seq, id: s.id, reading: s.reading, answer: s.answer, from: s.from_day, to: s.to_day, instead: JSON.parse(s.instead_json) as string[], base: s.base === 1, reason: s.reason, actor: s.actor, at: s.at }));
    return this.stated;
  }

  /** The newest statement of every reading that was stated and not withdrawn. */
  standing(): Map<string, Statement> {
    if (this.newest === undefined) {
      this.newest = new Map();
      for (const s of this.statements()) this.newest.set(s.reading, s);
      for (const [key, s] of this.newest) if (s.answer === 'withdraw') this.newest.delete(key);
    }
    return this.newest;
  }

  /** How many events of each reading are on the books or on their way there, payouts left out. */
  held(): Map<string, number> {
    if (this.heldCounts === undefined) {
      this.heldCounts = new Map();
      const rows = this.ctx.store.db
        .prepare(`${LIVE_CTE} SELECT ${REFS_COLUMNS}, COUNT(*) AS n FROM live WHERE ${NOT_PAYOUT} GROUP BY 1, 2`)
        .all(...this.source, ...this.source) as { reading: string | null; recipe: string | null; n: number }[];
      const refs = rows.map((r) => ({ n: r.n, ...readingRefsOf({ tableReading: r.reading, tableIdRecipe: r.recipe }) }));
      for (const r of refs) this.keys.learn(r);
      for (const r of refs) this.heldCounts.set(this.keys.of(r), (this.heldCounts.get(this.keys.of(r)) ?? 0) + r.n);
    }
    return this.heldCounts;
  }

  /** Something was written: the next question reads the tables again. */
  forget(): void {
    this.heldCounts = undefined;
    this.stated = undefined;
    this.newest = undefined;
    this.waitUnsaid = undefined;
  }

  isBase(reading: string): boolean {
    const first = this.statements().find((s) => s.reading === reading);
    return first !== undefined ? first.base : (this.held().get(reading) ?? 0) > 0;
  }

  /** The readings nobody stated that have rows waiting for that word (not taken in by hand, not only payouts). */
  private unjudged(): Set<string> {
    this.waitUnsaid ??= new Set(this.rows(['waiting']).flatMap((r) => (r.byHand || isPayoutKind(r.kind) || this.standing().has(r.reading) ? [] : [r.reading])));
    return this.waitUnsaid;
  }

  /** The other readings that have, or are to have, sales on the books. */
  othersOf(reading: string): string[] {
    const out = new Set<string>();
    for (const [key, n] of this.held()) if (n > 0) out.add(key);
    for (const [key, s] of this.standing()) if (s.answer !== 'never') out.add(key);
    out.delete(reading);
    return [...out].sort();
  }

  /** Does the reading count on the day? Null: nobody said what it is (module header). */
  counts(reading: string, day: string): boolean | null {
    const covers = (s: Statement): boolean => s.answer === 'beside' || (s.answer === 'days' && day >= (s.from as string) && (s.to === null || day <= s.to));
    const own = this.standing().get(reading);
    if (own?.answer === 'never') return false;
    const base = this.isBase(reading);
    // Two readings nobody judged, and nothing on the books: whichever went first would decide, so neither counts and both ask.
    if (own === undefined && !base) return this.othersOf(reading).length === 0 && ![...this.unjudged()].some((r) => r !== reading) ? true : null;
    const claim = own !== undefined && covers(own) ? own.seq : base ? 0 : null;
    if (claim === null) return false;
    for (const [key, s] of this.standing()) {
      if (key !== reading && s.answer === 'days' && s.seq > claim && s.instead.includes(reading) && covers(s)) return false;
    }
    return true;
  }

  // --- one event -----------------------------------------------------------------------------------------------

  /** The newest row of one event of a reading. */
  rowOf(reading: string, mintedId: string): ReadingRow | undefined {
    const r = this.query(
        `SELECT ${ROW_COLUMNS} FROM settlement_reading_row r
          WHERE r.workspace_id = ? AND r.source_system = ? AND r.source_processor = ? AND r.reading = ? AND r.minted_id = ? ORDER BY r.rowid DESC LIMIT 1`,
      )
      .get(...this.source, reading, mintedId) as (Omit<ReadingRow, 'byHand'> & { byHand: number }) | undefined;
    return r === undefined ? undefined : { ...r, byHand: r.byHand === 1 };
  }

  /** The refs of whatever is stored under an id text; undefined when the text is free. */
  private refsAt(eventId: string): string | null | undefined {
    const at = this.query(
        `SELECT refs_json FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?
         UNION ALL SELECT refs_json FROM settlement_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? LIMIT 1`,
      )
      .get(...this.source, eventId, ...this.source, eventId) as { refs_json: string | null } | undefined;
    return at === undefined ? undefined : at.refs_json;
  }

  /** The id a new event of a reading is stored under (module header, THE STORED ID). */
  freeId(reading: string, mintedId: string): string {
    const fee = mintedId.endsWith(':fee') ? ':fee' : '';
    const base = fee === '' ? mintedId : mintedId.slice(0, -fee.length);
    const free = (id: string): boolean => this.refsAt(id) === undefined;
    if (free(base + fee)) {
      // The fee follows its sale: one of another reading under the plain id sends both elsewhere.
      const sale = fee === '' ? undefined : this.refsAt(base);
      if (sale === undefined || this.keys.of(readingRefsOf(sale)) === reading) return base + fee;
    }
    const plain = `${base}~${suffixOf(reading)}`;
    for (let n = 1; ; n += 1) {
      const id = `${plain}${n === 1 ? '' : `.${n}`}${fee}`;
      if (free(id)) return id;
    }
  }

  /** The id this reading's event has on the books, or null. */
  knownId(reading: string, mintedId: string, row = this.rowOf(reading, mintedId)): string | null {
    if (row !== undefined) return row.state === 'taken_in' ? row.eventId : null;
    const refs = this.refsAt(mintedId);
    return refs !== undefined && this.keys.of(readingRefsOf(refs)) === reading ? mintedId : null;
  }

  /** What becomes of an arriving event (module header). `booksPayouts`: the template books this event's kind. */
  route(reading: string, e: { id: string; kind: string; day: string }, booksKind: boolean): Routed {
    const row = this.rowOf(reading, e.id);
    const known = this.knownId(reading, e.id, row);
    if (known !== null) return { to: 'book', id: known, row };
    if (!this.hold) {
      // `book`: as before there were readings, an id text the book holds is that event.
      const text = this.refsAt(e.id) !== undefined;
      return { to: 'book', id: text ? e.id : this.freeId(reading, e.id), row };
    }
    const id = this.freeId(reading, e.id);
    if (isPayoutKind(e.kind) && !booksKind) return { to: 'book', id, row };
    // A row a person took in by hand and nobody booked yet stays with that answer.
    if (row?.state === 'waiting' && row.byHand) return { to: 'waiting', id, row };
    const counts = this.counts(reading, e.day);
    return { to: counts === null ? 'waiting' : counts ? 'book' : 'outside', id, row };
  }

  /** An event of the import that goes its normal way counts as on the books for the next one of the same document. */
  willHold(reading: string, kind: string): void {
    if (!isPayoutKind(kind)) this.held().set(reading, (this.held().get(reading) ?? 0) + 1);
  }

  // --- lists --------------------------------------------------------------------------------------------------

  /** The newest row of every event of the source that has one, in the given states. */
  rows(states: readonly RowState[], reading?: string): ReadingRow[] {
    return (
      this.ctx.store.db
        .prepare(
          `SELECT ${ROW_COLUMNS} FROM settlement_reading_row r
            WHERE r.workspace_id = ? AND r.source_system = ? AND r.source_processor = ? ${reading !== undefined ? 'AND r.reading = ?' : ''} AND r.state IN (${states.map(() => '?').join(', ')})
              AND NOT EXISTS (SELECT 1 FROM settlement_reading_row n WHERE n.workspace_id = r.workspace_id AND n.source_system = r.source_system AND n.source_processor = r.source_processor
                                AND n.reading = r.reading AND n.minted_id = r.minted_id AND n.rowid > r.rowid)
            ORDER BY r.day, r.rowid`,
        )
        .all(...this.source, ...(reading !== undefined ? [reading] : []), ...states) as (Omit<ReadingRow, 'byHand'> & { byHand: number })[]
    ).map((r) => ({ ...r, byHand: r.byHand === 1 }));
  }

  /** The live events of the source, or of one reading of it. */
  liveEvents(where = '', params: readonly unknown[] = []): LiveEvent[] {
    const minted = new Map(this.rows(['taken_in']).map((r) => [r.eventId, r.mintedId]));
    this.held();
    return (
      this.ctx.store.db
        .prepare(`${LIVE_CTE} SELECT event_id, kind, day, amount_minor, net_minor, vat_minor, ${REFS_COLUMNS} FROM live ${where} ORDER BY day, event_id`)
        .all(...this.source, ...this.source, ...params) as { event_id: string; kind: string; day: string; amount_minor: number; net_minor: number; vat_minor: number | null; reading: string | null; recipe: string | null }[]
    ).map((e) => ({
      eventId: e.event_id,
      mintedId: minted.get(e.event_id) ?? e.event_id,
      reading: this.keys.of(readingRefsOf({ tableReading: e.reading, tableIdRecipe: e.recipe })),
      kind: e.kind,
      day: e.day,
      amountMinor: e.amount_minor,
      netMinor: e.net_minor,
      vatMinor: e.vat_minor,
    }));
  }

  /**
   * The events (a fee like its sale) a person keeps off the books and that no entry books that stands today, or with a day stood
   * through it: reversed and marked, or never booked. The return of a quarter shows an entry reversed in the next one.
   */
  private keptOff(through?: string): Set<string> {
    const off = new Set([...activeOverridesOf(this.ctx, this.system, this.processor)].flatMap(([id, o]) => (o.entryId === null ? [id] : [])));
    if (off.size === 0) return off;
    const bookings = new Bookings(this.ctx);
    const entries = this.ctx.store.db
      .prepare(
        `SELECT s.event_id AS eventId, s.entry_id AS entryId FROM settlement_event s JOIN journal_entry e ON e.workspace_id = s.workspace_id AND e.id = s.entry_id AND e.status = 'posted'
          WHERE s.workspace_id = ? AND s.source_system = ? AND s.source_processor = ?`,
      )
      .all(...this.source) as { eventId: string; entryId: string }[];
    // A link a person took back is no booking of the event any more, whether or not its entry stands.
    for (const e of [...entries, ...linkedEntriesOf(this.ctx, this.system, this.processor)]) if (off.has(e.eventId) && bookings.stands(e.entryId, through)) off.delete(e.eventId);
    return off;
  }

  /**
   * Per reading and day what is on the books or on its way there, payouts left out, and rows a person took in by hand too when
   * asked. What somebody keeps off the books is on neither; `through` asks it of the books as they stood through that day.
   */
  heldDays(leaveOutByHand: boolean, through?: string): HeldDay[] {
    this.held();
    const byHand = leaveOutByHand ? new Set(this.rows(['taken_in']).filter((r) => r.byHand).map((r) => r.eventId)) : new Set();
    const out = new Map<string, HeldDay>();
    const add = (reading: string, day: string, events: number, amountMinor: number): void => {
      const d = out.get(`${reading}|${day}`) ?? { reading, day, events: 0, amountMinor: 0 };
      out.set(`${reading}|${day}`, { ...d, events: d.events + events, amountMinor: d.amountMinor + amountMinor });
    };
    const off = this.keptOff(through);
    if (byHand.size > 0 || off.size > 0) {
      for (const e of this.liveEvents(`WHERE ${NOT_PAYOUT}`)) if (!byHand.has(e.eventId) && !off.has(e.eventId)) add(e.reading, e.day, 1, e.amountMinor);
      return [...out.values()];
    }
    const rows = this.ctx.store.db
      .prepare(`${LIVE_CTE} SELECT ${REFS_COLUMNS}, day, COUNT(*) AS n, SUM(amount_minor) AS amount FROM live WHERE ${NOT_PAYOUT} GROUP BY 1, 2, 3 ORDER BY 3`)
      .all(...this.source, ...this.source) as { reading: string | null; recipe: string | null; day: string; n: number; amount: number }[];
    for (const r of rows) add(this.keys.of(readingRefsOf({ tableReading: r.reading, tableIdRecipe: r.recipe })), r.day, r.n, r.amount);
    return [...out.values()];
  }

  /** For the whole-day files (`dayMode.ts`): what ONE reading showed on each day, on the books or not, under its own ids. */
  shownByDay(reading: string, days: readonly string[]): Map<string, DayEvent[]> {
    const out = new Map<string, DayEvent[]>();
    if (days.length === 0) return out;
    const wanted = new Set(days);
    const [first, last] = [[...wanted].sort()[0] as string, [...wanted].sort().at(-1) as string];
    const add = (day: string, eventId: string, amountMinor: number): void => {
      if (wanted.has(day)) out.set(day, [...(out.get(day) ?? []), { eventId, amountMinor }]);
    };
    for (const e of this.liveEvents('WHERE day >= ? AND day <= ?', [first, last])) if (e.reading === reading) add(e.day, e.mintedId, e.amountMinor);
    for (const r of this.rows(['waiting', 'outside', 'seen'], reading)) add(r.day, r.mintedId, r.amountMinor);
    return out;
  }

  // --- writing -------------------------------------------------------------------------------------------------

  writeRow(
    r: { reading: string; mintedId: string; kind: string; day: string; amountMinor: number; netMinor: number; vatMinor: number | null; documentNumber: string | null; payoutRef: string | null },
    s: { state: RowState; eventId: string | null; eventJson: string | null; byHand?: boolean; pullId?: string | null; reason?: string | null },
  ): void {
    this
      .query(
        `INSERT INTO settlement_reading_row (id, workspace_id, source_system, source_processor, reading, minted_id, event_id, state, by_hand, kind, day, amount_minor, net_minor, vat_minor,
           document_number, payout_ref, event_json, pull_id, reason, actor, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.ctx.ids.next('stlrdg'), ...this.source, r.reading, r.mintedId, s.eventId, s.state, s.byHand === true ? 1 : 0, r.kind, r.day, r.amountMinor, r.netMinor, r.vatMinor,
        r.documentNumber, r.payoutRef, s.eventJson, s.pullId ?? null, s.reason ?? null, this.ctx.actor, this.ctx.clock.now(),
      );
  }
}

/** The words that name a reading: its door, and for a table the columns its ids come from. */
export function readingLabelOf(ctx: WorkspaceContext, system: string, processor: string, reading: string): { door: 'producer' | 'table'; idColumns: string[] | null } {
  if (reading === PRODUCER) return { door: 'producer', idColumns: null };
  const m = mappingsOf(ctx, system, processor).find((x) => readingOfMapping(x) === reading);
  return { door: 'table', idColumns: m === undefined ? null : idColumnsOf(m) };
}

const REFS_KEPT = ['chargeId', 'paymentIntentId', 'paymentId', 'transferId', 'payoutId', 'invoiceNumber', 'tableIdRecipe', 'tableReading', 'test'] as const;

/** Rappen as the document format writes them. */
export const decimal = (minor: number): string => `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** An event as it was read, as an event of `till-settlement/v1` again, so a row that is taken in later goes through the import itself. */
export function eventJsonOf(e: SettlementEvent, mintedId: string, rawRefs: unknown): string {
  let refs: Record<string, unknown> | undefined;
  if (e.refsJson !== null && !e.refsJson.includes('"truncated":true')) refs = JSON.parse(e.refsJson) as Record<string, unknown>;
  else if (rawRefs !== null && typeof rawRefs === 'object') {
    refs = {};
    for (const k of REFS_KEPT) {
      const v = (rawRefs as Record<string, unknown>)[k];
      if (typeof v === 'boolean' || (typeof v === 'string' && v.length <= 200)) refs[k] = v;
    }
  }
  return JSON.stringify({
    id: mintedId,
    kind: e.kind,
    day: e.day,
    currency: e.currency,
    amount: decimal(e.amountMinor),
    net: decimal(e.netMinor),
    vat: e.vatMinor === null ? null : { amount: decimal(e.vatMinor), code: e.vatCode, rate: e.vatRate },
    ...(e.documentNumber !== null || e.documentType !== null ? { document: { type: e.documentType, number: e.documentNumber } } : {}),
    counterparty: e.counterparty,
    description: e.description,
    ...(refs !== undefined ? { refs } : {}),
  });
}
