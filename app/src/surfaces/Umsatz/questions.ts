/**
 * A43 §2a to §2d, what a source of turnover leaves to a person: which days a second reading counts for, what two sources
 * are to each other, and whether a sale pays an invoice. The engine asks (`settlement_readings`,
 * `settlement_pair_questions`, `settlement_sale_questions`); this file turns its answers into the rows of the page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';

export interface SourceName {
  system: string;
  processor: string;
}
export interface Events {
  events: number;
  amountMinor: number;
}
export interface Side extends Events {
  from: string | null;
  to: string | null;
}
export interface Stated {
  answer: string;
  from: string | null;
  to?: string | null;
  actor: string;
  at: string;
}
export interface Reading {
  reading: string;
  door: 'producer' | 'table';
  idColumns: string[] | null;
  onBooks: Side;
  waiting: Side;
  outside: Events & { months: (Events & { month: string })[] };
  counted: (Events & { month: string; toBook: Events })[];
  statement: Stated | null;
}
export interface SourceReadings extends SourceName {
  readings: Reading[];
  asks: string[];
  toBook: Events;
  sharedDays: { day: string; sides: (Events & { reading: string })[] }[];
}
export interface Pair {
  source: SourceName;
  other: SourceName;
  statement: Stated | null;
  held: boolean;
}
export interface WaitingSale {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  /** The number it carries, as it is compared. */
  number?: string | null;
  why: string;
  others: SourceName[];
}
/** Answered and not booked, per source: its sales, and apart the sales that pay an invoice. */
export type ToBookOf = SourceName & Events & { what: 'sales' | 'invoices' | 'fees' };
export interface PairQuestions {
  pairs: Pair[];
  waiting: (SourceName & { count: number; list: WaitingSale[] })[];
  toBook: ToBookOf[];
}
export interface InvoiceDocument {
  documentId: string;
  type: string;
  number: string;
  issueDate: string | null;
  currency: string;
  totalMinor: number;
  openMinor: number;
}
export interface SaleQuestion {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  vatMinor: number | null;
  documents: InvoiceDocument[];
  paysMinor: number | null;
  restMinor: number | null;
  /** The clearing account on the day of the sale. */
  clearing?: string | null;
  clearingName?: string | null;
}
export interface SaleSource extends SourceName {
  numbers: 'own_numbers' | 'till_invoices' | null;
  clearing?: string | null;
  clearingName?: string | null;
  waiting: number;
  list: SaleQuestion[];
  /** Said to pay an invoice and not booked yet. */
  answered: (SaleQuestion & { said?: { actor: string; at: string } })[];
}
export interface Proposal {
  actionId: string;
  actionTool: string;
  payload: Record<string, unknown>;
}
export interface Questions {
  readings: SourceReadings[];
  pairs: PairQuestions;
  sales: SaleSource[];
  proposals: Proposal[];
  /** Sales are booked with their payout, not by an answer. */
  withPayout: boolean;
}

export const sameSource = (a: SourceName, b: SourceName): boolean => a.system.toLowerCase() === b.system.toLowerCase() && a.processor.toLowerCase() === b.processor.toLowerCase();
export const sourceKey = (s: SourceName): string => `${s.system}|${s.processor}`.toLowerCase();
export const NONE: Events = { events: 0, amountMinor: 0 };
export const plus = (a: Events, b: Events): Events => ({ events: a.events + b.events, amountMinor: a.amountMinor + b.amountMinor });

/** One row of the card. `answered`: said, and something of it is still to be booked, or it was said on this visit. */
export type Question =
  | { kind: 'days'; key: string; source: SourceName; view: SourceReadings; reading: Reading; answered: boolean }
  | { kind: 'pair'; key: string; source: SourceName; other: SourceName; statement: Stated | null; statedOn: SourceName | null; waiting: number; toBook: ToBookOf[]; answered: boolean }
  | { kind: 'sale'; key: string; source: SourceName; sale: SaleQuestion; said: string | null; saidBy?: SaidSale['by']; toBook: Events; answered: boolean }
  | { kind: 'left'; key: string; source: SourceName; toBook: ToBookOf; answered: true };

export const daysKey = (s: SourceName, reading: string): string => `days:${sourceKey(s)}:${reading}`;
export const pairKey = (a: SourceName, b: SourceName): string => `pair:${[sourceKey(a), sourceKey(b)].sort().join(':')}`;
export const saleKey = (s: SourceName, eventId: string): string => `sale:${sourceKey(s)}:${eventId}`;

/** What a sale was answered on this visit: the engine asks about it no more, so the page keeps it until it is booked. */
export interface SaidSale {
  source: SourceName;
  sale: SaleQuestion;
  answer: string;
  booked: boolean;
  by?: { actor: string; at: string } | null;
}

const ANSWERED_SINGLY = 5;

export function questionsOf(q: Questions, said: ReadonlySet<string>, saidSales: ReadonlyMap<string, SaidSale>): Question[] {
  const out: Question[] = [];
  for (const view of q.readings) {
    for (const reading of view.readings) {
      const key = daysKey(view, reading.reading);
      const asks = view.asks.includes(reading.reading);
      const answered = !asks && reading.statement !== null;
      if (asks || said.has(key) || (answered && reading.counted.some((m) => m.toBook.events > 0))) out.push({ kind: 'days', key, source: { system: view.system, processor: view.processor }, view, reading, answered });
    }
  }
  // A sale answered on this visit has a row of its own, and so have a few answered before and not booked: many stand in one row.
  const sales = new Map(saidSales);
  for (const s of q.sales)
    if (s.answered.length <= ANSWERED_SINGLY)
      for (const sale of s.answered) {
        const key = saleKey(s, sale.eventId);
        if (!sales.has(key)) sales.set(key, { source: { system: s.system, processor: s.processor }, sale, answer: `pays:${sale.documents[0]?.documentId ?? ''}`, booked: false, by: sale.said ?? null });
      }
  // It is booked when nothing of its kind is left to book.
  const whatOf = (k: SaidSale): ToBookOf['what'] => (k.answer.startsWith('pays') ? 'invoices' : 'sales');
  const kept = [...sales.values()].filter((k) => k.answer !== 'left_out' && !k.booked);
  const singles = (s: ToBookOf): number => kept.filter((k) => sameSource(k.source, s) && whatOf(k) === s.what).length;
  const isOpen = (k: SaidSale): boolean => kept.includes(k) && q.pairs.toBook.some((s) => sameSource(k.source, s) && whatOf(k) === s.what);
  const toBook = q.pairs.toBook.filter((s) => s.events > singles(s));
  const placed = new Set<string>();
  for (const p of q.pairs.pairs) {
    const key = pairKey(p.source, p.other);
    const mine = toBook.filter((s) => s.what === 'sales' && (sameSource(s, p.source) || sameSource(s, p.other)) && !placed.has(sourceKey(s)));
    const waits = q.pairs.waiting.filter((w) => sameSource(w, p.source) || sameSource(w, p.other));
    const waiting = waits.reduce((n, w) => n + (p.statement === null ? w.count : w.list.filter((e) => e.why !== 'not_stated' && e.others.some((o) => sameSource(o, p.source) || sameSource(o, p.other))).length), 0);
    if (p.statement === null ? !p.held : !said.has(key) && mine.length === 0 && waiting === 0) continue;
    // The question is about the source that waits, whichever way round it was answered.
    const asked = p.statement === null ? p.source : (mine[0] ?? waits[0] ?? p.source);
    const source = sameSource(asked, p.other) ? p.other : p.source;
    if (p.statement !== null) for (const s of mine) placed.add(sourceKey(s));
    out.push({ kind: 'pair', key, source, other: source === p.other ? p.source : p.other, statement: p.statement, statedOn: p.statement === null ? null : p.source, waiting, toBook: p.statement === null ? [] : mine, answered: p.statement !== null });
  }
  for (const s of q.sales) for (const sale of s.list) if (!saidSales.has(saleKey(s, sale.eventId))) out.push({ kind: 'sale', key: saleKey(s, sale.eventId), source: { system: s.system, processor: s.processor }, sale, said: null, toBook: NONE, answered: false });
  for (const [key, k] of sales) out.push({ kind: 'sale', key, source: k.source, sale: k.sale, said: k.answer, saidBy: k.by ?? null, toBook: isOpen(k) ? { events: 1, amountMinor: k.sale.amountMinor } : NONE, answered: true });
  for (const s of toBook) if (s.what !== 'sales' || !placed.has(sourceKey(s))) out.push({ kind: 'left', key: `left:${s.what}:${sourceKey(s)}`, source: s, toBook: s, answered: true });
  return out;
}

/** What was answered and waits for «Buchen», one entry per question of a source; without the source a review shows already. */
export function answeredToBook(q: Questions | null, shown: SourceName | null): { key: string; source: SourceName; n: Events }[] {
  if (q === null) return [];
  return questionsOf(q, new Set(), new Map()).flatMap((x) => {
    // Fees a locked month refused were never a question; their row on top of the page books them.
    if (!x.answered || (x.kind === 'left' && x.toBook.what === 'fees')) return [];
    const list = x.kind === 'days' ? [{ ...x.source, ...x.view.toBook }] : x.kind === 'pair' ? x.toBook : [{ ...x.source, ...x.toBook }];
    return list.filter((s) => s.events > 0 && (shown === null || !sameSource(s, shown))).map((s) => ({ key: x.key, source: { system: s.system, processor: s.processor }, n: { events: s.events, amountMinor: s.amountMinor } }));
  });
}

/** The agent's proposal for a question, or null. */
export function proposalOf(q: Question, list: readonly Proposal[]): Proposal | null {
  const of = (p: Proposal): SourceName => ({ system: String(p.payload.system ?? ''), processor: String(p.payload.processor ?? '') });
  return (
    list.find((p) => {
      if (q.kind === 'days') return p.actionTool === 'state_settlement_reading' && sameSource(of(p), q.source) && p.payload.reading === q.reading.reading;
      if (q.kind === 'pair') {
        const others = Array.isArray(p.payload.others) ? (p.payload.others as SourceName[]) : [];
        return p.actionTool === 'state_settlement_pair' && others.length === 1 && pairKey(of(p), others[0] as SourceName) === q.key;
      }
      return q.kind === 'sale' && p.actionTool === 'answer_settlement_sale' && sameSource(of(p), q.source) && Array.isArray(p.payload.eventIds) && p.payload.eventIds.length === 1 && p.payload.eventIds[0] === q.sale.eventId;
    }) ?? null
  );
}

const TOOLS = new Set(['state_settlement_reading', 'state_settlement_pair', 'answer_settlement_sale']);

export interface QuestionsRead {
  data: Questions | null;
  error: Err | null;
  reload: () => Promise<void>;
}

export function useQuestions(workspaceId: string, on: boolean, tick: number): QuestionsRead {
  const client = useClient();
  const [data, setData] = useState<Questions | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = (seq.current += 1);
    const [readings, pairs, sales, drafts] = await Promise.all([
      client.call('settlement_readings', { workspaceId }),
      client.call('settlement_pair_questions', { workspaceId }),
      client.call('settlement_sale_questions', { workspaceId }),
      client.call('list_drafted_actions', { workspaceId, status: 'pending' }),
    ]);
    if (mine !== seq.current) return;
    const bad = [readings.body, pairs.body, sales.body].find((b) => isErr(b)) as Err | undefined;
    if (bad !== undefined) {
      // Who may not read the books has no such questions.
      setError(bad.error === 'permission_denied' ? null : bad);
      setData(null);
      return;
    }
    // Without the right to see proposals the questions stand alone.
    const items = isErr(drafts.body) ? [] : ((drafts.body as unknown as { actions?: Proposal[] }).actions ?? []);
    setError(null);
    setData({
      readings: (readings.body as unknown as { sources?: SourceReadings[] }).sources ?? [],
      pairs: pairs.body as unknown as PairQuestions,
      sales: (sales.body as unknown as { sources?: SaleSource[] }).sources ?? [],
      proposals: items.filter((p) => TOOLS.has(p.actionTool)),
      withPayout: (readings.body as unknown as { withPayout?: boolean }).withPayout === true,
    });
  }, [client, workspaceId]);
  useEffect(() => {
    setData(null);
    setError(null);
  }, [workspaceId]);
  useEffect(() => {
    if (on) void reload();
    return () => {
      seq.current += 1;
    };
  }, [reload, on, tick]);
  return { data, error, reload };
}
