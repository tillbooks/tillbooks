/**
 * Every place a thing can go on a document, in the order a person sees (promises P22 to P26, P28): one list for the
 * mouse, the finger, the arrow keys and the phone's «Hierhin» buttons. Pure: no DOM, no engine call. A slot names the
 * row it lies below and the engine's own address (`after`, a line or a part id, or a place outside the table).
 */

export type RowKind = 'line' | 'group' | 'text' | 'subtotal' | 'page_break';

/** One row of the table in seen order, lines and parts alike. */
export interface PlaceRow {
  /** The id of the line or the part. */
  id: string;
  kind: RowKind;
  /** A group's or source head's name. */
  label?: string;
  /** The source this row came with: its head and its lines carry the same key. */
  sourceKey?: string | null;
  /** A text that belongs to a row and goes with it. */
  boundTo?: string | null;
  /** Folded away under its head: no place to aim at. */
  folded?: boolean;
}

/** The texts outside the table, in seen order. */
export interface PlaceModel {
  head: readonly { id: string }[];
  rows: readonly PlaceRow[];
  foot: readonly { id: string }[];
}

export type Place =
  /** Outside the table, as the `seq`-th text of that place. */
  | { place: 'head' | 'foot'; seq: number }
  /** Inside the table, directly below this row; null is the first place. */
  | { place: 'lines'; after: string | null; bound: boolean };

export type SlotWords =
  | { at: 'before_positions' }
  | { at: 'after_positions' }
  | { at: 'below_position'; n: number }
  | { at: 'below_group'; label: string }
  | { at: 'below_row' }
  | { at: 'top' }
  | { at: 'bottom' }
  | { at: 'after_position'; n: number }
  | { at: 'top_of_group'; label: string }
  | { at: 'after_row' };

export interface Slot {
  /** The row the marker is drawn below; `table_head` and `totals` are the two fixed ones. */
  below: string;
  words: SlotWords;
  to: Place;
  /** The thing already stands here. */
  self: boolean;
}

export type Dragged =
  /** A prepared text (no `id`) or a text of the document. */
  | { kind: 'text'; id?: string }
  /** A whole source that comes in. */
  | { kind: 'source'; sourceKey: string }
  /** One line of a source that comes in. */
  | { kind: 'source_line'; sourceKey: string }
  /** A source head with its lines. */
  | { kind: 'block'; id: string }
  /** A line or a loose part. */
  | { kind: 'row'; id: string };

/** The rows of a head's block: the head, then every row up to the next head or a row of another source. */
export function blockRange(rows: readonly PlaceRow[], headId: string): [number, number] {
  const start = rows.findIndex((r) => r.id === headId);
  if (start < 0) return [-1, -1];
  const head = rows[start] as PlaceRow;
  let end = start + 1;
  while (end < rows.length) {
    const r = rows[end] as PlaceRow;
    if (r.kind === 'group') break;
    if (head.sourceKey != null && r.boundTo == null && (r.sourceKey ?? null) !== head.sourceKey) break;
    end++;
  }
  return [start, end];
}

export function slotsFor(model: PlaceModel, dragged: Dragged): Slot[] {
  return dragged.kind === 'text' ? textSlots(model, dragged.id) : rowSlots(model, dragged);
}

/** A row and the bound texts below it move as one. */
function ownRange(rows: readonly PlaceRow[], id: string): [number, number] {
  const start = rows.findIndex((r) => r.id === id);
  if (start < 0) return [-1, -1];
  let end = start + 1;
  while (end < rows.length && rows[end]?.boundTo === id) end++;
  return [start, end];
}

function positionOf(rows: readonly PlaceRow[], id: string): number {
  let n = 0;
  for (const r of rows) {
    if (r.kind === 'line') n++;
    if (r.id === id) return n;
  }
  return n;
}

function textSlots(model: PlaceModel, self: string | undefined): Slot[] {
  const out: Slot[] = [];
  const outside = (place: 'head' | 'foot', texts: readonly { id: string }[], first: string, words: SlotWords) => {
    const at = self === undefined ? -1 : texts.findIndex((t) => t.id === self);
    for (let n = 0; n <= texts.length; n++) {
      out.push({
        below: n === 0 ? first : (texts[n - 1] as { id: string }).id,
        words,
        to: { place, seq: at >= 0 && n > at ? n - 1 : n },
        self: at >= 0 && (n === at || n === at + 1),
      });
    }
  };
  outside('head', model.head, 'table_head', { at: 'before_positions' });
  model.rows.forEach((row) => {
    if (row.folded === true || row.boundTo != null) return;
    const words: SlotWords =
      row.kind === 'line'
        ? { at: 'below_position', n: positionOf(model.rows, row.id) }
        : row.kind === 'group'
          ? { at: 'below_group', label: row.label ?? '' }
          : { at: 'below_row' };
    const below = [row, ...model.rows.filter((r) => r.boundTo === row.id && r.folded !== true)];
    const at = self === undefined ? -1 : below.findIndex((r) => r.id === self);
    below.forEach((r, n) => {
      out.push({ below: r.id, words, to: { place: 'lines', after: r.id, bound: true }, self: at > 0 && (n === at || n === at - 1) });
    });
  });
  outside('foot', model.foot, 'totals', { at: 'after_positions' });
  return out;
}

function rowSlots(model: PlaceModel, dragged: Exclude<Dragged, { kind: 'text' }>): Slot[] {
  const rows = model.rows;
  const whole = dragged.kind === 'source' || dragged.kind === 'block';
  const [from, to] = dragged.kind === 'block' ? blockRange(rows, dragged.id) : dragged.kind === 'row' ? ownRange(rows, dragged.id) : [-1, -1];
  /** Between two rows of one source: a whole source never lands there. */
  const inside = (index: number): boolean => {
    const prev = rows[index - 1];
    const next = rows[index];
    return prev !== undefined && next !== undefined && next.kind !== 'group' && next.sourceKey != null && prev.sourceKey === next.sourceKey;
  };
  const wordsAt = (index: number): SlotWords => {
    if (index <= 0) return { at: 'top' };
    if (index >= rows.length) return { at: 'bottom' };
    let prev = rows[index - 1] as PlaceRow;
    if (prev.boundTo != null) prev = rows.find((r) => r.id === prev.boundTo) ?? prev;
    if (prev.kind === 'line') return { at: 'after_position', n: positionOf(rows, prev.id) };
    if (prev.kind === 'group') return { at: 'top_of_group', label: prev.label ?? '' };
    return { at: 'after_row' };
  };
  const out: Slot[] = [];
  const lastHead = model.head[model.head.length - 1];
  const push = (below: string, index: number) => {
    if (from >= 0 && index > from && index < to) return;
    if (whole && inside(index)) return;
    const self = from >= 0 && (index === from || index === to);
    const after = index === 0 ? null : (rows[index - 1] as PlaceRow).id;
    out.push({ below, words: wordsAt(index), to: { place: 'lines', after, bound: false }, self });
  };
  push(lastHead?.id ?? 'table_head', 0);
  rows.forEach((row, i) => {
    if (row.folded === true) return;
    // Below a folded head the thing goes behind everything the head holds.
    let next = i + 1;
    while (next < rows.length && rows[next]?.folded === true) next++;
    // Never between a row and the texts that belong to it.
    if (rows[next]?.boundTo != null) return;
    push(row.id, next);
  });
  return out;
}

/** One step of the arrow keys from where the thing stands; null at the end («Weiter geht es nicht»). */
export function stepSlot(slots: readonly Slot[], direction: 'up' | 'down'): Slot | null {
  const own = slots.map((s, i) => (s.self ? i : -1)).filter((i) => i >= 0);
  if (own.length === 0) return null;
  const at = direction === 'up' ? (own[0] as number) - 1 : (own[own.length - 1] as number) + 1;
  return slots[at] ?? null;
}

/** The slot nearest to the pointer; `yOf` measures a slot's marker, null when it is not on screen. */
export function nearestSlot(slots: readonly Slot[], y: number, yOf: (slot: Slot) => number | null): Slot | null {
  let best: { slot: Slot; d: number } | null = null;
  for (const slot of slots) {
    const at = yOf(slot);
    if (at === null) continue;
    const d = Math.abs(at - y);
    if (best === null || d < best.d) best = { slot, d };
  }
  return best?.slot ?? null;
}
