/**
 * A42 section 19, the chooser of payouts on a bank line: what `settlement_payout_for_bank_line` answers for a line the
 * book could not place, as the rows a person picks from. Pure: no React, no catalogue.
 *
 * Every figure is the feed's: the count of sales, the sum of the fees and of the refunds come from the payout's own
 * composition, nothing is made up here.
 */

/** One payout a line can be. */
export interface PayoutCandidate {
  system: string;
  processor: string;
  payoutEventId: string;
  /** The provider's number of the payout, else the feed's id of its event. */
  number: string;
  day: string;
  amountMinor: number;
  /** Days from the payout to the bank line: above 0 the payout came before the line. */
  apartDays: number;
  sales: number;
  feesMinor: number;
  refundsMinor: number;
}

export type ChooserSortKey = 'day' | 'number' | 'sales' | 'fees' | 'refunds' | 'apart';
export interface ChooserSort {
  key: ChooserSortKey;
  dir: 1 | -1;
}

export type ChooserLayout = 'rows' | 'field' | 'pairs';
export const chooserLayoutOf = (pref: string | undefined): ChooserLayout => (pref === 'field' || pref === 'pairs' ? pref : 'rows');

const rec = (x: unknown): Record<string, unknown> => (x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
const str = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null);
const int = (x: unknown): number => (typeof x === 'number' && Number.isSafeInteger(x) ? x : 0);
const dayNo = (iso: string): number => Math.round(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000);

/** What the read answers for the line: the payouts it is offered, and whether a person called it no payout. */
export function payoutCandidatesOf(body: unknown): { answer: string; candidates: PayoutCandidate[] } {
  const b = rec(body);
  const answer = str(b.answer) ?? 'none';
  const lineDay = str(b.day) ?? '';
  const raw = answer === 'no_payout' ? b.offered : b.matches;
  const candidates: PayoutCandidate[] = [];
  for (const one of Array.isArray(raw) ? raw : []) {
    const m = rec(one);
    const system = str(m.system);
    const processor = str(m.processor);
    const payoutEventId = str(m.payoutEventId);
    const day = str(m.day);
    if (system === null || processor === null || payoutEventId === null || day === null) continue;
    let sales = 0;
    let feesMinor = 0;
    let refundsMinor = 0;
    const events = rec(m.composition).events;
    for (const e of Array.isArray(events) ? events : []) {
      const kind = str(rec(e).kind) ?? '';
      const amount = Math.abs(int(rec(e).amountMinor));
      if (kind === 'sale') sales += 1;
      else if (kind.includes('fee')) feesMinor += amount;
      else if (kind.includes('refund')) refundsMinor += amount;
    }
    candidates.push({
      system,
      processor,
      payoutEventId,
      number: str(m.payoutId) ?? payoutEventId,
      day,
      amountMinor: Math.abs(int(m.amountMinor)),
      apartDays: lineDay === '' ? 0 : dayNo(lineDay) - dayNo(day),
      sales,
      feesMinor,
      refundsMinor,
    });
  }
  return { answer, candidates };
}

/** The rows in the order a person asked for; equal rows keep the engine's order (nearest first). */
export function sortCandidates(rows: readonly PayoutCandidate[], sort: ChooserSort | null): PayoutCandidate[] {
  if (sort === null) return [...rows];
  const of: Record<ChooserSortKey, (c: PayoutCandidate) => number | string> = {
    day: (c) => c.day,
    number: (c) => c.number,
    sales: (c) => c.sales,
    fees: (c) => c.feesMinor,
    refunds: (c) => c.refundsMinor,
    apart: (c) => c.apartDays,
  };
  const value = of[sort.key];
  return rows
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const x = value(a.c);
      const y = value(b.c);
      // Equal rows stand by their day, oldest first (the picked page), then as given.
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir || (a.c.day < b.c.day ? -1 : a.c.day > b.c.day ? 1 : 0) || a.i - b.i;
    })
    .map((x) => x.c);
}

/** Clicking a head: up first, then it turns on every click (the picked page: a head always carries its mark). */
export function nextSort(now: ChooserSort | null, key: ChooserSortKey): ChooserSort {
  if (now === null || now.key !== key) return { key, dir: 1 };
  return { key, dir: now.dir === 1 ? -1 : 1 };
}

/**
 * «Alle Paare»: TILL's order for several equal lines. Lines by day; each takes the latest free payout that is not
 * after it. A line that finds none stays without a payout. A proposal for a person to check, never booked unseen.
 */
export function pairInOrder(lines: readonly { id: string; day: string }[], payouts: readonly PayoutCandidate[]): Record<string, string | null> {
  const left = [...payouts].sort((a, b) => dayNo(a.day) - dayNo(b.day));
  const out: Record<string, string | null> = {};
  for (const l of [...lines].sort((a, b) => dayNo(a.day) - dayNo(b.day))) {
    const fit = left.filter((p) => dayNo(l.day) - dayNo(p.day) >= 0).pop();
    out[l.id] = fit === undefined ? null : fit.payoutEventId;
    if (fit !== undefined) left.splice(left.indexOf(fit), 1);
  }
  return out;
}
