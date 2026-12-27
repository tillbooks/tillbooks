// @ts-nocheck
// What a line of a payroll run says about the wage it stands for (US-Q04.37, «Neu seit»): its days, whether it is paid by the
// hour, and which item of every month it is. The page compares two months by exactly this.
// SYNTHETIC BY CONSTRUCTION: people, wages and cost centres are invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MONTH, runBook } from './lohn-l4-run-support.mjs';

const told = (lines) => lines.map((l) => [l.origin, l.basis ?? null, l.rateMinor ?? l.amountMinor, l.from ?? null, l.to ?? null]);

test('a wage names its days and whether it is by the hour, also where its cost centre is gone', (t) => {
  const w = runBook(t, { file: true });
  const costCenterId = w.call('create_cost_center', { code: 'KST-777', name: 'Probe' }).costCenterId;
  const p = w.hire({ amountMinor: null });
  w.basis(p.id, 600000, '2026-01-01', { costCenterId });
  w.call('delete_cost_center', { costCenterId });
  const { lines } = w.calculate(w.draft());
  assert.deepEqual([told(lines), lines[0].amountMinor, lines[0].referenceMissing], [[['basis', 'monthly', 600000, '2026-06-01', '2026-06-30']], 0, true]);
});

test('two additions of one name are told apart by their item, in every month', (t) => {
  const w = runBook(t);
  const p = w.hire();
  const items = [21500, 26800].map((amountMinor) => w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Funktionszulage', amountMinor, wagetypeNumber: '2000', validFrom: '2026-01-01' }));
  const of = (month) => w.calculate(w.draft(month)).lines.filter((l) => l.origin === 'recurring').map((l) => [l.itemId, l.amountMinor]);
  const may = of('2026-05');
  assert.equal(new Set(may.map(([id]) => id)).size, 2);
  w.pay({ employeeId: p.id, replaces: items[0].personPayId, validTo: '2026-05-31', reason: 'Neue Funktion' });
  w.pay({ employeeId: p.id, kind: 'recurring', itemId: items[0].itemId, direction: 'addition', label: 'Funktionszulage', amountMinor: 26800, wagetypeNumber: '2000', validFrom: '2026-06-01' });
  const june = of('2026-06');
  assert.deepEqual([Object.fromEntries(may), Object.fromEntries(june)], [{ [items[0].itemId]: 21500, [items[1].itemId]: 26800 }, { [items[0].itemId]: 26800, [items[1].itemId]: 26800 }]);
});

test('after a correction the standing lines still name their days, so the wage at the end of the month is the last one', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire({ amountMinor: null });
  const other = w.hire({ amountMinor: 500000 });
  const hour = (amountMinor, validFrom, more = {}) => w.pay({ employeeId: p.id, kind: 'basis', basis: 'hourly', amountMinor, validFrom, ...more });
  const first = hour(4000, '2026-01-01', { validTo: '2026-06-14' });
  hour(4500, '2026-06-15');
  const { runId } = w.release();
  w.payOut(MONTH, [{ employeeId: other.id, netMinor: 500000 }], '2026-07-15');
  w.pay({ employeeId: p.id, replaces: first.personPayId, validTo: '2026-06-07', reason: 'Zwischenschritt vergessen' });
  hour(4200, '2026-06-08', { validTo: '2026-06-14' });
  const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Stundenlohn' });
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  const { lines } = w.read('payroll_run_get', { runId }).standing;
  const mine = told(lines.filter((l) => l.employeeId === p.id)).sort((a, b) => a[3].localeCompare(b[3]));
  assert.deepEqual(mine, [
    ['basis', 'hourly', 4000, '2026-06-01', '2026-06-07'], ['basis', 'hourly', 4200, '2026-06-08', '2026-06-14'], ['basis', 'hourly', 4500, '2026-06-15', '2026-06-30'],
  ]);
});
