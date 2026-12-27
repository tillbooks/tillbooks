// @ts-nocheck
/** Which stored draft line each sent line is, never guessed (`draftLineMatch.ts`). Synthetic data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { succeedDraftLines } from '../../dist/core/sales/draftLineMatch.js';

const base = { itemId: null, taxCode: 'UST81', supplyDate: null, supplyPeriodEnd: null };
/** Stored: [id, words, quantity, price, more]. Sent: the same with an id, null (new) or undefined (not said). The place in the list is the position. */
const stored = (list) => list.map(([id, description, quantityMilli, unitPriceMinor, more], i) => ({ ...base, id, bills: ['hours'], soLineIds: [], position: i + 1, description, quantityMilli, unitPriceMinor, ...more }));
const sent = (list) => list.map(([sentId, description, quantityMilli, unitPriceMinor, more], i) => ({ ...base, sentId, position: i + 1, description, quantityMilli, unitPriceMinor, ...more }));
const run = (a, b) => {
  const r = succeedDraftLines(stored(a), sent(b));
  return r.unclear === undefined ? r.ids : { lines: r.unclear.lines, stored: r.unclear.stored.map((o) => o.id) };
};
const NO = { bills: [] };

test('an id is that line whatever it says; null is a new line; a copy of an id is a new line', () => {
  const s = [['a', 'Arbeit', 1000, 100], ['b', 'Arbeit', 2000, 100]];
  assert.deepEqual(run(s, [['b', 'Arbeit', 1000, 100]]), ['b']);
  assert.deepEqual(run(s, [['b', 'neu', 1, 1], [null, 'Arbeit', 1000, 100]]), ['b', undefined], 'null takes nothing, not even its twin');
  assert.deepEqual(run(s, [['a', 'Arbeit', 1000, 100], ['b', 'x', 1, 1], ['b', 'Arbeit', 2000, 100]]), ['a', 'b', undefined]);
});

test('without an id only the very same content is the line, wherever it stands', () => {
  const s = [['a', 'A', 1000, 100], ['b', 'B', 2000, 100], ['c', 'C', 3000, 100]];
  assert.deepEqual(run(s, [[undefined, 'C', 3000, 100], [undefined, 'A', 1000, 100], [undefined, 'B', 2000, 100]]), ['c', 'a', 'b']);
  assert.deepEqual(run(s, [[undefined, 'B', 2000, 100]]), ['b'], 'the others were taken out: nothing else is unclear');
  assert.deepEqual(run(s, [['fremd', 'B', 2000, 100]]), ['b'], 'an unknown id says nothing');
});

test('every single difference beside a line that bills something is the caller\'s to explain', () => {
  const s = [['a', 'A', 1000, 100, { itemId: 'x', supplyDate: '2026-06-10' }]];
  const same = { itemId: 'x', supplyDate: '2026-06-10' };
  assert.deepEqual(run(s, [[undefined, 'A', 1000, 100, same]]), ['a']);
  for (const line of [
    [undefined, 'B', 1000, 100, same],
    [undefined, 'A', 1500, 100, same],
    [undefined, 'A', 1000, 90, same],
    [undefined, 'A', 1000, 100, { ...same, itemId: 'y' }],
    [undefined, 'A', 1000, 100, { ...same, taxCode: 'UST26' }],
    [undefined, 'A', 1000, 100, { ...same, supplyDate: '2026-06-11' }],
    [undefined, 'A', 1000, 100, { ...same, supplyPeriodEnd: '2026-06-11' }],
  ]) {
    assert.deepEqual(run(s, [line]), { lines: [0], stored: ['a'] });
    assert.deepEqual(run(s.map((l) => [...l.slice(0, 4), { ...l[4], ...NO }]), [line]), [undefined], 'nothing billed on it: a new line');
    assert.deepEqual(run(s, [['a', ...line.slice(1)]]), ['a']);
    assert.deepEqual(run(s, [[null, ...line.slice(1)]]), [undefined]);
  }
});

test('a new line beside a removed one is unclear too, unless it says it is new', () => {
  const s = [['a', 'A', 1000, 100], ['b', 'B', 2000, 100]];
  assert.deepEqual(run(s, [['b', 'B', 2000, 100], [undefined, 'Pauschale', 7000, 1]]), { lines: [1], stored: ['a'] });
  assert.deepEqual(run(s, [['b', 'B', 2000, 100], [null, 'Pauschale', 7000, 1]]), ['b', undefined]);
  assert.deepEqual(run(s, [['a', 'A', 1000, 100], ['b', 'B', 2000, 100], [undefined, 'Pauschale', 7000, 1]]), ['a', 'b', undefined], 'nothing left: a new line');
});

test('lines that read alike: all sent keep their order; one missing is unclear as soon as one of them bills something', () => {
  const twins = [['a', 'A', 1000, 100], ['b', 'A', 1000, 100, NO]];
  const t = [undefined, 'A', 1000, 100];
  assert.deepEqual(run(twins, [t, t]), ['a', 'b']);
  assert.deepEqual(run(twins, [t, t, t]), ['a', 'b', undefined]);
  assert.deepEqual(run(twins, [t]), { lines: [0], stored: ['a', 'b'] });
  assert.deepEqual(run(twins, [['a', 'A', 1000, 100]]), ['a']);
  assert.deepEqual(run(twins, [[undefined, 'Z', 1, 1], ['a', 'A', 1000, 100]]), [undefined, 'a']);
  assert.deepEqual(run(twins.map((l) => [...l.slice(0, 4), NO]), [t]), ['a']);
  assert.deepEqual(run(twins, []), [], 'both taken out');
});

test('a line that names its order line is the line that bills it; one that reads the same comes first', () => {
  const s = [['a', 'Versand', 100, 10, { soLineIds: ['so'], taxCode: 'UST81' }], ['b', 'Versand', 900, 10, { soLineIds: ['so'], taxCode: 'UST26' }]];
  const named = (q, taxCode) => [undefined, 'Versand', q, 10, { soLineId: 'so', taxCode }];
  assert.deepEqual(run(s, [named(900, 'UST26'), named(100, 'UST81')]), ['b', 'a']);
  assert.deepEqual(run(s, [named(500, 'UST26'), named(100, 'UST81')]), ['b', 'a']);
  assert.deepEqual(run([['a', 'Montage', 1000, 100, { soLineIds: ['so'] }]], [[undefined, 'Etwas anderes', 5, 5, { soLineId: 'so' }]]), ['a']);
});

test('a line that names an order line, beside a line that repeats the stored one word for word: both claim it, refused', () => {
  const s = [['a', 'Montage', 10000, 100, { bills: ['order'], soLineIds: ['so'] }]];
  const exact = [undefined, 'Montage', 10000, 100];
  const named = (q) => [undefined, 'Montage', q, 100, { soLineId: 'so' }];
  for (const list of [[exact, named(4000)], [named(4000), exact]]) assert.deepEqual(run(s, list), { lines: [0, 1], stored: ['a'] });
  assert.deepEqual(run(s, [exact, named(10000)]), [undefined, 'a'], 'the same quantity stays billed on it: nothing opens');
  assert.deepEqual(run(s, [[null, 'Montage', 10000, 100], named(4000)]), [undefined, 'a'], 'said to be new');
  // Split over two codes: the name goes to the part that nobody else repeats.
  const two = [...s, ['b', 'Montage', 5000, 100, { bills: ['order'], soLineIds: ['so'], taxCode: 'UST26' }]];
  assert.deepEqual(run(two, [exact, named(4000)]), ['a', 'b']);
});
