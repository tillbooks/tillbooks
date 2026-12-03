// CSV injection (CWE-1236): the engine's one formula guard, used by the hand-written CSV cell writers of time, claims,
// creditor reports and the payroll hand-off (UI pass 25.11.2026 sweep).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formulaSafe } from '../../dist/core/tabular/formulaSafe.js';

test('a formula lead gets an apostrophe', () => {
  for (const lead of ['=SUM(A1)', '+41', '-cmd', '@Holz', '\tx', '\rx']) assert.equal(formulaSafe(lead), `'${lead}`);
});

test('a plain number stays a number', () => {
  for (const n of ['-18.40', '-1840', '318.40', '0', '12']) assert.equal(formulaSafe(n), n);
});

test('ordinary text is unchanged', () => {
  assert.equal(formulaSafe('Schreinerei Bühlmann & Söhne AG'), 'Schreinerei Bühlmann & Söhne AG');
  assert.equal(formulaSafe(''), '');
});

test('a guarded cell reads back as it was (time and project import, splitLine)', async () => {
  const { splitLine, csvCell } = await import('../../dist/core/time/io.js');
  for (const text of ['+Plus AG', '-A12', '- Telefon', '=X', '@Holz']) {
    const line = ['P-1', csvCell(text), '1.5'].join(';');
    assert.deepEqual(splitLine(line, ';'), ['P-1', text, '1.5']);
  }
  // a user's own leading apostrophe stays
  assert.deepEqual(splitLine("'Gruss;x", ';'), ["'Gruss", 'x']);
});
