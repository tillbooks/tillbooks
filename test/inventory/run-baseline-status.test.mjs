// J06 §12 and J07: nothing unknown is called balanced. The valuation status, its alert and the figure of the menu area ask the
// reconciliation; before, they compared with the value of the last run and said «abgestimmt» in a book the gate refuses and
// while an entry waited for a word (critic of 23.12.2026, H2). The §H-TENANT cases are the faults he planted and no test saw.
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as inventory from '../../dist/core/inventory/index.js';
import { AREA_FIGURE_DEFS, areaFigures } from '../../dist/core/dashboards/areaFigures.js';
import { dashboardOverview } from '../../dist/core/dashboards/index.js';
import { valuationReport } from '../../dist/core/stock/index.js';
import { END, company, moveStockAccount, must, started } from './run-baseline-helpers.mjs';

const status = (b, more = {}) => must(inventory.inventoryValuationStatus(b.ctx, { as_of: END, ...more }));
const alerts = (b) => must(inventory.inventoryAlerts(b.ctx, {})).alerts.filter((a) => a.type === 'valuation_drift');
const AREA = Object.entries(AREA_FIGURE_DEFS).find(([, defs]) => defs.some((d) => d.navId === 'inventory-valuation'))[0];
const figure = (b) => {
  const r = must(areaFigures(b.ctx, { area: AREA, asOf: END }, { periodLocks: () => ({ ok: true, locks: [] }) }));
  const mine = (f) => f.navId === 'inventory-valuation';
  return r.figures.find(mine) ?? r.failed.find(mine);
};
const account = (b) => b.report(END).accounts[0];

test('H2: a book the gate refuses has no drift, no figure and no alert that proposes a run', () => {
  const b = started();
  moveStockAccount(b, '1170');
  b.manual('1170', '2800', 33300, '2026-11-01', 'Etwas');
  b.receive(500, 1000, '2026-11-20');
  const s = status(b);
  assert.deepEqual([s.status, s.current_value_rappen, s.drift_rappen, s.drift_pct, s.next_run_rappen, s.open_entries], ['several_stock_accounts', 600000, null, null, null, null]);
  assert.deepEqual(s.several_stock_accounts.map((a) => a.accountNumber), ['1170', '1200']);
  assert.deepEqual(figure(b), { navId: 'inventory-valuation', code: 'several_stock_accounts' });
  assert.deepEqual(alerts(b), []);
});

test('H2: a refused book without a run standing is not called never posted either', () => {
  const b = started();
  b.unrun(b.first);
  moveStockAccount(b, '1170');
  assert.equal(status(b).status, 'several_stock_accounts');
});

test('H2: an entry nobody said a word about is open in every place', () => {
  const b = started();
  b.manual('1200', '2800', 500000, '2026-11-01', 'Etwas');
  const s = status(b);
  assert.deepEqual([s.status, s.drift_rappen, s.open_entries, s.next_run_rappen], ['entries_open', -500000, 1, 0]);
  assert.deepEqual(figure(b), { navId: 'inventory-valuation', value: { kind: 'money', minor: -500000, currency: 'CHF' }, sub: { code: 'to_review', n: 1, tone: 'warn' } });
  assert.deepEqual(alerts(b).map((a) => [a.suggested_action, a.payload.driftRappen]), [['run_valuation', -500000]], 'a run asks for the word');
});

test('two open entries that offset each other: no difference, and still not balanced anywhere', () => {
  const b = started();
  b.manual('1200', '2800', 5000, '2026-11-01', 'Etwas');
  b.manual('2800', '1200', 5000, '2026-11-02', 'Etwas anderes');
  const a = account(b);
  assert.deepEqual([a.deltaRappen, a.openEntries, a.status], [0, 2, 'unposted']);
  assert.notEqual(b.check('2026-12').ok, true);
  assert.deepEqual([status(b).status, status(b).drift_rappen], ['entries_open', 0]);
  assert.equal(figure(b).sub.code, 'to_review');
});

test('an entry left beside the stock that equals a change of the goods: a run still books, so not balanced', () => {
  const b = started();
  const entryId = b.manual('1200', '2800', 50000, '2026-11-10', 'Etwas anderes');
  b.run('2026-11-30', { stockEntries: [{ entryId, counts: false }] });
  b.receive(50, 1000, '2026-12-05');
  assert.deepEqual([b.stock(), b.ledger()], [150000, 150000]);
  assert.deepEqual([account(b).deltaRappen, account(b).status], [0, 'unposted']);
  assert.deepEqual([status(b).status, status(b).next_run_rappen], ['drift_present', 50000]);
  assert.equal(b.run('2026-12-15').deltaRappen, 50000);
  assert.equal(account(b).deltaRappen, -50000, 'what is left is the entry beside the stock, and it is named');
  assert.equal(account(b).byHandRappen, 50000);
  assert.deepEqual([status(b).drift_rappen, status(b).next_run_rappen], [-50000, 0]);
  assert.deepEqual(alerts(b), [], 'no run helps, so none is proposed');
});

test('freight a voucher booked itself is no drift: nothing is left to book', () => {
  const b = started();
  b.freight(b.line, 45000, '2026-11-15');
  const s = status(b);
  assert.deepEqual([s.status, s.current_value_rappen, s.last_posted_value_rappen, s.drift_rappen, s.next_run_rappen], ['aligned', 145000, 100000, 0, 0]);
  assert.deepEqual(figure(b), { navId: 'inventory-valuation', value: { kind: 'money', minor: 0, currency: 'CHF' }, sub: { code: 'reconciled' } });
  assert.deepEqual(alerts(b), []);
});

test('goods that moved since the run drift, with the amount a run books, and the detail adds up', () => {
  const b = started();
  b.receive(500, 1000, '2026-11-20');
  const s = status(b, { include_detail: true });
  assert.deepEqual([s.status, s.drift_rappen, s.drift_pct, s.next_run_rappen], ['drift_present', 500000, 500, 500000]);
  assert.equal(s.detail.reduce((n, d) => n + d.current_rappen, 0), 600000);
  assert.deepEqual(figure(b).sub, { code: 'drift', tone: 'warn' });
  assert.deepEqual(alerts(b).map((a) => a.suggested_action), ['run_valuation']);
  assert.equal(b.run('2026-12-15').deltaRappen, 500000);
  assert.deepEqual([status(b).status, alerts(b).length], ['aligned', 0]);
});

test('no figure where none is known: the stock value tile and the stock report say null, never 0', () => {
  const tile = (b) => must(dashboardOverview(b.ctx, { from: '2026-01-01', to: END })).tiles.find((t) => t.tile === 'stock_value').detail;
  const b = started();
  assert.deepEqual([tile(b).postedValueMinor, tile(b).unpostedDeltaMinor], [100000, 0]);
  moveStockAccount(b, '1170');
  assert.deepEqual([tile(b).postedValueMinor, tile(b).unpostedDeltaMinor], [null, null]);
  const none = started();
  moveStockAccount(none, '1299');
  const r = must(valuationReport(none.ctx, { asOf: END }));
  assert.deepEqual([r.totalValueMinor, r.postedValueMinor, r.unpostedDeltaMinor], [100000, null, null], 'the setting names no account of the book');
});

test('a draft asked for again after the book got a second account answers with the same draft', () => {
  const b = started();
  const input = { asOf: END, idempotencyKey: 'again' };
  const draft = must(inventory.inventoryValuationCreate(b.ctx, input)).run;
  moveStockAccount(b, '1170');
  b.manual('1170', '2800', 5000, '2026-12-01', 'Etwas');
  assert.equal(b.tryDraft(END).error, 'several_stock_accounts');
  const again = must(inventory.inventoryValuationCreate(b.ctx, input)).run;
  assert.deepEqual([again.id, again.deltaRappen], [draft.id, null], 'the same draft, and no amount any more');
});

test('§H-TENANT: runs of another company on the file change neither the status of a day nor the later run', () => {
  const b = started();
  b.receive(10, 1000, '2026-12-05');
  const other = company({ shared: b.shared });
  other.receive(10, 1000, '2026-01-05');
  other.run(END);
  other.run('2027-01-31');
  assert.equal(account(b).status, 'unposted', 'this company has no run of that day');
  const draft = b.draft(END);
  assert.equal(draft.laterRunAsOf, null, 'and no later one');
  assert.equal(b.draft('2026-10-15').laterRunAsOf, '2026-10-31', 'while its own is named');
  assert.equal(status(b).last_run_id, b.first.id);
});
