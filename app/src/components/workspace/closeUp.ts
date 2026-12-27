/**
 * D303, THE BOARD CLOSES UP (Insights, Umsatz, the boxes of the Übersicht): where each card stands on the grid, without a hole and without changing the order.
 *
 * The cards are set in lines like words in a paragraph: in their own order, each as wide as the person made it, and a
 * line that is not full is spread over the whole width. So what is seen, what is read aloud and where Tab goes next are
 * the same order (`grid-auto-flow: dense` closed holes by pulling a later card forward, and could leave some open).
 * The breaks are chosen for the whole board at once, so the spare room is shared out evenly and no line is left thin.
 *
 *  - A card is never narrower than the person set it; its stored size never changes here.
 *  - A card nobody sized (`loose`) makes room for the ones somebody did: beside one of those it goes down to its `min`, and
 *    it takes the spare room of the line, so a card pulled to three quarters is three quarters.
 *  - Low cards at the end of a line stand on top of each other beside a higher one (two key figures beside a chart).
 *  - A card that says it is `still` has nothing more to show in a taller line, so it is kept out of one where that can be:
 *    low cards with a still one among them may stand on top of each other at the start of a line too.
 *  - The last line may end early when it holds less than half: one small figure is not stretched over the page. Where some
 *    cards are loose and some are not, a last line of nothing but sized ones ends where they do: each is as wide as it was
 *    pulled.
 *
 * PURE: no DOM, so the shapes are tested as numbers.
 */

export interface Placed {
  /** Grid lines, from 1. */
  col: number;
  span: number;
  row: number;
  rows: number;
  /** The rows of room the card has: a low card alone beside a high one has the high one's. */
  room: number;
}

interface Card {
  id: string;
  w: number;
  h: number;
  /** It shows the same at any height. */
  still?: boolean;
  /** Nobody chose its width: beside a chosen one it gives and takes. False: somebody did, and it keeps it; absent: the board does not tell. */
  loose?: boolean;
  /** The least width a loose card can be read at; its own when absent. */
  min?: number;
}

interface Line {
  /** Each group is one card, or the low cards that stand on top of each other. */
  groups: Card[][];
  height: number;
  used: number;
  /** Its loose cards are narrower than they would be. */
  tight?: boolean;
}

const widest = (group: readonly Card[]): number => Math.max(...group.map((c) => c.w));
const isLoose = (group: readonly Card[]): boolean => group.every((c) => c.loose === true);
const leastOf = (group: readonly Card[]): number => (isLoose(group) ? Math.max(...group.map((c) => c.min ?? c.w)) : widest(group));
const sum = (of: readonly number[]): number => of.reduce((a, x) => a + x, 0);

/** The line these groups make, or null when they do not fit in it. */
function lineOf(groups: Card[][], height: number, columns: number): Line | null {
  const used = sum(groups.map(widest));
  if (used <= columns) return { groups, height, used };
  // Only beside a card somebody sized do the others go narrower.
  if (groups.every(isLoose) || sum(groups.map(leastOf)) > columns) return null;
  return { groups, height, used, tight: true };
}

/** The board's columns at a width: twelve on a page, two charts side by side beside the data, one on a phone. */
export function columnsFor(width: number): 12 | 2 | 1 {
  return width >= 880 ? 12 : width >= 560 ? 2 : 1;
}

/** A card's width in the columns there are: on two, up to a half is a half. */
function widthIn(w: number, columns: number): number {
  if (columns >= 12) return Math.min(12, Math.max(1, w));
  return columns === 1 ? 1 : w <= 6 ? 1 : 2;
}

/** No line holds more cards than this (twelve narrow ones, and the pile at its end). */
const LONGEST = 14;

/** Every line that may start with `cards[from]`: one more card each, and with the low ones at its end piled up. */
function linesFrom(cards: readonly Card[], from: number, columns: number): { next: number; line: Line }[] {
  const out: { next: number; line: Line }[] = [];
  for (let to = from; to < cards.length && to < from + LONGEST; to += 1) {
    const line = cards.slice(from, to + 1);
    const height = Math.max(...line.map((c) => c.h));
    const flat = lineOf(line.map((c) => [c]), height, columns);
    if (flat !== null) out.push({ next: to + 1, line: flat });
    for (const head of [0, 2, 3]) {
      const first = line.slice(0, head);
      if (head > 0 && !first.some((c) => c.still)) continue;
      for (const pile of [0, 2, 3]) {
        // Two piles in one line are equally many, so neither ends in a hole.
        if (head + pile === 0 || head + pile >= line.length || (head > 0 && pile > 0 && head !== pile)) continue;
        const low = line.slice(line.length - pile);
        const rest = line.slice(head, line.length - pile);
        const beside = Math.max(...rest.map((c) => c.h));
        if (Math.max(head, pile) > beside || [...first, ...low].some((c) => c.h > 1)) continue;
        const groups = [first, ...rest.map((c) => [c]), low].filter((g) => g.length > 0);
        const piled = lineOf(groups, beside, columns);
        if (piled !== null) out.push({ next: to + 1, line: piled });
      }
    }
  }
  return out;
}

/** Nothing but cards that somebody sized, on a board that tells: as the last line it ends where they do. */
const allSized = (line: Line): boolean => line.groups.every((g) => g.every((c) => c.loose === false));

/** A card somebody sized that would be made wider: only where nothing else closes the line up. */
const STRETCHED = 0.5;

/**
 * What a line costs: its spare room (or what its loose cards give up), squared, so two half-empty lines cost less than one
 * that is almost empty.
 */
function cost(line: Line, columns: number, tells: boolean, last: boolean): number {
  const spare = (columns - line.used) / columns;
  const uneven = line.groups.filter((g) => g.length === 1 && g[0]!.h < line.height);
  const stretched = tells && ((spare > 0 && !line.groups.some(isLoose) && !(last && allSized(line))) || line.groups.some((g) => g.some((c) => c.loose !== true && c.w < widest(g))));
  return spare * spare + sum(uneven.map(([c]) => (c!.still ? 0.3 : 0.02))) + (stretched ? STRETCHED : 0);
}

/** The widths of a line's groups when they share all the columns, in their own proportion. */
function spread(line: Line, columns: number, last: boolean): number[] {
  const own = line.groups.map(widest);
  if (line.used === columns || (line.tight !== true && last && (allSized(line) || line.used * 2 < columns))) return own;
  // The loose ones share what the others leave; with none, or nothing but them, all share the whole line.
  const giving = line.groups.map(isLoose);
  const all = !giving.includes(true);
  const share = (i: number): boolean => all || giving[i]!;
  const least = line.groups.map((g, i) => (line.tight === true && giving[i]! ? leastOf(g) : 0));
  const room = columns - sum(own.filter((_, i) => !share(i))) - sum(least);
  const parts = own.map((w, i) => (share(i) ? w - least[i]! : 0));
  const whole = sum(parts);
  const exact = own.map((w, i) => (share(i) ? least[i]! + (whole === 0 ? 0 : (parts[i]! * room) / whole) : w));
  const out = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).filter(({ i }) => share(i)).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (let k = 0, spare = columns - sum(out); spare > 0; k += 1, spare -= 1) out[order[k % order.length]!.i]! += 1;
  return out;
}

/** Where every card stands, by its id. */
export function layoutBoard(charts: readonly Card[], columns: number): Map<string, Placed> {
  const cards = charts.map((c) => ({
    id: c.id,
    w: widthIn(c.w, columns),
    h: Math.max(1, c.h),
    still: c.still === true,
    ...(c.loose === undefined ? {} : { loose: c.loose }),
    ...(c.min === undefined ? {} : { min: Math.min(widthIn(c.min, columns), widthIn(c.w, columns)) }),
  }));
  const tells = cards.some((c) => c.loose !== undefined);
  // The cheapest way to set the cards from each one to the end, from the back.
  const best: { cost: number; next: number; line: Line | null }[] = Array.from({ length: cards.length + 1 }, () => ({ cost: 0, next: cards.length, line: null }));
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    let least = Number.POSITIVE_INFINITY;
    for (const { next, line } of linesFrom(cards, i, columns)) {
      const total = cost(line, columns, tells, next >= cards.length) + best[next]!.cost;
      if (total < least - 1e-9) {
        least = total;
        best[i] = { cost: total, next, line };
      }
    }
  }
  const out = new Map<string, Placed>();
  let row = 1;
  for (let i = 0; i < cards.length; ) {
    const { next, line } = best[i]!;
    if (line === null) break;
    const pile = Math.max(...line.groups.map((g) => g.length));
    const widths = spread(line, columns, next >= cards.length);
    let col = 1;
    line.groups.forEach((group, g) => {
      const span = widths[g]!;
      group.forEach((c, k) => {
        const rows = group.length === 1 ? pile : 1;
        out.set(c.id, { col, span, row: row + k, rows, room: group.length === 1 ? line.height : 1 });
      });
      col += span;
    });
    row += pile;
    i = next;
  }
  return out;
}
