// @ts-nocheck
/** D315 (A10 §12): the order of a document's table and the one placement rule (`documentRows.ts`). Pure. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { blockOf, placeRows, rowOrder, rowWithBound, tableRows, withoutRows } from '../../dist/core/sales/documentRows.js';

const part = (id, afterLineId, seq = 0, extra = {}) => ({ id, kind: 'text', place: 'lines', afterLineId, seq, bound: false, ...extra });
const head = (id, afterLineId, seq = 0) => part(id, afterLineId, seq, { kind: 'group' });
const line = (id) => ({ kind: 'line', id });
const ids = (rows) => rows.map((r) => r.id).join(' ');

// H1 L1 (T1 bound) H2 L2 L3
const parts = [head('H1', null), part('T1', 'L1', 0, { bound: true }), head('H2', 'L1', 1)];
const rows = tableRows(['L1', 'L2', 'L3'], parts);

test('the list is read as seen and stores back the same', () => {
  assert.equal(ids(rows), 'H1 L1 T1 H2 L2 L3');
  const order = rowOrder(rows);
  assert.deepEqual(order.lines, ['L1', 'L2', 'L3']);
  assert.deepEqual(order.parts, [{ id: 'H1', afterLineId: null, seq: 0 }, { id: 'T1', afterLineId: 'L1', seq: 0 }, { id: 'H2', afterLineId: 'L1', seq: 1 }]);
  assert.equal(ids(tableRows(['L1'], [part('X', 'weg')])), 'X L1', 'a part whose line is unknown stands first');
});

test('a line lands directly below the row named, never between a line and its bound text', () => {
  assert.equal(ids(placeRows(rows, [line('N')], 'L1')), 'H1 L1 T1 N H2 L2 L3');
  assert.equal(ids(placeRows(rows, [line('N')], 'H2')), 'H1 L1 T1 H2 N L2 L3');
  assert.equal(ids(placeRows(rows, [line('N')], null)), 'N H1 L1 T1 H2 L2 L3');
  assert.equal(placeRows(rows, [line('N')], 'gibt es nicht'), null);
});

test('a line put between two parts takes the parts below it as its own', () => {
  const two = tableRows(['L1', 'L2'], [part('A', 'L1', 0), part('B', 'L1', 1)]);
  const placed = placeRows(two, [line('N')], 'A');
  assert.equal(ids(placed), 'L1 A N B L2');
  assert.deepEqual(rowOrder(placed).parts, [{ id: 'A', afterLineId: 'L1', seq: 0 }, { id: 'B', afterLineId: 'N', seq: 0 }]);
});

test('a line goes with its bound text; an unbound part below a removed line moves to the line before', () => {
  assert.equal(ids(rowWithBound(rows, 'L1')), 'L1 T1');
  const left = withoutRows(rows, rowWithBound(rows, 'L1'));
  assert.equal(ids(left), 'H1 H2 L2 L3');
  const moved = placeRows(left, rowWithBound(rows, 'L1'), 'L3');
  assert.equal(ids(moved), 'H1 H2 L2 L3 L1 T1');
});

test('a block runs from a head to the next head', () => {
  assert.equal(ids(blockOf(rows, 'H1')), 'H1 L1 T1');
  assert.equal(ids(blockOf(rows, 'H2')), 'H2 L2 L3');
  assert.deepEqual(blockOf(rows, 'T1'), []);
  assert.deepEqual(blockOf(rows, 'L2'), []);
});
