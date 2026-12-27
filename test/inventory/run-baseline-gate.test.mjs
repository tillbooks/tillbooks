// J06 §12, the gate: a book that has or had more than one stock account gets no valuation run. Draft, post, opening, approval
// card and reconciliation ask one place (`severalStockAccounts`), and the refusal names the accounts, the reason and the way
// out. C1 to C5 are the cases of the third critic (docs/critics/run-baseline-r3.md). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as inventory from '../../dist/core/inventory/index.js';
import { severalStockAccounts } from '../../dist/core/inventory/stockAccount.js';
import { valuationRunChangeParts, valuationRunChangeRappen } from '../../dist/core/inventory/valuationChange.js';
import { valuationReport } from '../../dist/core/stock/index.js';
import { pinFor, withLiveAmount } from '../../dist/core/agent/vorschlagPin.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { END, company, moveStockAccount, must, started } from './run-baseline-helpers.mjs';

const rows = (b) => ['journal_entry', 'journal_line', 'inventory_valuation_run', 'inventory_valuation_line', 'inventory_stock_entry'].map((t) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);

/** Refused everywhere, with these accounts, and nothing written. `on`: the account of the run asked for. */
function refusedEverywhere(b, numbers, { on, day = END } = {}) {
  const more = on === undefined ? {} : { inventoryAccountId: b.acc(on) };
  const was = rows(b);
  const opening = { asOf: day, lines: [{ itemId: b.itemIds[0], qty: 1, valueRappen: 1000 }], idempotencyKey: b.key(), ...more };
  const asked = { draft: b.tryDraft(day, more), opening: inventory.inventoryValuationOpening(b.ctx, opening) };
  if (on === undefined) Object.assign(asked, { check: b.check(day.slice(0, 7)), report: b.tryReport(day) });
  for (const [who, r] of Object.entries(asked)) {
    assert.equal(r.error, 'several_stock_accounts', `${who}: ${JSON.stringify(r).slice(0, 300)}`);
    assert.deepEqual(r.accounts.map((a) => a.accountNumber), numbers, who);
    for (const said of [r.reason, r.wayOut]) for (const locale of ['de-CH', 'en']) assert.ok(said[locale].length > 40, `${who} ${locale}`);
    for (const n of numbers) assert.ok(r.reason['de-CH'].includes(n), `${who} names ${n}`);
  }
  assert.deepEqual(rows(b), was, 'nothing is written');
}
const withReport = (b) => Object.assign(b, { tryReport: (asOf) => inventory.inventoryReconciliationReport(b.ctx, { asOf }) });
const book = (options) => { const b = company(options); return withReport(b); };
const begun = (options, old) => { const b = started(options, old); return withReport(b); };

// --- the cases of the third critic ---------------------------------------------------------------

test('C1: the setting moved from 1200 to 1170 after a run, also when that run is taken back', () => {
  const b = begun();
  moveStockAccount(b, '1170');
  refusedEverywhere(b, ['1170', '1200']);
  b.unrun(b.first);
  refusedEverywhere(b, ['1170', '1200']);
  b.manual('1170', '2800', 5000, '2026-12-01', 'Etwas anderes');
  refusedEverywhere(b, ['1170', '1200'], { on: '1200' });
});

test('C1: the setting named 1170 and nothing was ever booked there: a run asked for on 1200 is on the one account', () => {
  const b = begun();
  moveStockAccount(b, '1170');
  assert.equal(b.run(END, { inventoryAccountId: b.acc('1200') }).deltaRappen, 0);
  assert.deepEqual([b.ledger(), b.ledger(END, '1170')], [100000, 0]);
});

test('C2: the first run on the bank by mistake, taken back, with freight paid from the bank', () => {
  const b = book();
  b.manual('1020', '2800', 5000000, '2026-01-02', 'Kapital');
  const line = b.receive(100, 1000, '2026-01-05');
  b.freight(line, 45000, '2026-01-10', { clearingAccountId: b.acc('1020') });
  refusedEverywhere(b, ['1020', '1200'], { on: '1020', day: '2026-01-31' });
  assert.equal(b.ledger(END, '1020'), 4955000);
  b.run('2026-01-31');
  assert.deepEqual([b.ledger(), b.ledger(END, '1020')], [145000, 4955000], 'freight paid from the bank makes the bank no stock account');
});

test('C2: the first run on the bank by mistake, taken back, without freight', () => {
  const b = book();
  b.manual('1020', '2800', 5000000, '2026-01-02', 'Kapital');
  b.receive(100, 1000, '2026-01-05');
  b.unrun(b.run('2026-01-31', { inventoryAccountId: b.acc('1020') }));
  refusedEverywhere(b, ['1020', '1200']);
  assert.equal(b.ledger(END, '1020'), 5000000);
  b.run('2026-01-31', { inventoryAccountId: b.acc('1020') });
  assert.equal(b.ledger(END, '1020'), 100000, 'on the bank alone it is one account, and what a person asked for');
});

test('C3: an older run on 1200, then an older one on 1170', () => {
  const b = book();
  b.receive(100, 1000, '2026-01-05');
  b.oldRun('2026-01-31');
  moveStockAccount(b, '1170');
  b.manual('1170', '2800', 30000, '2026-02-10', 'Etwas anderes');
  b.oldRun('2026-02-28', '1170');
  refusedEverywhere(b, ['1170', '1200']);
});

for (const correction of ['book', 'name']) test(`C4: first run on 1170 taken back, then on 1200 (${correction})`, () => {
  const b = book();
  must(settingsSet(b.ctx, { key: 'inventory.run_correction', value: correction, idempotencyKey: b.key() }));
  b.manual('1170', '2800', 100000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-01-05');
  moveStockAccount(b, '1170');
  b.unrun(b.run('2026-01-31'));
  moveStockAccount(b, '1200');
  refusedEverywhere(b, ['1170', '1200']);
});

test('C5: an older run without a line, then a run with inventoryAccountId 1170', () => {
  const b = book();
  b.manual('1170', '2800', 30000, '2026-01-10', 'Etwas anderes');
  b.oldRun('2026-01-31');
  b.receive(100, 1000, '2026-02-05');
  refusedEverywhere(b, ['1170', '1200'], { on: '1170' });
  assert.equal(b.run('2026-02-28').deltaRappen, 100000, 'on 1200, the account it was always about, the book has one');
});

// --- every way to a second account ---------------------------------------------------------------

test('a voucher on another account, booked or taken back', () => {
  const b = begun();
  const v = b.freight(b.line, 45000, '2026-11-15', { account: '1170' });
  refusedEverywhere(b, ['1170', '1200']);
  b.unfreight(v);
  refusedEverywhere(b, ['1170', '1200']);
});

test('an older run without a line counts for every account that was ever the setting', () => {
  const b = book();
  b.oldRun('2026-01-31');
  moveStockAccount(b, '1170');
  b.receive(100, 1000, '2026-02-05');
  refusedEverywhere(b, ['1170', '1200']);
});

test('a former setting counts when anything is booked on it, before or after, and not when nothing is', () => {
  const b = book();
  b.receive(100, 1000, '2026-01-05');
  moveStockAccount(b, '1170');
  b.run('2026-01-31');
  assert.equal(b.ledger(END, '1170'), 100000, '1200 was the default and holds nothing');
  assert.equal(must(b.check('2026-01')).status, 'balanced');
  b.manual('1200', '2800', 5000, '2026-02-10');
  refusedEverywhere(b, ['1170', '1200']);
});

test('the setting changed and changed back, or reset to the default: both accounts were the setting', () => {
  for (const back of [(b) => moveStockAccount(b, '1200'), (b) => moveStockAccount(b, null)]) {
    const b = begun();
    b.manual('1170', '1200', 100000, '2026-11-01', 'Umbuchung Lagerkonto');
    assert.equal(b.tryDraft('2026-11-30').error, 'stock_entries_open', '1170 was never the stock account');
    moveStockAccount(b, '1170');
    back(b);
    refusedEverywhere(b, ['1170', '1200']);
  }
});

test('a run on another account than the setting: the check asks about the setting, so it cannot tell', () => {
  const b = book();
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31', { inventoryAccountId: b.acc('1170') });
  b.run('2026-02-28', { inventoryAccountId: b.acc('1170') });
  assert.equal(b.ledger(END, '1170'), 100000);
  refusedEverywhere(b, ['1170', '1200']);
  moveStockAccount(b, '1170');
  assert.equal(must(b.check('2026-02')).status, 'balanced', 'once the setting names it, the book has one');
});

// --- what waits ----------------------------------------------------------------------------------

test('a draft that waited: the post refuses it, the draft and the card promise no amount, and the approval moves', () => {
  const b = begun();
  b.receive(10, 1000, '2026-11-05');
  const draft = b.draft(END);
  const payload = { runId: draft.id };
  const pin = pinFor(b.ctx, 'inventory_valuation_post', payload);
  assert.equal(withLiveAmount(b.ctx, 'inventory_valuation_post', payload, pin.figures).amountMinor, 10000);
  b.freight(b.line, 45000, '2026-12-15', { account: '1170' });
  // The movement of the voucher makes it stale; a second draft of the same day is refused, so the waiting one is looked at as it is.
  b.db.prepare('UPDATE inventory_valuation_run SET ledger_fingerprint = NULL WHERE id = ?').run(draft.id);
  const was = rows(b);
  const post = inventory.inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() });
  assert.deepEqual([post.error, post.accounts.map((a) => a.accountNumber)], ['several_stock_accounts', ['1170', '1200']]);
  assert.deepEqual(rows(b), was);
  const seen = b.get(draft);
  assert.deepEqual([seen.deltaRappen, seen.goodsChangeRappen, seen.changeParts, seen.stale], [null, null, [], false]);
  assert.deepEqual(seen.severalStockAccounts.map((a) => [a.accountNumber, a.because]), [['1170', ['landed_cost']], ['1200', ['setting', 'run']]]);
  assert.equal(must(inventory.inventoryValuationList(b.ctx, {})).items.find((r) => r.id === draft.id).deltaRappen, null);
  assert.deepEqual([valuationRunChangeRappen(b.ctx, draft.id), valuationRunChangeParts(b.ctx, draft.id)], [null, []]);
  assert.equal(withLiveAmount(b.ctx, 'inventory_valuation_post', payload, pin.figures).amountMinor, null);
  assert.notDeepEqual(pinFor(b.ctx, 'inventory_valuation_post', payload).hash ?? pinFor(b.ctx, 'inventory_valuation_post', payload), pin.hash ?? pin);
});

test('a posted run stays readable and can be taken back', () => {
  const b = begun();
  moveStockAccount(b, '1170');
  assert.equal(b.get(b.first).deltaRappen, 100000);
  assert.equal(b.unrun(b.first).status, 'reversed');
  assert.equal(b.ledger(), 0);
});

test('the stock report names the accounts and no posted figure', () => {
  const b = begun();
  assert.equal(must(valuationReport(b.ctx, { asOf: END })).postedValueMinor, 100000);
  moveStockAccount(b, '1170');
  const r = must(valuationReport(b.ctx, { asOf: END }));
  assert.deepEqual([r.totalValueMinor, r.postedValueMinor, r.unpostedDeltaMinor], [100000, null, null]);
  assert.deepEqual(r.severalStockAccounts.map((a) => a.accountNumber), ['1170', '1200']);
});

test('§H-TENANT: another company with other accounts on the same file changes nothing', () => {
  const b = begun();
  const other = company({ shared: b.shared });
  moveStockAccount(other, '1170');
  other.freight(other.receive(10, 1000, '2026-01-05'), 500, '2026-01-06', { account: '1200' });
  other.oldRun('2026-01-31', '1170');
  assert.equal(other.tryDraft(END).error, 'several_stock_accounts');
  assert.equal(severalStockAccounts(b.ctx, b.acc('1200')), null);
  assert.equal(b.run(END).deltaRappen, 0);
});
