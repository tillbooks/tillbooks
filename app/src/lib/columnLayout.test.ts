/** D311, which columns a list shows and in which order (`tables.columns`): the pure parts. */
import { describe, expect, it } from 'vitest';

import { layoutEntries, layoutOf, movedTo, resetLayout, storedLayout, toggled, withLayout, withPin, withPins, withUnknown, type LayoutColumn } from './columnLayout';

const COLUMNS: LayoutColumn[] = [
  { key: 'nr', label: 'Nummer', fixed: true },
  { key: 'date', label: 'Datum' },
  { key: 'note', label: 'Notiz', hidden: true },
  { key: 'amount', label: 'Betrag' },
];
const keys = (entries: readonly { key: string; on: boolean }[]) => entries.map((e) => `${e.on ? '' : '-'}${e.key}`).join(' ');

describe('layoutEntries', () => {
  it('is the declared order without a choice, hidden columns off', () => {
    expect(keys(layoutEntries(COLUMNS, null))).toBe('nr date -note amount');
  });
  it('keeps the stored order, and a column added since stands where the list declares it', () => {
    expect(keys(layoutEntries(COLUMNS, { on: ['amount', 'nr'], off: ['note'] }))).toBe('amount nr date -note');
  });
  it('ignores stored columns that are gone and always shows the one that names the row', () => {
    expect(keys(layoutEntries(COLUMNS, { on: ['gone', 'amount'], off: ['nr', 'date', 'note'] }))).toMatch(/(^| )nr/);
  });
});

describe('a change', () => {
  it('never hides the naming column nor the last one', () => {
    const all = layoutEntries(COLUMNS, null);
    expect(keys(toggled(all, 'nr'))).toBe(keys(all));
    const one = layoutEntries([{ key: 'a', label: 'A' }, { key: 'b', label: 'B', hidden: true }], null);
    expect(keys(toggled(one, 'a'))).toBe('a -b');
  });
  it('moves a column to the place of another and stores both halves', () => {
    const moved = movedTo(layoutEntries(COLUMNS, null), 'amount', 'date');
    expect(keys(moved)).toBe('nr amount date -note');
    expect(layoutOf(moved)).toEqual({ on: ['nr', 'amount', 'date'], off: ['note'] });
  });
});

describe('the stored map', () => {
  it('reads only what has the right shape', () => {
    expect(storedLayout({ a: 'x' }, 'a')).toBeNull();
    expect(storedLayout({ a: { on: ['x', 'x', 3], off: ['x', 'y'] } }, 'a')).toEqual({ on: ['x'], off: ['y'] });
  });
  it('drops the lists written longest ago when it is full, never the one just written', () => {
    let map: Record<string, unknown> = {};
    for (let i = 0; i < 30; i += 1) map = withLayout(map, `list-${i}`, { on: ['a', 'b'], off: ['c'] }, 400);
    expect(new TextEncoder().encode(JSON.stringify(map)).length).toBeLessThanOrEqual(400);
    expect(Object.keys(map).at(-1)).toBe('list-29');
    expect(map['list-0']).toBeUndefined();
  });
});

describe('one person, two companies', () => {
  const here = [{ key: 'nr' }, { key: 'date' }, { key: 'amount' }];
  it('a change keeps the columns only the other company has, where they stood', () => {
    const stored = { on: ['nr', 'field.region', 'date', 'amount'], off: ['note', 'field.old'] };
    expect(withUnknown({ on: ['nr', 'amount'], off: ['date'] }, stored, [...here, { key: 'note' }])).toEqual({ on: ['nr', 'field.region', 'amount'], off: ['date', 'field.old'] });
    expect(withUnknown({ on: ['amount'], off: ['nr', 'date'] }, stored, here)?.on).toEqual(['field.region', 'amount']);
  });
  it('a reset puts the shared columns back and leaves the other company’s where it stood among them', () => {
    const stored = { on: ['amount', 'nr', 'field.region', 'date'], off: [] };
    expect(resetLayout(stored, here as LayoutColumn[])).toEqual({ on: ['nr', 'field.region', 'date', 'amount'], off: [] });
    expect(resetLayout({ on: ['amount', 'nr'], off: ['date'] }, here as LayoutColumn[])).toBeNull();
  });
  it('a reset keeps them too, and leaves nothing when there are none', () => {
    expect(withUnknown(null, { on: ['nr', 'field.region'], off: ['date'] }, here)).toEqual({ on: ['field.region'], off: [] });
    expect(withUnknown(null, { on: ['nr'], off: ['date'] }, here)).toBeNull();
  });
});

describe('pins', () => {
  const columns: LayoutColumn[] = [
    { key: 'nr', label: 'Nummer', fixed: true, pin: 'locked' },
    { key: 'date', label: 'Datum', pin: 'pinned' },
    { key: 'unit', label: 'Einheit', pin: 'free' },
  ];
  const pinned = (stored: unknown) => withPins(layoutEntries(columns, null), columns, storedLayout({ a: stored }, 'a')).filter((e) => e.pinned).map((e) => e.key);

  it('only what differs from the default is stored, and taking it back leaves nothing', () => {
    const one = withPin(null, 'unit', 'free', true);
    expect(one).toEqual({ on: [], off: [], pinned: ['unit'] });
    expect(withPin(one, 'unit', 'free', false)).toBeNull();
    expect(withPin(one, 'date', 'pinned', false)).toEqual({ on: [], off: [], pinned: ['unit'], unpinned: ['date'] });
    expect(pinned(undefined)).toEqual(['nr', 'date']);
    expect(pinned(one)).toEqual(['nr', 'date', 'unit']);
    expect(pinned({ unpinned: ['nr', 'date'] })).toEqual(['nr']);
  });
  it('a list that lets nothing leave has none', () => {
    expect(withPins(layoutEntries(COLUMNS, null), COLUMNS, { on: [], off: [], pinned: ['date'] }).some((e) => e.pinned !== undefined)).toBe(false);
  });
  it('writing another list, or this list’s own columns, keeps them', () => {
    const map = withLayout({ a: { on: [], off: [], pinned: ['unit'] } }, 'b', { on: ['x'], off: [] });
    expect(storedLayout(map, 'a')).toEqual({ on: [], off: [], pinned: ['unit'] });
    expect(withUnknown({ on: ['nr', 'unit'], off: ['date'] }, storedLayout(map, 'a'), columns)).toEqual({ on: ['nr', 'unit'], off: ['date'], pinned: ['unit'] });
  });
  it('a reset puts them back and leaves the other company’s', () => {
    expect(resetLayout({ on: [], off: [], pinned: ['unit'], unpinned: ['date'] }, columns)).toBeNull();
    expect(resetLayout({ on: [], off: [], pinned: ['unit', 'field.region'] }, columns)).toEqual({ on: [], off: [], pinned: ['field.region'] });
  });
});
