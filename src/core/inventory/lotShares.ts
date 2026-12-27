/**
 * J01 US-J01.19: who gets which lot. ONE pure function over plain values, so that the record of a lot, the promise, the
 * delivery and the picking list can never disagree: no reader works out a share of its own. It imports no reader.
 *
 * Why the sums hold: every unit given is taken off both what the line needs and what the lot has. So the shares of a line
 * never exceed its need, and the shares on a lot never exceed its goods.
 */

/** `off`: no lot is reserved. `named`: only what a person named. `first_expired`: the rest is planned. */
export type LotReservationMode = 'off' | 'named' | 'first_expired';

/** An open order line, given in the order in which lines are served. */
export interface ShareLine {
  soLineId: string;
  /** What the line may take from lots, in main units: a whole number of `step`. */
  takable: number;
  /** The smallest number of main units that is a whole number of the line's own unit (a box of 12: 12). */
  step: number;
  /** A planned lot must be good until this day at least, days the customer needs included. */
  lastsUntil: string;
}
/** A lot and what of it may be reserved at all (nothing of a held or expired one), first to expire first (`byExpiry`). */
export interface ShareLot {
  lotId: string;
  goods: number;
  expiry: string | null;
}
/** What a line still asks of a lot, short or not. */
export interface LotAsk {
  soLineId: string;
  lotId: string;
  ask: number;
}
export interface LotShare {
  soLineId: string;
  lotId: string;
  named: number;
  planned: number;
}

/** What expires first on top; a lot without a last day lasts longest. */
export const byExpiry = (a: { expiry: string | null; lotId: string }, b: { expiry: string | null; lotId: string }): number =>
  (a.expiry ?? '9999-12-31').localeCompare(b.expiry ?? '9999-12-31') || a.lotId.localeCompare(b.lotId);

/** The most whole steps in `qty`. */
export const wholeSteps = (qty: number, step: number): number => Math.max(0, Math.floor(qty / step) * step);

export function shareLots(lines: readonly ShareLine[], lots: readonly ShareLot[], asks: readonly LotAsk[], mode: LotReservationMode): LotShare[] {
  if (mode === 'off') return [];
  const left = new Map(lots.map((l) => [l.lotId, Math.max(0, l.goods)]));
  const needs = new Map(lines.map((l) => [l.soLineId, wholeSteps(l.takable, l.step)]));
  const asked = new Map(asks.map((a) => [JSON.stringify([a.soLineId, a.lotId]), a.ask]));
  const shares = new Map<string, LotShare>();
  const give = (line: ShareLine, lotId: string, wanted: number, kind: 'named' | 'planned'): void => {
    const need = needs.get(line.soLineId) as number;
    const units = wholeSteps(Math.min(wanted, need, left.get(lotId) as number), line.step);
    if (units <= 0) return;
    needs.set(line.soLineId, need - units);
    left.set(lotId, (left.get(lotId) as number) - units);
    const key = JSON.stringify([line.soLineId, lotId]);
    const share = shares.get(key) ?? { soLineId: line.soLineId, lotId, named: 0, planned: 0 };
    share[kind] += units;
    shares.set(key, share);
  };
  const inTurn = [...lots].sort(byExpiry);
  // Named goods come first for every line, before anything is planned for any.
  for (const line of lines) {
    for (const lot of inTurn) give(line, lot.lotId, asked.get(JSON.stringify([line.soLineId, lot.lotId])) ?? 0, 'named');
  }
  if (mode === 'first_expired') {
    for (const line of lines) {
      for (const lot of inTurn) if (lot.expiry === null || lot.expiry >= line.lastsUntil) give(line, lot.lotId, Number.MAX_SAFE_INTEGER, 'planned');
    }
  }
  return [...shares.values()];
}
