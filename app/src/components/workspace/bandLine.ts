/**
 * WHERE THE BAND STANDS (`insights.data_open = band`, `overview.figure_open = band`): on a line of its own right under the line of the opened box, over
 * the full width. What stood below moves down by that one line; nothing changes its place sideways or its order.
 *
 * PURE: grid lines in, grid lines out.
 */
import type { Placed } from './closeUp';

/** Where a band meets its box: at a top corner (that one is square), in the `middle`, or `none` when the two do not touch. */
export type BandJoin = 'start' | 'end' | 'both' | 'middle' | 'none';

export interface BandLine {
  /** Every card's place with the band's line taken out for it. */
  places: Map<string, Placed>;
  /** The grid line the band stands on. */
  row: number;
  /** The card the band follows in the reading order: the last one above it. */
  after: string;
  /** Where the band meets its box: at a top corner (that one is square), in the `middle`, or `none` when a higher neighbour keeps the two apart. */
  joined: BandJoin;
}

export function bandLine(places: ReadonlyMap<string, Placed>, openId: string, columns: number): BandLine | null {
  const open = places.get(openId);
  if (open === undefined) return null;
  const end = (p: Placed): number => p.row + p.rows;
  // A box beside the opened one that reaches further down is not cut in two: the band stands under it too.
  let row = end(open);
  for (let moved = true; moved; ) {
    moved = false;
    for (const p of places.values()) {
      if (p.row < row && end(p) > row) {
        row = end(p);
        moved = true;
      }
    }
  }
  const out = new Map<string, Placed>();
  let after = openId;
  for (const [id, p] of places) {
    if (p.row >= row) out.set(id, { ...p, row: p.row + 1 });
    else {
      out.set(id, p);
      after = id;
    }
  }
  const touches = end(open) === row;
  const atStart = open.col === 1;
  const atEnd = open.col + open.span - 1 >= columns;
  return { places: out, row, after, joined: !touches ? 'none' : atStart && atEnd ? 'both' : atStart ? 'start' : atEnd ? 'end' : 'middle' };
}
