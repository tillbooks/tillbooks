/**
 * A43 §2c, the act and the read on two sources that show the same money (`salePair.ts`):
 *
 *  - `state_settlement_pair`: what this source shows of the others named: `own` sales, their `payments`, `both`, or
 *    `withdraw` the statement. The sales that waited go through the import again in the same act, of every source.
 *  - `settlement_pair_questions` (a read): the pairs, what was stated, what TILL found beside the question, what waits.
 *
 * What is booked is never moved by a statement: the answer lists the sales booked otherwise than the answers say now
 * (`saleJudge.ts`), by MWST period, and the check before filing names them until their entries are reversed or a word settles them.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isSettlementDay } from './format.js';
import { pairSalesOf } from './pairFindings.js';
import type { PairSale } from './pairFindings.js';
import { freedBy, openNow } from './openNow.js';
import type { OpenEvent } from './openNow.js';
import { act, attempt, bookOf } from './readingAnswer.js';
import { sourceOf } from './saleAnswer.js';
import type { Source } from './saleAnswer.js';
import { InvoiceQuestions } from './saleInvoice.js';
import { accountAt } from './clearingDays.js';
import { PAIR_ANSWERS, sameSource, SourcePairs } from './salePair.js';
import type { Known, PairAnswer, PairStatement, SaleRoute, SourceName } from './salePair.js';
import { SoldThere } from './soldThere.js';
import { linesToBook, salesLinesOf } from './saleBooking.js';
import type { LineToBook, SalesLine } from './saleBooking.js';
import { bookedOtherwise, wordsBesideStatement } from './saleJudge.js';
import type { BookedOtherwise } from './saleJudge.js';
import { readSource } from './template.js';
import { send } from './send.js';
import type { Sent } from './send.js';

const LISTED = 200;
const OTHERS_MAX = 20;

export const PAIR_REFUSALS: Readonly<Record<string, string>> = {
  settlement_template_missing: 'a source named here has no booking template yet (set_settlement_template)',
  pair_circle: 'then each of these sources would show payments of the next one, and none would book the turnover: state another pair first',
  pair_not_stated: 'nothing was stated for this pair, so there is nothing to take back',
};

const refuse = (code: string, more: Record<string, unknown> = {}): Err => err(code, { reason: PAIR_REFUSALS[code] ?? code, ...more }) as Err;
const invalid = (field: string, reason: string): Err => err('invalid_input', { field, reason }) as Err;
const isErr = (x: unknown): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;

type Input = Readonly<Record<string, unknown>>;

export type StateSettlementPairOk = {
  statementIds: string[];
  system: string;
  processor: string;
  answer: PairAnswer;
  others: SourceName[];
  from: string | null;
  /** Sales of any source still waiting afterwards. */
  waiting: number;
  /** Sales and refunds of any source booked otherwise than the answers say now (`saleJudge.ts`): they stay until their entries are reversed or a word settles them. */
  bookedOtherwise: BookedOtherwise[];
  /** Sales of this source with a word of their own that differs from the statements: the word goes on holding. */
  wordsBeside: Events;
  /** What of any source is free and not booked now: `book_settlement_sales` books it, a word said again does not. */
  toBook: LineToBook[];
} & Sent;

interface PairPrepared extends Source {
  answer: PairAnswer;
  others: SourceName[];
  from: string | null;
  /** False: the answer alone; `book_settlement_sales` books. */
  book: boolean;
}

function preparePair(ctx: WorkspaceContext, input: Input): PairPrepared | Err {
  const s = sourceOf(input);
  if (isErr(s)) return s;
  const answer = input['answer'] as PairAnswer;
  if (!PAIR_ANSWERS.includes(answer)) return invalid('answer', `one of ${PAIR_ANSWERS.join(', ')}`);
  const list = input['others'];
  if (!Array.isArray(list) || list.length === 0 || list.length > OTHERS_MAX) return invalid('others', `the other sources: 1 to ${OTHERS_MAX} of { system, processor }`);
  const others: SourceName[] = [];
  for (const x of list) {
    const o = typeof x === 'object' && x !== null ? readSource(x as Input) : invalid('others', 'each one { system, processor }');
    if (isErr(o)) return o;
    if (sameSource(o, s) || others.some((y) => sameSource(o, y))) return invalid('others', 'each another source than this one, named once');
    others.push(o);
  }
  const shows = answer === 'payments' || answer === 'both';
  const from = input['from'] ?? null;
  if (from !== null && (!shows || !isSettlementDay(from))) return invalid('from', 'the first day it holds for, YYYY-MM-DD, only for payments and both');
  const book = bookOf(input);
  if (isErr(book)) return book;
  const pairs = new SourcePairs(ctx);
  const known: SourceName[] = [];
  for (const o of [s, ...others]) {
    const k = pairs.source(o);
    if (k === undefined) return refuse('settlement_template_missing', { system: o.system, processor: o.processor });
    known.push({ system: k.system, processor: k.processor });
  }
  const [me, ...them] = known as [SourceName, ...SourceName[]];
  if (answer === 'withdraw') for (const o of them) if (pairs.statementOf(me, o) === null) return refuse('pair_not_stated', { system: o.system, processor: o.processor });
  const circle = shows ? pairs.circle(me, them) : null;
  if (circle !== null) return refuse('pair_circle', { sources: circle });
  return { ...me, reason: s.reason, answer, others: them, from: from as string | null, book: book.book };
}

function waitingOf(q: InvoiceQuestions, pairs: SourcePairs, open: readonly OpenEvent[]): { sale: OpenEvent; route: Extract<SaleRoute, { to: 'waits' }> }[] {
  return open.filter((e) => e.asks === 'pair_waits' && sameSource(e, q)).flatMap((sale) => {
    const route = pairs.route(q, sale);
    return route.to === 'waits' ? [{ sale, route }] : [];
  });
}

function doPair(ctx: WorkspaceContext, p: PairPrepared): StateSettlementPairOk {
  // It sends what it frees in the sources it names. What it frees in a third one stands in `toBook`: nobody spoke of that source.
  const named = [{ system: p.system, processor: p.processor }, ...p.others];
  const sends = p.book && p.answer !== 'withdraw';
  const before = sends ? openNow(ctx, named) : [];
  const now = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO settlement_source_statement (id, workspace_id, source_system, source_processor, topic, reading, answer, from_day, other_system, other_processor, reason, actor, at)
     VALUES (?, ?, ?, ?, 'pair', '', ?, ?, ?, ?, ?, ?, ?)`,
  );
  const statementIds = p.others.map((o) => {
    const id = ctx.ids.next('stlstm');
    insert.run(id, ctx.workspaceId, p.system, p.processor, p.answer, p.from, o.system, o.processor, p.reason, ctx.actor, now);
    ctx.audit.record({ entityKind: 'settlement_source_statement', entityId: id, action: 'create', actor: ctx.actor, at: now });
    return id;
  });
  const done = send(ctx, sends ? freedBy(before, openNow(ctx, named)) : [], [], p.reason).answer;
  const after = new SourcePairs(ctx);
  const open = openNow(ctx, null, after);
  return {
    statementIds,
    system: p.system,
    processor: p.processor,
    answer: p.answer,
    others: p.others,
    from: p.from,
    waiting: open.filter((e) => e.asks === 'pair_waits').length,
    bookedOtherwise: bookedOtherwise(ctx, after),
    wordsBeside: wordsBesideStatement(ctx, after, p),
    ...done,
    toBook: linesToBook(ctx, after, open),
  };
}

export function stateSettlementPair(ctx: WorkspaceContext, input: Input): Result<StateSettlementPairOk> {
  return act(ctx, 'state_settlement_pair', input, preparePair, doPair);
}

/** The validation alone, for the seam that drafts an agent's call. */
export function prevalidateStateSettlementPair(ctx: WorkspaceContext, input: Input): Result | undefined {
  const p = preparePair(ctx, input);
  return isErr(p) ? p : undefined;
}

// --- the read -------------------------------------------------------------------------------------------------------

export type SettlementPairQuestionsOk = {
  pairs: {
    /** The source whose sales came second (or the one the statement is about), and the one that was there first. */
    source: SourceName;
    other: SourceName;
    statement: Omit<PairStatement, 'source' | 'other'> | null;
    /** Its sales wait until the pair is stated. */
    held: boolean;
    /** What TILL found, a remark and no answer: sales of `source` with a number of `other`, the days both have sales, and those of them with the same sum. */
    found: { sameNumber: number; sharedDays: number; equalDays: number };
  }[];
  waiting: {
    system: string;
    processor: string;
    count: number;
    list: { eventId: string; kind: string; day: string; amountMinor: number; vatMinor: number | null; number: string | null; why: Extract<SaleRoute, { to: 'waits' }>['why']; others: SourceName[] }[];
  }[];
  /** Sales that wait for nothing any more and are not booked: `book_settlement_sales` books them. */
  toBook: SalesLine[];
  /** The one pair named in the input, laid out for the question; null without one. */
  pair: SettlementPairView | null;
};

type Events = { events: number; amountMinor: number };
type Side = Events & { from: string | null; to: string | null };

export type SettlementPairView = {
  source: SourceName;
  other: SourceName;
  /** The number of each source's clearing account, and its name. */
  clearing: { source: string | null; other: string | null; sourceName: string | null; otherName: string | null };
  /** Sales and refunds, without tests: on the books or on their way there, and waiting for this answer. */
  sides: { source: { onBooks: Side; waiting: Side }; other: { onBooks: Side; waiting: Side } };
  /** The sales of `source` that carry a number of a sale of `other`. */
  sameNumber: Events;
  /** Every day both show, oldest first (at most 400). */
  sharedDays: { day: string; source: Events; other: Events }[];
  /** What the sales of `source` are as things stand, or, with `preview`, as they would be: by month. Null while the preview is refused. */
  effect: SettlementPairEffect | null;
  /** The act tried and taken back: its answer, or its refusal. */
  preview: Record<string, unknown> | null;
};

export type SettlementPairEffect = {
  months: { month: string; payments: Events; own: Events & { vatMinor: number }; waiting: Events }[];
  /** Of all of them, on the books. */
  booked: Events;
  /** Payments whose sale the other source has not booked (`soldThere.ts`), by month: turnover nobody booked. */
  noSale: { month: string; payments: Events }[];
  /** As in the answer of `state_settlement_pair`: of every source. */
  bookedOtherwise: BookedOtherwise[];
  wordsBeside: Events;
  /**
   * Turnover of both from before the statement's first day (`day`), without the sales somebody called their own: the statement
   * leaves them as they are, so the person who picks the day sees them. Null when one of the two has none.
   */
  bothBefore: { day: string; source: Events; other: Events } | null;
};

const sumOf = (list: readonly { amountMinor: number }[]): Events => ({ events: list.length, amountMinor: list.reduce((n, e) => n + e.amountMinor, 0) });
const nothing = (): Events => ({ events: 0, amountMinor: 0 });
const FIRST = '0000-01-01';
const LAST = '9999-12-31';
const DAYS_LISTED = 400;

function pairViewOf(ctx: WorkspaceContext, pairs: SourcePairs, input: Input): SettlementPairView | Err {
  const named = readSource(input);
  if (isErr(named)) return named;
  const o = typeof input['other'] === 'object' && input['other'] !== null ? readSource(input['other'] as Input) : invalid('other', 'the other source of the pair: { system, processor }');
  if (isErr(o)) return o;
  const [me, them] = [pairs.source(named), pairs.source(o)];
  for (const [k, n] of [[me, named], [them, o]] as const) if (k === undefined) return refuse('settlement_template_missing', { system: n.system, processor: n.processor });
  const source = { system: me!.system, processor: me!.processor };
  const other = { system: them!.system, processor: them!.processor };
  if (sameSource(source, other)) return invalid('other', 'another source than this one');

  const all = ctx.store.db.prepare(
    `SELECT f.event_id AS eventId, f.day, f.amount_minor AS amountMinor FROM settlement_feed_event f
      WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') AND f.test = 0 ORDER BY f.day, f.rowid`,
  );
  const eventsOf = (s: SourceName): { eventId: string; day: string; amountMinor: number }[] => all.all(ctx.workspaceId, s.system, s.processor) as { eventId: string; day: string; amountMinor: number }[];
  // A sale that waits for another answer (the invoice it names), one left out and one that paid an invoice are neither.
  const side = (s: SourceName): { onBooks: Side; waiting: Side } => {
    const list = pairSalesOf(ctx, pairs, s, FIRST, LAST, true);
    const of = (l: typeof list): Side => ({ ...sumOf(l), from: l[0]?.day ?? null, to: l[l.length - 1]?.day ?? null });
    return { onBooks: of(list.filter((e) => e.booked)), waiting: of(list.filter((e) => !e.booked)) };
  };
  const accountOf = (id: string): { number: string; name: string } | undefined =>
    ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { number: string; name: string } | undefined;
  const [mine, theirs] = [eventsOf(source), eventsOf(other)];
  const byDay = (list: typeof mine): Map<string, Events> => {
    const out = new Map<string, Events>();
    for (const e of list) {
      const d = out.get(e.day) ?? nothing();
      out.set(e.day, { events: d.events + 1, amountMinor: d.amountMinor + e.amountMinor });
    }
    return out;
  };
  const days = byDay(theirs);
  // The accounts the waiting sales would go through, each by its own day; with none waiting, the ones of today.
  const waits = [...new Set(pairSalesOf(ctx, pairs, source, FIRST, LAST, true).flatMap((e) => (e.booked ? [] : [e.day])))];
  const through = (k: Known): { number: string | null; name: string | null } => {
    const ids = waits.length === 0 ? [k.template.clearingAccountId] : waits.map((d) => accountAt(k.clearing, d));
    const list = [...new Set(ids)].flatMap((id) => accountOf(id) ?? []);
    return { number: list.map((a) => a.number).join(', ') || null, name: list.length === 1 ? list[0]!.name : null };
  };
  const [mineAt, theirsAt] = [through(me!), through(them!)];
  const same = pairs.withNumberOf(source, other);
  const view: SettlementPairView = {
    source,
    other,
    clearing: { source: mineAt.number, other: theirsAt.number, sourceName: mineAt.name, otherName: theirsAt.name },
    sides: { source: side(source), other: side(other) },
    sameNumber: sumOf(mine.filter((e) => same.has(e.eventId))),
    sharedDays: [...byDay(mine)].flatMap(([day, n]) => (days.has(day) ? [{ day, source: n, other: days.get(day) as Events }] : [])).slice(0, DAYS_LISTED),
    effect: null,
    preview: null,
  };
  const act = input['preview'];
  if (act === undefined || act === null) {
    view.effect = effectOf(ctx, source, other);
    return view;
  }
  if (typeof act !== 'object') return invalid('preview', 'the fields of state_settlement_pair');
  const p = preparePair(ctx, { idempotencyKey: 'preview', ...(act as Input), book: false });
  let effect: SettlementPairEffect | null = null;
  const tried = attempt(ctx, p, (c, q: PairPrepared) => {
    const done = doPair(c, q);
    effect = effectOf(c, source, other);
    return done;
  });
  view.effect = effect;
  view.preview = tried as Record<string, unknown>;
  return view;
}

/** What the sales of a source are by the answers that stand, with what the other source leaves open. */
function effectOf(ctx: WorkspaceContext, source: SourceName, other: SourceName): SettlementPairEffect {
  const pairs = new SourcePairs(ctx);
  const list = pairSalesOf(ctx, pairs, source, FIRST, LAST, true);
  const months = new Map<string, SettlementPairEffect['months'][number]>();
  for (const e of list) {
    const month = e.day.slice(0, 7);
    const m = months.get(month) ?? { month, payments: nothing(), own: { ...nothing(), vatMinor: 0 }, waiting: nothing() };
    months.set(month, m);
    const to: Events = e.is === 'payment' ? m.payments : e.is === 'waits' ? m.waiting : m.own;
    to.events += 1;
    to.amountMinor += e.amountMinor;
    if (to === m.own) m.own.vatMinor += e.vatMinor;
  }
  const there = new SoldThere(ctx, pairs);
  const unsold = new Map<string, Events>();
  for (const e of list) {
    if (e.is !== 'payment' || !sameSource(e.others[0] as SourceName, other) || e.settled || there.missing(source, other, e) !== 'no_sale') continue;
    const month = e.day.slice(0, 7);
    const n = unsold.get(month) ?? nothing();
    unsold.set(month, { events: n.events + 1, amountMinor: n.amountMinor + e.amountMinor });
  }
  const theirs = pairSalesOf(ctx, pairs, other, FIRST, LAST, true);
  const day = pairs.statementOf(source, other)?.from ?? null;
  const before = (sales: readonly PairSale[]): Events => sumOf(sales.filter((e) => day !== null && e.day < day && e.is === 'own' && e.name === null && e.said !== 'own'));
  const [mineBefore, theirsBefore] = [before(list), before(theirs)];
  return {
    months: [...months.values()],
    booked: sumOf(list.filter((e) => e.booked)),
    noSale: [...unsold].map(([month, payments]) => ({ month, payments })),
    bookedOtherwise: bookedOtherwise(ctx, pairs),
    wordsBeside: wordsBesideStatement(ctx, pairs, source),
    bothBefore: day === null || mineBefore.events === 0 || theirsBefore.events === 0 ? null : { day, source: mineBefore, other: theirsBefore },
  };
}

/** `settlement_pair_questions` (module header). Needs `read_books`. Names no payer. */
export function settlementPairQuestions(ctx: WorkspaceContext, input: Input = {}): Result<SettlementPairQuestionsOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Err;
  const pairs = new SourcePairs(ctx);
  const known = [...pairs.sources().values()];
  const out: SettlementPairQuestionsOk = { pairs: [], waiting: [], toBook: [], pair: null };
  const add = (source: SourceName, other: SourceName, statement: PairStatement | null, held: boolean): void => {
    const name = ({ system, processor }: SourceName): SourceName => ({ system, processor });
    const { source: _s, other: _o, ...stated } = statement ?? ({} as PairStatement);
    out.pairs.push({ source: name(source), other: name(other), statement: statement === null ? null : stated, held, found: pairs.found(source, other) });
  };
  for (const p of pairs.statements()) add(p.source, p.other, p, false);
  for (const s of known) {
    const held = new InvoiceQuestions(ctx, s.system, s.processor).hold ? pairs.heldBy(s) : [];
    for (const o of pairs.unstated(s)) if (o.first < (s.first as number) || (o.first === s.first && known.indexOf(s) > known.findIndex((k) => sameSource(k, o)))) add(s, o, null, held.some((h) => sameSource(h, o)));
    const mine = openNow(ctx, [s], pairs);
    const waits = waitingOf(new InvoiceQuestions(ctx, s.system, s.processor), pairs, mine);
    if (waits.length > 0) {
      const q = new InvoiceQuestions(ctx, s.system, s.processor);
      out.waiting.push({
        system: s.system,
        processor: s.processor,
        count: waits.length,
        list: waits.slice(0, LISTED).map(({ sale, route }) => ({ eventId: sale.eventId, kind: sale.kind, day: sale.day, amountMinor: sale.amountMinor, vatMinor: sale.vatMinor, number: [...q.numbersOf(sale.eventId)][0] ?? null, why: route.why, others: route.others })),
      });
    }
    out.toBook.push(...salesLinesOf(ctx, s, mine));
  }
  if (input['system'] !== undefined || input['processor'] !== undefined || input['other'] !== undefined) {
    const view = pairViewOf(ctx, pairs, input);
    if (isErr(view)) return view;
    out.pair = view;
  }
  return ok<SettlementPairQuestionsOk>(out);
}
