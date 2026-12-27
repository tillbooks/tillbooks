// @ts-nocheck
// Lohn L4, US-Q05.9: the year values of the earlier payroll program, read from a file the company exported.
// SYNTHETIC BY CONSTRUCTION: the files are written here, with invented people and amounts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { realmRead } from '../../dist/core/payroll/inhouse/realm.js';
import { ytdOf } from '../../dist/core/payroll/inhouse/ytd.js';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { key, runBook } from './lohn-l4-run-support.mjs';

const b64 = (text) => Buffer.from(text).toString('base64');
const base = { year: 2026, throughMonth: '2026-06' };
const MAP = { ahv_nr: 'AHV-Nr.', gross: 'Bruttolohn', ahv_base: 'AHV-Lohn', deductions: 'Abzüge' };

test('the preview shows each person and writes nothing; the confirmed values are the file\'s own, with the file kept beside them', (t) => {
  const w = runBook(t, { file: true });
  const a = w.hire();
  const b = w.hire();
  const text = `Name;AHV-Nr.;Bruttolohn;AHV-Lohn;Abzüge;ALV\nA;${a.ahvNr};36'000.00;35'500.05;2'777.70;35'500.05\nB;${b.ahvNr};12000;12000,50;900.5;\n`;
  const input = { ...base, contentBase64: b64(text), fileName: 'Jahreswerte 2026.csv', columnMap: { ...MAP, alv_base: 'ALV' } };
  const before = tableChecksums(w.fx.db);
  const seen = w.call('payroll_ytd_import', input);
  assert.deepEqual([seen.preview, seen.controlled, seen.people.length], [true, false, 2]);
  assert.deepEqual(w.read('list_payroll_ytd', {}).imports, []);
  const done = w.call('payroll_ytd_import', { ...input, confirm: true });
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), [], 'no copy of a wage in the book');
  const { imports } = w.read('list_payroll_ytd', { year: 2026 });
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0].people.map(({ name: _n, ...v }) => v), [
    { employeeId: a.id, grossMinor: 3600000, ahvBaseMinor: 3550005, deductionsMinor: 277770, alvBaseMinor: 3550005 },
    { employeeId: b.id, grossMinor: 1200000, ahvBaseMinor: 1200050, deductionsMinor: 90050 },
  ]);
  const kept = w.read('list_payroll_ytd', { importId: done.importId }).imports[0];
  assert.equal(Buffer.from(kept.contentBase64, 'base64').toString(), text);
  assert.equal(kept.sha256, createHash('sha256').update(text).digest('hex'));
  assert.deepEqual(kept.columnMap, { ...MAP, alv_base: 'ALV' });
  // What L5 starts a person's year from.
  const row = realmRead(w.ctx(), (realm) => ({ ok: true, row: ytdOf(realm, w.fx.workspaceId, a.id, 2026), other: ytdOf(realm, 'ws_other', a.id, 2026), earlier: ytdOf(realm, w.fx.workspaceId, a.id, 2025) }));
  assert.deepEqual([row.row.gross_minor, row.row.through_month, row.other, row.earlier], [3600000, '2026-06', undefined, undefined]);
});

test('a control sum or the total row of the file that does not match is ytd_mismatch, to the Rappen, and writes nothing', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire();
  const rows = (tail = '') => b64(`personnel_number;gross;ahv_base;deductions\n${p.personnelNumber};1000.00;1000.00;50.00\n${tail}`);
  const off = w.refusal('payroll_ytd_import', { ...base, contentBase64: rows(), controlSums: { gross: 100001 }, confirm: true });
  assert.deepEqual([off.error, off.differences], ['ytd_mismatch', [{ source: 'controlSums', column: 'gross', controlMinor: 100001, sumMinor: 100000, diffMinor: -1 }]]);
  const total = w.refusal('payroll_ytd_import', { ...base, contentBase64: rows('Total;1000.00;1000.00;50.05\n'), confirm: true });
  assert.deepEqual([total.error, total.differences[0].source, total.differences[0].diffMinor], ['ytd_mismatch', 'file', -5]);
  assert.deepEqual(w.read('list_payroll_ytd', { history: true }).imports, []);
  const good = w.call('payroll_ytd_import', { ...base, contentBase64: rows('Total;1000.00;1000.00;50.00\n'), controlSums: { gross: 100000 }, confirm: true });
  assert.deepEqual([good.controlled, good.people.length], [true, 1]);
});

test('every bad line is named and nothing is written: nobody, two rows, two people, a minus, no amount, no column, no row', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire();
  const q = w.hire();
  const file = (...lines) => ({ ...base, confirm: true, contentBase64: b64(['ahv_nr;personnel_number;gross;ahv_base;deductions', ...lines].join('\n')) });
  const bad = w.refusal('payroll_ytd_import', file('756.0000.0000.00;;1;1;0', `${p.ahvNr};${q.personnelNumber};1;1;0`, `${p.ahvNr};;-5;1;0`, `${q.ahvNr};;viel;;0`, `${q.ahvNr};;1;1;0`, ';;1;1;0'));
  assert.equal(bad.error, 'ytd_rows_invalid');
  assert.deepEqual(bad.problems.map((x) => [x.line, x.column ?? null]), [[2, null], [3, null], [4, 'gross'], [5, 'gross'], [5, 'ahv_base'], [6, null], [7, null]]);
  assert.equal(w.refusal('payroll_ytd_import', { ...base, contentBase64: b64('ahv_nr;gross\n') }).error, 'no_rows');
  assert.equal(w.refusal('payroll_ytd_import', { ...base, contentBase64: b64('ahv_nr;gross\n1;2\n') }).error, 'unmapped_column');
  assert.equal(w.refusal('payroll_ytd_import', { ...base, contentBase64: b64('gross;ahv_base;deductions\n1;2;3\n') }).error, 'unmapped_column');
  assert.equal(w.refusal('payroll_ytd_import', { ...base, contentBase64: b64('ahv_nr;gross\n1;2\n'), columnMap: { gross: 'Brutto' } }).error, 'unmapped_column');
  assert.equal(w.refusal('payroll_ytd_import', { ...base, contentBase64: 'nicht base64!' }).field, 'contentBase64');
  assert.equal(w.refusal('payroll_ytd_import', { ...base, throughMonth: '2025-12', contentBase64: b64('x') }).field, 'throughMonth');
  assert.deepEqual(w.read('list_payroll_ytd', { history: true }).imports, []);
});

test('a second file for the same person and year is refused; a new one replaces the old by name, and one can be taken back', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire();
  const file = (gross) => ({ ...base, confirm: true, contentBase64: b64(`employee_id;gross;ahv_base;deductions\n${p.id};${gross};1.00;0\n`) });
  const idempotencyKey = key();
  const first = w.call('payroll_ytd_import', { ...file('1.00'), idempotencyKey });
  assert.equal(w.call('payroll_ytd_import', { ...file('1.00'), idempotencyKey }).importId, first.importId);
  assert.equal(w.rows('ytd').length, 2, 'one file row and one person row');
  const taken = w.refusal('payroll_ytd_import', file('2.00'));
  assert.deepEqual([taken.error, taken.importIds], ['ytd_already_imported', [first.importId]]);
  // D204: a note is offered and never asked for.
  const second = w.call('payroll_ytd_import', { ...file('2.00'), replaces: first.importId });
  assert.equal(w.refusal('payroll_ytd_import', { ...file('3.00'), replaces: first.importId, reason: 'x' }).error, 'not_found', 'the replaced one stands no more');
  assert.deepEqual(w.read('list_payroll_ytd', {}).imports.map((i) => [i.importId, i.people[0].grossMinor]), [[second.importId, 200]]);
  assert.equal(w.read('list_payroll_ytd', { history: true }).imports.length, 2);
  const back = { year: 2026, withdraw: true, replaces: second.importId, reason: 'Doch nicht' };
  assert.equal(w.call('payroll_ytd_import', back).preview, true);
  assert.equal(w.read('list_payroll_ytd', {}).imports.length, 1);
  assert.equal(w.call('payroll_ytd_import', { ...back, confirm: true }).withdrawn, second.importId);
  assert.deepEqual(w.read('list_payroll_ytd', {}).imports, [], 'nobody has imported values any more');
  assert.equal(w.call('payroll_ytd_import', file('4.00')).ok, true, 'the person can be imported again');
});

test('an older export in the Windows code page keeps its umlauts', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire();
  const contentBase64 = Buffer.from(`employee_id;Bruttolohn;AHV-Lohn;Abzüge\n${p.id};1.00;1.00;0.50\n`, 'latin1').toString('base64');
  const { ahv_nr: _a, ...columnMap } = MAP;
  assert.equal(w.call('payroll_ytd_import', { ...base, contentBase64, columnMap }).people[0].deductionsMinor, 50);
});

test('R-L93: values through a month that has a released run warn of the overlap, and the run of such a month says so too', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire();
  const q = w.hire();
  const file = (...people) => b64(`personnel_number;gross;ahv_base;deductions\n${people.map((x) => `${x.personnelNumber};30000.00;30000.00;1000.00\n`).join('')}`);
  const overlap = (body) => (body.warnings ?? []).filter((x) => x.code === 'ytd_overlaps_run').map((x) => [x.throughMonth, x.runs]);
  const may = w.release('2026-05', { leaveOut: [q.id] });
  const seen = w.call('payroll_ytd_import', { ...base, contentBase64: file(p, q) });
  const expected = [['2026-06', [{ runId: may.runId, month: '2026-05', employeeIds: [p.id] }]]];
  assert.deepEqual(overlap(seen), expected, 'in the preview');
  // Another year, the month before the run, and somebody the run left out: no overlap.
  assert.deepEqual(overlap(w.call('payroll_ytd_import', { year: 2025, throughMonth: '2025-12', contentBase64: file(p) })), []);
  assert.deepEqual(overlap(w.call('payroll_ytd_import', { ...base, throughMonth: '2026-04', contentBase64: file(p) })), []);
  assert.deepEqual(overlap(w.call('payroll_ytd_import', { ...base, contentBase64: file(q) })), []);
  const done = w.call('payroll_ytd_import', { ...base, contentBase64: file(p, q), confirm: true });
  assert.deepEqual(overlap(done), expected, 'and with the write: a warning, no refusal');
  // The other way round: a run of a month the import holds.
  const flagged = (month) => w.calculate(w.draft(month)).flags.filter((f) => f.code === 'ytd_overlaps_run').map((f) => [f.employeeId, f.importId, f.throughMonth]);
  assert.deepEqual(flagged('2026-06'), [[p.id, done.importId, '2026-06'], [q.id, done.importId, '2026-06']]);
  assert.deepEqual(flagged('2026-07'), []);
  assert.deepEqual(flagged('2027-01'), []);
});
