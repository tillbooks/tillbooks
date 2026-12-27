/**
 * A43 §2c, TWO SOURCES THAT SHOW THE SAME MONEY (case set-two-sources). A shop's export lists its orders, the card
 * provider's export lists the card payments of the same orders: booked as sales both, turnover and VAT stand twice. The book
 * holds which sources book turnover and the numbers their sales carry. It does not hold that one shows the payments of the
 * other, so TILL asks once per PAIR of sources and keeps the answer (`state_settlement_pair`, topic 'pair' of
 * `settlement_source_statement`, append-only, the newest of a pair holds):
 *
 *  - `own`: both have sales of their own, for good.
 *  - `payments`: from a day on, the sales of this source are payments of the other's: they go to the other source's clearing
 *    account, gross, without VAT. Before that day they stay turnover, but for one whose number the other source shows too:
 *    that one waits for a word on it (`before_day`), whichever side of the day the other sale stands on.
 *  - `both`: from a day on, a sale whose number is that of exactly one sale of the other goes there; any other one waits, and
 *    somebody says of it what it is (`answer_settlement_sale`), one by one or for the ones listed. No statement makes a sale
 *    without a number turnover: TILL would book it beside an order it cannot see.
 *    A number found only in a reading of the other source that is not answered or not booked yet (`readingAnswer.ts`) waits
 *    for that (`reading_waits`): the order would be booked beside the payment later. A number that is only the ID of a sale without
 *    a number of its own (a table read without a column for it) is no proof: it waits for a word on the one sale
 *    (`number_is_id`).
 *
 * WHO WAITS while a pair is not stated: the source that has no turnover on the books beside one that has, else the one whose
 * sales came second. Two sources in use before this version (topic
 * 'in_use', written once by the upgrade) are never held; the check before filing names the pair until it is stated.
 *
 * ONE FUNCTION says what today's answers make of a sale (`SourcePairs.saysOf`): its own turnover, a payment of X, the money of
 * an invoice, or open. Booking asks it (`route`: the import, the payout's plan, the Pendenzen, the review), after the template and
 * after who waits for an unstated pair. What is BOOKED is compared with it in one table (`saleJudge.ts`), by the check before
 * filing, by the answers that change it and by the marking. No amount and no sum of a day ever decides; they are shown beside the
 * question.
 *
 * §H-TENANT: every query names the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { Bookings } from './bookings.js';
import type { BookedWord } from './bookings.js';
import { activeOverridesOf } from './overrides.js';
import { isTestEvent } from './flags.js';
import { plainIdOf } from './readings.js';
import { InvoiceQuestions, sameNumber } from './saleInvoice.js';
import type { AskedEvent, InvoiceCandidate, InvoiceQuestion } from './saleInvoice.js';
import type { SettlementTemplate } from './template.js';
import { accountAt, ClearingBook, holderOf } from './clearingDays.js';
import type { ClearingRow } from './clearingDays.js';

export const PAIR_ANSWERS = ['own', 'payments', 'both', 'withdraw'] as const;
export type PairAnswer = (typeof PAIR_ANSWERS)[number];

export type SourceName = { system: string; processor: string };
const keyOf = (s: SourceName): string => JSON.stringify([s.system, s.processor]);
const LAST_DAY = '9999-12-31';
const pairOf = (a: SourceName, b: SourceName): string => JSON.stringify([keyOf(a), keyOf(b)].sort());
export const sameSource = (a: SourceName, b: SourceName): boolean => a.system === b.system && a.processor === b.processor;

/** The newest statement of a pair: `source` shows payments of `other` (payments, both), or neither does (own). */
export interface PairStatement {
  source: SourceName;
  other: SourceName;
  answer: Exclude<PairAnswer, 'withdraw'>;
  from: string | null;
  reason: string | null;
  actor: string;
  at: string;
}

export type SaleRoute =
  | { to: 'own' }
  | { to: 'invoice'; asked: InvoiceQuestion }
  /** A payment for `of`: gross to its clearing account. `word`: what says so, an answer to this one sale, a statement or the template. */
  | { to: 'payment'; of: SourceName; accountId: string; word: Exclude<BookedWord, 'hand'> }
  | { to: 'waits'; why: OpenWhy | 'not_stated' | 'no_template'; others: SourceName[] };

/** Why today's answers leave a sale open. `before_day`: it is from before a statement's first day, and the other source shows its number. */
export type OpenWhy = 'no_number' | 'several' | 'reading_waits' | 'number_is_id' | 'before_day';
type Settled = { is: 'own'; by: 'statement' } | { is: 'payment'; of: SourceName; by: 'statement' };
/** `otherwise`: what holds without the doubt, booked under `settlement.same_event_again` = `book`. */
export type PairWord = Settled | { is: 'open'; why: OpenWhy; others: SourceName[]; otherwise: Settled };
export type Says = PairWord | { is: 'own'; by: 'answer' } | { is: 'payment'; of: SourceName; by: 'answer' } | { is: 'invoice'; documents: InvoiceCandidate[] };

/** The events of a source whose import booked them as payments of another source's sales, and whose. */
export function paymentsForOthers(ctx: WorkspaceContext, system: string, processor: string): Map<string, SourceName> {
  const booked = [...new Bookings(ctx).of({ system, processor }).values()].flat();
  return new Map(booked.flatMap((b) => (b.madeBy === 'import' && b.as === 'payment_of' && b.of !== null ? [[b.eventId, b.of]] : [])));
}

export interface Known extends SourceName {
  template: SettlementTemplate;
  /** Which clearing account it has on which day (`clearingDays.ts`). */
  clearing: readonly ClearingRow[];
  /** The place of its first sale among all sources (0: in use before this version), or null while it has none. */
  first: number | null;
  inUse: boolean;
}

interface Hits {
  sales: Map<string, Set<string>>;
  refunds: Map<string, Set<string>>;
}

const OWN: SaleRoute = { to: 'own' };

/** The pairs of the company's sources, as the books stand now. Made for one act: it keeps what it read. */
export class SourcePairs {
  private known: Map<string, Known> | null = null;
  private stated: Map<string, PairStatement> | null = null;
  private readonly hits = new Map<string, Hits>();
  private readonly readUnsaid = new Map<string, Set<string>>();
  private readonly bare = new Map<string, Set<string>>();
  private readonly turnover = new Map<string, boolean>();
  /** By source, the sales that are left out: kept off by a person, or tests. Read once, `tests` only where something is flagged. */
  private readonly leftOut = new Map<string, { off: Set<string>; tests: boolean; test: Map<string, boolean> }>();
  readonly bookings: Bookings;

  constructor(readonly ctx: WorkspaceContext) {
    this.bookings = new Bookings(ctx);
  }

  /** Every source with a template, with the place of its first sale. */
  sources(): Map<string, Known> {
    if (this.known === null) {
      const db = this.ctx.store.db;
      this.known = new Map();
      const firsts = new Map(
        (
          db
            .prepare(
              `SELECT f.source_system AS system, f.source_processor AS processor, MIN(f.rowid) AS first FROM settlement_feed_event f
                WHERE f.workspace_id = ? AND f.kind = 'sale' AND f.test = 0 GROUP BY 1, 2`,
            )
            .all(this.ctx.workspaceId) as (SourceName & { first: number })[]
        ).map((r) => [keyOf(r), r.first]),
      );
      const inUse = new Set(
        (
          db.prepare("SELECT source_system AS system, source_processor AS processor FROM settlement_source_statement WHERE workspace_id = ? AND topic = 'in_use'").all(this.ctx.workspaceId) as SourceName[]
        ).map(keyOf),
      );
      const rows = db.prepare('SELECT source_system AS system, source_processor AS processor, template_json AS json FROM settlement_template WHERE workspace_id = ? ORDER BY 1, 2').all(this.ctx.workspaceId) as (SourceName & { json: string })[];
      const days = new Map(new ClearingBook(this.ctx).lists.map((l) => [keyOf(l), l.rows]));
      for (const { system, processor, json } of rows) {
        const k = keyOf({ system, processor });
        const template = JSON.parse(json) as SettlementTemplate;
        this.known.set(k, { system, processor, template, clearing: days.get(k) ?? [{ accountId: template.clearingAccountId, from: null }], inUse: inUse.has(k), first: inUse.has(k) ? 0 : (firsts.get(k) ?? null) });
      }
    }
    return this.known;
  }

  source(s: SourceName): Known | undefined {
    return this.sources().get(keyOf(s));
  }

  statements(): PairStatement[] {
    if (this.stated === null) {
      this.stated = new Map();
      const rows = this.ctx.store.db
        .prepare(
          `SELECT source_system AS system, source_processor AS processor, other_system AS otherSystem, other_processor AS otherProcessor, answer, from_day AS "from", reason, actor, at
             FROM settlement_source_statement WHERE workspace_id = ? AND topic = 'pair' ORDER BY rowid`,
        )
        .all(this.ctx.workspaceId) as (SourceName & { otherSystem: string; otherProcessor: string; answer: PairAnswer; from: string | null; reason: string | null; actor: string; at: string })[];
      for (const r of rows) {
        const source = { system: r.system, processor: r.processor };
        const other = { system: r.otherSystem, processor: r.otherProcessor };
        if (r.answer === 'withdraw') this.stated.delete(pairOf(source, other));
        else this.stated.set(pairOf(source, other), { source, other, answer: r.answer, from: r.from, reason: r.reason, actor: r.actor, at: r.at });
      }
    }
    return [...this.stated.values()];
  }

  /**
   * Do two sources keep their money on one clearing account on that day (without one: today)? Then a payment of the one stands
   * where a payment of the other would.
   */
  sameClearing(a: SourceName, b: SourceName, day?: string): boolean {
    const [x, y] = [this.source(a), this.source(b)];
    return x !== undefined && y !== undefined && accountAt(x.clearing, day ?? LAST_DAY) === accountAt(y.clearing, day ?? LAST_DAY);
  }

  statementOf(a: SourceName, b: SourceName): PairStatement | null {
    this.statements();
    return (this.stated as Map<string, PairStatement>).get(pairOf(a, b)) ?? null;
  }

  /**
   * The source whose clearing account a rule books against, without a tax code: such a kind is a payment by the template itself.
   * An account can pass from one source to another (A42 §18): `holderOf` says whose it is on the day of the sale (without a day: today).
   */
  private byTemplate(s: Known, kind: 'sale' | 'refund', day: string = LAST_DAY): Known | null {
    const rule = s.template.kinds[kind];
    if (rule === undefined || rule.action !== 'book' || rule.taxCode !== null) return null;
    const id = rule.accountId;
    if (accountAt(s.clearing, day) === id) return null;
    return holderOf([...this.sources().values()].filter((o) => !sameSource(o, s)), (o) => o.clearing, s.clearing, id, day);
  }

  /** Does a source book its sales as turnover (by its template, and no statement makes all of them payments)? */
  private booksTurnover(s: Known): boolean {
    return s.first !== null && s.template.kinds.sale?.action === 'book' && this.byTemplate(s, 'sale') === null && !this.statements().some((p) => p.answer === 'payments' && p.from === null && sameSource(p.source, s));
  }

  /** The other sources a pair with `s` is not stated for, both booking turnover. */
  unstated(s: SourceName): (Known & { first: number })[] {
    const me = this.source(s);
    if (me === undefined || !this.booksTurnover(me)) return [];
    return [...this.sources().values()].filter((o): o is Known & { first: number } => !sameSource(o, me) && this.booksTurnover(o) && this.statementOf(me, o) === null);
  }

  /**
   * Has the source turnover on the books that nobody said a word about? Without the sales answered one by one: those say
   * nothing of the others.
   */
  private onBooks(s: SourceName): boolean {
    const k = keyOf(s);
    const kept = this.turnover.get(k);
    if (kept !== undefined) return kept;
    const last = new InvoiceQuestions(this.ctx, s.system, s.processor).lastAnswers();
    const unsaid = (id: string): boolean => {
      const a = last.get(id);
      return a === undefined || a.answer === 'withdraw' || a.byStatement;
    };
    const out = [...this.bookings.standing(s)].some(([id, list]) => list.some((b) => b.as === 'turnover' && (b.amountMinor ?? 1) > 0) && unsaid(id));
    this.turnover.set(k, out);
    return out;
  }

  /**
   * Those of them the sales of `s` wait for, unless both were in use before this version: the one that has turnover on the
   * books while `s` has none, else the one that was there first.
   */
  heldBy(s: SourceName): SourceName[] {
    const me = this.source(s);
    if (me === undefined || me.first === null) return [];
    return this.unstated(me)
      .filter((o) => {
        if (o.inUse && me.inUse) return false;
        const [mine, theirs] = [this.onBooks(me), this.onBooks(o)];
        return mine === theirs ? o.first < (me.first as number) : theirs;
      })
      .map(({ system, processor }) => ({ system, processor }));
  }

  private numbersIn(o: SourceName): Hits {
    const k = keyOf(o);
    const kept = this.hits.get(k);
    if (kept !== undefined) return kept;
    const out: Hits = { sales: new Map(), refunds: new Map() };
    const at = { ws: this.ctx.workspaceId, system: o.system, processor: o.processor };
    const rows = this.ctx.store.db
      .prepare(
        `SELECT f.event_id AS id, f.kind AS kind, d.number AS number FROM settlement_event_document d
           JOIN settlement_feed_event f ON f.workspace_id = d.workspace_id AND f.source_system = d.source_system AND f.source_processor = d.source_processor AND f.event_id = d.event_id
          WHERE d.workspace_id = @ws AND d.source_system = @system AND d.source_processor = @processor AND f.kind IN ('sale', 'refund')
         UNION SELECT f.event_id, f.kind, json_extract(f.refs_json, '$.invoiceNumber') FROM settlement_feed_event f
          WHERE f.workspace_id = @ws AND f.source_system = @system AND f.source_processor = @processor AND f.kind IN ('sale', 'refund') AND json_valid(f.refs_json)
         UNION SELECT s.event_id, s.kind, s.document_number FROM settlement_event s
          WHERE s.workspace_id = @ws AND s.source_system = @system AND s.source_processor = @processor AND s.kind IN ('sale', 'refund')`,
      )
      .all(at) as { id: string; kind: 'sale' | 'refund'; number: unknown }[];
    for (const r of rows) {
      const n = typeof r.number === 'string' ? sameNumber(r.number) : '';
      if (n.length === 0) continue;
      const map = r.kind === 'sale' ? out.sales : out.refunds;
      const ids = map.get(n);
      if (ids === undefined) map.set(n, new Set([r.id]));
      else ids.add(r.id);
    }
    this.hits.set(k, out);
    return out;
  }

  /** The sales of `o` that carry one of these numbers (for a refund, its refunds where no sale does), without tests and what a person keeps off. */
  salesWith(o: SourceName, numbers: ReadonlySet<string>, kind: string): string[] {
    const { sales, refunds } = this.numbersIn(o);
    const out = this.leftOutOf(o);
    const of = (map: Map<string, Set<string>>): string[] =>
      [...new Set([...numbers].flatMap((n) => [...(map.get(n) ?? [])]))].filter((id) => {
        if (out.off.has(id)) return false;
        if (!out.tests) return true;
        const test = out.test.get(id) ?? isTestEvent(this.ctx, o.system, o.processor, id);
        out.test.set(id, test);
        return !test;
      });
    const found = of(sales);
    return found.length > 0 || kind !== 'refund' ? found : of(refunds);
  }

  private leftOutOf(o: SourceName): { off: Set<string>; tests: boolean; test: Map<string, boolean> } {
    const k = keyOf(o);
    const kept = this.leftOut.get(k) ?? {
      off: new Set([...activeOverridesOf(this.ctx, o.system, o.processor)].flatMap(([id, a]) => (a.entryId === null ? [id] : []))),
      tests: this.ctx.store.db.prepare('SELECT 1 FROM settlement_feed_flag WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND test = 1 LIMIT 1').get(this.ctx.workspaceId, o.system, o.processor) !== undefined,
      test: new Map<string, boolean>(),
    };
    this.leftOut.set(k, kept);
    return kept;
  }

  /** The sources that show these numbers among the ones named, each with its sales. */
  hitsAt(others: readonly SourceName[], numbers: ReadonlySet<string>, kind: string): { of: SourceName; ids: string[] }[] {
    return numbers.size === 0 ? [] : others.map((of) => ({ of, ids: this.salesWith(of, numbers, kind) })).filter((h) => h.ids.length > 0);
  }

  /**
   * Those among `others` with a sale of one of these numbers that was read and waits for the answer which reading of its source
   * counts (`readings.ts`). It is not on the books and has no id there yet, but it is a sale of that source all the same.
   */
  waitingAt(others: readonly SourceName[], numbers: ReadonlySet<string>): SourceName[] {
    return numbers.size === 0 ? [] : others.filter((o) => { const theirs = this.numbersWaiting(o); return [...numbers].some((n) => theirs.has(n)); });
  }

  private numbersWaiting(o: SourceName): Set<string> {
    const k = keyOf(o);
    const kept = this.readUnsaid.get(k);
    if (kept !== undefined) return kept;
    const rows = this.ctx.store.db
      .prepare(
        `SELECT COALESCE(r.document_number, json_extract(r.event_json, '$.refs.invoiceNumber'), r.minted_id) AS number, json_extract(r.event_json, '$.refs.invoiceNumber') AS other FROM settlement_reading_row r
          WHERE r.workspace_id = ? AND r.source_system = ? AND r.source_processor = ? AND r.state = 'waiting' AND r.kind IN ('sale', 'refund')
            AND NOT EXISTS (SELECT 1 FROM settlement_reading_row n WHERE n.workspace_id = r.workspace_id AND n.source_system = r.source_system AND n.source_processor = r.source_processor
                              AND n.reading = r.reading AND n.minted_id = r.minted_id AND n.rowid > r.rowid)`,
      )
      .all(this.ctx.workspaceId, o.system, o.processor) as { number: string; other: unknown }[];
    const out = new Set(rows.flatMap((r) => [r.number, r.other]).flatMap((n) => (typeof n === 'string' && sameNumber(n).length > 0 ? [sameNumber(n)] : [])));
    this.readUnsaid.set(k, out);
    return out;
  }

  /**
   * Those among `others` with a sale that has no number of its own and one of these as its ID: a table read without a column for
   * the number has the order number there. The same text is no proof, so it only makes a sale wait, and names a booked one.
   */
  idsLike(others: readonly SourceName[], numbers: ReadonlySet<string>): SourceName[] {
    return numbers.size === 0 ? [] : others.filter((o) => { const theirs = this.bareIds(o); return [...numbers].some((n) => theirs.has(n)); });
  }

  private bareIds(o: SourceName): Set<string> {
    const k = keyOf(o);
    const kept = this.bare.get(k);
    if (kept !== undefined) return kept;
    const { sales, refunds } = this.numbersIn(o);
    const numbered = new Set([...sales.values(), ...refunds.values()].flatMap((ids) => [...ids]));
    const rows = this.ctx.store.db
      .prepare(
        `SELECT f.event_id AS id FROM settlement_feed_event f
          WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') AND f.test = 0`,
      )
      .all(this.ctx.workspaceId, o.system, o.processor) as { id: string }[];
    // Stored beside another reading's id text, an id ends in `~<4 hex>` (`readings.ts`): the number is what stands before it.
    const out = new Set(rows.filter((r) => !numbered.has(r.id)).flatMap((r) => [r.id, plainIdOf(r.id)]).map(sameNumber).filter((n) => n.length > 0));
    this.bare.set(k, out);
    return out;
  }

  /** The numbers each sale and refund of a source carries; one without a number is not in it. */
  numbersById(o: SourceName): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    const { sales, refunds } = this.numbersIn(o);
    for (const map of [sales, refunds]) for (const [n, ids] of map) for (const id of ids) out.set(id, (out.get(id) ?? new Set()).add(n));
    return out;
  }

  /** The sales of `a` that carry a number of a sale of `b`. */
  withNumberOf(a: SourceName, b: SourceName): Set<string> {
    const theirs = this.numbersIn(b).sales;
    return new Set([...this.numbersIn(a).sales].flatMap(([n, ids]) => (theirs.has(n) ? [...ids] : [])));
  }

  /**
   * The sources whose statement begins after the day of a sale of `s`, and which show its number all the same: as a sale, as one
   * read and not booked yet, or as the id of one without a number. The statement leaves such a sale turnover, the number says
   * that the other source has it too: nobody has said which of the two holds.
   */
  beforeDay(s: SourceName, numbers: ReadonlySet<string>, e: { kind: string; day: string }): SourceName[] {
    if (numbers.size === 0) return [];
    const later = this.statements().filter((p) => p.answer !== 'own' && sameSource(p.source, s) && p.from !== null && e.day < p.from).map((p) => p.other);
    return later.filter((o) => this.salesWith(o, numbers, e.kind).length > 0 || this.waitingAt([o], numbers).length > 0 || this.idsLike([o], numbers).length > 0);
  }

  /** What the two show beside each other, for the question: it decides nothing. */
  found(a: SourceName, b: SourceName): { sameNumber: number; sharedDays: number; equalDays: number } {
    const same = this.withNumberOf(a, b);
    const days = this.ctx.store.db.prepare(
      `SELECT f.day AS day, SUM(f.amount_minor) AS total FROM settlement_feed_event f
        WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind = 'sale' AND f.test = 0 GROUP BY f.day`,
    );
    const sums = (s: SourceName): { day: string; total: number }[] => days.all(this.ctx.workspaceId, s.system, s.processor) as { day: string; total: number }[];
    const of = new Map(sums(b).map((d) => [d.day, d.total]));
    const shared = sums(a).filter((d) => of.has(d.day));
    return { sameNumber: same.size, sharedDays: shared.length, equalDays: shared.filter((d) => of.get(d.day) === d.total).length };
  }

  /** Where a payment of `of` on that day stands: the clearing account it had then. */
  private pay(of: SourceName, word: Exclude<BookedWord, 'hand'>, day: string): SaleRoute {
    const other = this.source(of);
    if (other === undefined) return { to: 'waits', why: 'no_template', others: [of] };
    return { to: 'payment', of: { system: other.system, processor: other.processor }, accountId: accountAt(other.clearing, day), word };
  }

  /**
   * What today's answers make of a sale or refund (A43 §2c, «One rule»): the word on this one sale, the invoice its number names,
   * the statements of its pairs. It never looks at what is booked, who waits for an unstated pair, the setting or the template,
   * so an answer given later and one given first say the same.
   */
  saysOf(q: InvoiceQuestions, e: AskedEvent & { day: string }): Says {
    const said = q.saidOf(e.eventId);
    if (said?.answer === 'own') return { is: 'own', by: 'answer' };
    if (said?.answer === 'payment_of' && said.of !== null) return { is: 'payment', of: said.of, by: 'answer' };
    const documents = q.invoicesOf(e);
    return documents !== null ? { is: 'invoice', documents } : this.pairSays(q, e);
  }

  /** The same by the statements alone: what they make of a sale nobody said a word about. */
  pairSays(q: InvoiceQuestions, e: AskedEvent & { day: string }): PairWord {
    const covers = this.covering(q, e.day);
    const numbers = q.numbersOf(e.eventId, e.numbers);
    const own: Settled = { is: 'own', by: 'statement' };
    const pays = (of: SourceName): Settled => ({ is: 'payment', of, by: 'statement' });
    const open = (why: OpenWhy, others: SourceName[], otherwise: Settled): PairWord => ({ is: 'open', why, others, otherwise });
    const [one] = covers;
    if (one === undefined || (covers.length === 1 && one.answer === 'payments')) {
      // A source whose statement begins later shows its number, and the one that covers the day does not: nobody has said it.
      const early = this.beforeDay(q, numbers, e);
      if (one === undefined) return early.length > 0 ? open('before_day', early, own) : own;
      return early.length > 0 && this.hitsAt([one.other], numbers, e.kind).length === 0 ? open('before_day', [one.other, ...early], pays(one.other)) : pays(one.other);
    }
    const named = covers.map((p) => p.other);
    const hits = this.hitsAt(named, numbers, e.kind);
    const single = hits.length === 1 && hits[0]!.ids.length === 1 ? pays(hits[0]!.of) : null;
    // Its sale was read and waits for another answer: that comes first, then this one is known by itself.
    const unread = this.waitingAt(named.filter((o) => !hits.some((h) => sameSource(h.of, o))), numbers);
    if (unread.length > 0) return open(hits.length === 0 && unread.length === 1 ? 'reading_waits' : 'several', [...hits.map((h) => h.of), ...unread], single ?? own);
    if (single !== null) return single;
    if (hits.length > 0) return open('several', hits.map((h) => h.of), own);
    const like = this.idsLike(named, numbers);
    return like.length > 0 ? open('number_is_id', like, own) : open('no_number', named, own);
  }

  /** The statements that cover a day of a source: `payments` or `both`, said of it. */
  private covering(s: SourceName, day: string): PairStatement[] {
    return this.statements().filter((p) => p.answer !== 'own' && sameSource(p.source, s) && (p.from === null || day >= p.from));
  }

  /** How a sale or refund that is not booked would be booked now, or what it waits for (module header). */
  route(q: InvoiceQuestions, e: AskedEvent & { day: string }): SaleRoute {
    if ((e.kind !== 'sale' && e.kind !== 'refund') || e.amountMinor === 0) return OWN;
    const said = q.saidOf(e.eventId);
    if (said?.answer === 'own') return OWN;
    if (said?.answer === 'payment_of' && said.of !== null) return this.pay(said.of, 'answer', e.day);
    const asked = q.of(e);
    // The number names an invoice of TILL and a sale of the other source: nothing says which of the two it is.
    const both = asked?.state === 'pays' && asked.said !== true && this.shownAt(q, e);
    if (asked !== null && (!both || q.hold)) return { to: 'invoice', asked: both ? { ...asked, state: 'waits' } : asked };
    const me = this.source(q);
    const byTemplate = me === undefined ? null : this.byTemplate(me, e.kind, e.day);
    if (byTemplate !== null) return this.pay(byTemplate, 'template', e.day);
    const held = q.hold ? this.heldBy(q) : [];
    if (held.length > 0) return { to: 'waits', why: 'not_stated', others: held };
    const says = this.pairSays(q, e);
    if (says.is === 'open' && q.hold) return { to: 'waits', why: says.why, others: says.others };
    const settled = says.is === 'open' ? says.otherwise : says;
    return settled.is === 'own' ? OWN : this.pay(settled.of, 'statement', e.day);
  }

  /** Does a source of a statement that covers its day show its number, booked or read? */
  private shownAt(q: InvoiceQuestions, e: AskedEvent & { day: string }): boolean {
    const named = this.covering(q, e.day).map((p) => p.other);
    const numbers = q.numbersOf(e.eventId, e.numbers);
    return this.hitsAt(named, numbers, e.kind).length > 0 || this.waitingAt(named, numbers).length > 0;
  }

  /** Would `source` showing payments of `others` close a circle, in which no source books the turnover? Answers its members. */
  circle(source: SourceName, others: readonly SourceName[]): SourceName[] | null {
    // What the new statement replaces no longer counts.
    const replaced = new Set(others.map((o) => pairOf(source, o)));
    const edges = this.statements().filter((p) => p.answer !== 'own' && !replaced.has(pairOf(p.source, p.other)));
    const seen = new Set<string>();
    const walk = (at: SourceName, path: SourceName[]): SourceName[] | null => {
      if (sameSource(at, source)) return path;
      if (seen.has(keyOf(at))) return null;
      seen.add(keyOf(at));
      for (const p of edges) {
        const hit = sameSource(p.source, at) ? walk(p.other, [...path, p.other]) : null;
        if (hit !== null) return hit;
      }
      return null;
    };
    for (const o of others) {
      const hit = walk(o, [source, o]);
      if (hit !== null) return hit;
    }
    return null;
  }

  forget(): void {
    this.known = null;
    this.stated = null;
    this.hits.clear();
    this.readUnsaid.clear();
    this.bare.clear();
    this.turnover.clear();
    this.leftOut.clear();
    this.bookings.forget();
  }
}
