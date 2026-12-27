// EVERY TABLE SORTS, FILTERS AND KEEPS ITS WIDTHS (D311, owner 22.12.2026).
//
// A surface that draws its own table, or shows a main list in a DataTable without head sorting and filtering, is a defect.
// This guard reads the Studio's source (`scripts/lib/tables-scan.mjs`) and the reviewed register
// (`test/style/tables-register/<Surface>.json`): every table is on the shared list (`useTableList`), or it is an exception
// with its reason, or it waits for its move on its lane's list (`tables-register/_open/<lane>.json`). Those lists only get
// shorter: a table that moved or went leaves them in the same commit (`node scripts/tables-census.mjs --tidy`).

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { readLanes, readOpen, readRegister, seenByHand, tableFindings } from '../../scripts/lib/tables-register.mjs';
import { scanSource, scanTables } from '../../scripts/lib/tables-scan.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** How many tables each lane had to move on 22.12.2026. These numbers never rise. */
const AT_START = {
  money: 22,
  sales: 27,
  books: 44,
  'goods and admin': 62,
  'audit session': 2,
  elsewhere: 18,
};

test('every table of the Studio is on the shared list, a reviewed exception, or still to move', () => {
  const findings = tableFindings({ scanned: scanTables(ROOT), register: readRegister(ROOT), open: readOpen(ROOT), lanes: readLanes(ROOT), seen: (id) => seenByHand(ROOT, id) });
  assert.deepEqual(findings, [], `\n${findings.join('\n')}\n`);
});

test('no lane has more to move than on the first day', () => {
  for (const [lane, ids] of readOpen(ROOT)) {
    assert.equal(new Set(ids).size, ids.length, lane);
    assert.ok(ids.length <= AT_START[lane], `${lane}: ${ids.length} tables to move, ${AT_START[lane]} on the first day`);
  }
});

// --- the guard bites ----------------------------------------------------------------------------------------------

const scan = (jsx) => scanSource('surfaces/X/X.tsx', `export function X() { return (<div>${jsx}</div>); }`);
const entry = (id, over = {}) => new Map([[id, { id, surface: 'X', what: 'Belege', role: 'main', todo: 'keep', loads: 'all', why: 'Formular der Behörde', ...over }]]);
const check = (scanned, register = new Map(), open = []) => tableFindings({ scanned, register, open: new Map([['books', open]]), lanes: { books: ['X'] }, seen: () => true });

test('a table drawn by hand, a grid of divs, a row of parts and a plain DataTable are all found', () => {
  for (const jsx of [
    '<table><tbody /></table>',
    '<div role="table" />',
    '<ul>{rows.map((r) => <li key={r.id}><b>{r.a}</b><i>{r.b}</i><u>{r.c}</u><s>{r.d}</s></li>)}</ul>',
    '<DataTable columns={columns} rows={rows} rowKey={key} caption="Belege" />',
    '<DataTable columns={columns} rows={rows} rowKey={key} caption="Belege" sort={sort} onSortChange={setSort} />',
  ]) {
    assert.equal(check(scan(jsx)).length, 1, jsx);
  }
});

test('the shared list passes without an entry', () => {
  assert.deepEqual(check(scan('<DataTable list={list} caption="Belege" />')), []);
  assert.deepEqual(check(scan('<ListRows list={list} caption="Belege" />')), []);
  assert.equal(scan('<ListRows list={list} caption="Belege" />').length, 1, 'the census counts it');
});

test('an exception needs its reason, a new table cannot be entered as still to move, and stale entries are named', () => {
  const [t] = scan('<table />');
  assert.deepEqual(check([t], entry(t.id)), []);
  assert.match(check([t], entry(t.id, { why: '' }))[0], /needs its reason/);
  assert.match(check([t], entry(t.id, { todo: 'move' }))[0], /only get fewer/);
  assert.deepEqual(check([t], entry(t.id, { todo: 'move' }), [t.id]), []);
  assert.match(check([t], entry(t.id, { todo: 'done' }))[0], /neither sorts nor filters/);
  assert.match(check([], entry(t.id))[0], /no such table/);
  assert.match(check([t], entry(t.id), [t.id])[0], /take the line out/);
  const [moved] = scan('<DataTable list={list} caption="Belege" />');
  assert.match(check([moved], entry(moved.id, { todo: 'move' }), [moved.id])[0], /on the shared list now/);
});
