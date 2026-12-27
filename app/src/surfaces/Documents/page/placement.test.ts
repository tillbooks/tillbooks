import { describe, expect, it } from 'vitest';

import { blockRange, nearestSlot, slotsFor, stepSlot, type PlaceModel, type PlaceRow, type Slot } from './placement';

const line = (id: string, sourceKey: string | null = null): PlaceRow => ({ id, kind: 'line', sourceKey });
const head = (id: string, sourceKey: string | null, label: string): PlaceRow => ({ id, kind: 'group', sourceKey, label });
const bound = (id: string, boundTo: string): PlaceRow => ({ id, kind: 'text', boundTo });

/** Two orders and a free line: A(1, 2 with a text), B(3), then 4. */
const rows: PlaceRow[] = [
  head('ga', 'A', 'Auftrag A-2026-0044'),
  line('l1', 'A'),
  line('l2', 'A'),
  bound('t2', 'l2'),
  head('gb', 'B', 'Auftrag A-2026-0047'),
  line('l3', 'B'),
  line('l4'),
];
const model: PlaceModel = { head: [{ id: 'h1' }], rows, foot: [{ id: 'f1' }] };
const afters = (slots: Slot[]) => slots.map((s) => (s.to.place === 'lines' ? s.to.after : `${s.to.place}:${s.to.seq}`));

describe('where a text can go', () => {
  it('names each place once, before, below every row, after', () => {
    const slots = slotsFor(model, { kind: 'text' });
    expect(slots.slice(0, 2).map((s) => s.words.at)).toEqual(['before_positions', 'before_positions']);
    expect(slots.find((s) => s.below === 'l2')?.words).toEqual({ at: 'below_position', n: 2 });
    expect(slots.find((s) => s.below === 'gb')?.words).toEqual({ at: 'below_group', label: 'Auftrag A-2026-0047' });
    expect(slots.at(-1)?.to).toEqual({ place: 'foot', seq: 1 });
  });

  it('marks both edges of where it stands, and an arrow key leaves them', () => {
    const slots = slotsFor(model, { kind: 'text', id: 't2' });
    expect(slots.filter((s) => s.self).map((s) => s.below)).toEqual(['l2', 't2']);
    expect(stepSlot(slots, 'up')?.below).toBe('l1');
    expect(stepSlot(slots, 'down')?.below).toBe('gb');
  });

  it('keeps the count right when it moves down inside its own place', () => {
    const two: PlaceModel = { head: [{ id: 'a' }, { id: 'b' }], rows: [], foot: [] };
    const slots = slotsFor(two, { kind: 'text', id: 'a' });
    expect(slots.filter((s) => s.to.place === 'head').map((s) => (s.to.place === 'head' ? s.to.seq : null))).toEqual([0, 0, 1]);
  });
});

describe('where a source can go', () => {
  it('never lands inside another source', () => {
    const slots = slotsFor(model, { kind: 'source', sourceKey: 'C' });
    expect(afters(slots)).toEqual([null, 't2', 'l3', 'l4']);
    expect(slots.map((s) => s.words.at)).toEqual(['top', 'after_position', 'after_position', 'bottom']);
  });

  it('a head moves with all its lines and never into itself', () => {
    expect(blockRange(rows, 'ga')).toEqual([0, 4]);
    expect(blockRange(rows, 'gb')).toEqual([4, 6]);
    const slots = slotsFor(model, { kind: 'block', id: 'ga' });
    expect(slots.filter((s) => s.self).map((s) => s.below)).toEqual(['h1', 't2']);
    expect(stepSlot(slots, 'down')?.below).toBe('l3');
    expect(stepSlot(slots, 'up')).toBeNull();
  });
});

describe('where a line can go', () => {
  it('anywhere between rows, never between a row and its own text', () => {
    const slots = slotsFor(model, { kind: 'row', id: 'l4' });
    expect(afters(slots)).toEqual([null, 'ga', 'l1', 't2', 'gb', 'l3', 'l4']);
    expect(slots.find((s) => s.below === 'gb')?.words).toEqual({ at: 'top_of_group', label: 'Auftrag A-2026-0047' });
  });

  it('takes its text along: its own range is one place', () => {
    const slots = slotsFor(model, { kind: 'row', id: 'l2' });
    expect(slots.filter((s) => s.self).map((s) => s.below)).toEqual(['l1', 't2']);
  });

  it('goes behind a folded head and all it holds', () => {
    const folded: PlaceModel = { head: [], rows: rows.map((r, i) => (i > 0 && i < 4 ? { ...r, folded: true } : r)), foot: [] };
    const slots = slotsFor(folded, { kind: 'row', id: 'l4' });
    expect(slots.find((s) => s.below === 'ga')?.to).toEqual({ place: 'lines', after: 't2', bound: false });
  });
});

it('the pointer takes the nearest place that is on screen', () => {
  const slots = slotsFor(model, { kind: 'source', sourceKey: 'C' });
  const y: Record<string, number> = { h1: 10, t2: 100, l4: 220 };
  expect(nearestSlot(slots, 150, (s) => y[s.below] ?? null)?.below).toBe('t2');
  expect(nearestSlot(slots, 170, (s) => y[s.below] ?? null)?.below).toBe('l4');
});
