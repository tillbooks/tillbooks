// The write-downs (J06 §11) on the one rule of what a run books (§12): a book of an older version can carry both faults at
// once. Each is asked on its own, the lower value is goods, the freight is named, and nothing is booked twice. Synthetic.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as inv from '../../dist/core/inventory/index.js';
import { END, company, moveStockAccount, must, partsOf, started } from './run-baseline-helpers.mjs';
import { pinnedRunChange, valuationRunChangeRappen } from '../../dist/core/inventory/valuationChange.js';
import { answerOldBook } from './writedown-helpers.mjs';

const NOV = '2026-11-30';

/** An old run that wrote the goods down to 6.00, and freight an old run booked twice. */
function bothFaults(method) {
  const b = started({ method }, true);
  const voucher = b.freight(b.line, 45000, '2026-11-15');
  b.oldRun(NOV);
  b.db.exec('DROP TRIGGER IF EXISTS inventory_valuation_line_no_update');
  b.db.prepare('UPDATE inventory_valuation_line SET market_value_rappen = 600, is_market_write_down = 1, write_down_rappen = NULL WHERE run_id = (SELECT id FROM inventory_valuation_run ORDER BY rowid DESC LIMIT 1)').run();
  return { ...b, voucher };
}

test('a lower value of an old run nobody answered for: the check is never balanced, also when a later old run stood at cost', () => {
  const b = bothFaults('weighted_average');
  b.unfreight(b.voucher);
  b.oldRun(END);
  assert.equal(b.ledger(), b.stock());
  const check = b.check('2026-12');
  assert.equal(check.ok, false, 'a year closed on it would carry the goods at cost, unasked');
  assert.deepEqual([check.error, check.openWriteDowns.length], ['reconciliation_drift', 1]);
  assert.notEqual(must(inv.inventoryReconciliationReport(b.ctx, { asOf: END })).status, 'balanced');
});

test('the valuation status and the alert say what the reconciliation says while an old write-down waits', () => {
  const b = bothFaults('weighted_average');
  b.unfreight(b.voucher);
  b.oldRun(END);
  const status = () => must(inv.inventoryValuationStatus(b.ctx, { as_of: END }));
  const open = status();
  assert.deepEqual([open.status, open.drift_rappen, open.open_entries, open.open_write_downs, open.next_run_rappen], ['entries_open', 0, 0, 1, null]);
  b.receive(500, 1000, '2026-12-20');
  const alert = must(inv.inventoryAlerts(b.ctx, {})).alerts.find((a) => a.type === 'valuation_drift');
  assert.equal(alert?.suggested_action, 'run_valuation', 'a run asks for the answer');
  answerOldBook(b.ctx, END);
  assert.deepEqual([status().open_write_downs, typeof status().next_run_rappen], [0, 'number']);
  b.run(END);
  assert.deepEqual([status().status, b.check('2026-12').ok], ['aligned', true]);
});

test('an older version writes goods down while a draft waits: the card promises no amount, because the post will ask', () => {
  const b = started();
  const draft = b.draft(END);
  assert.equal(valuationRunChangeRappen(b.ctx, draft.id), 0);
  b.oldRun(NOV);
  b.db.exec('DROP TRIGGER IF EXISTS inventory_valuation_line_no_update');
  b.db.prepare('UPDATE inventory_valuation_line SET market_value_rappen = 600, is_market_write_down = 1, write_down_rappen = NULL WHERE run_id = (SELECT id FROM inventory_valuation_run ORDER BY rowid DESC LIMIT 1)').run();
  assert.equal(inv.inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() }).error, 'old_write_downs_open');
  assert.deepEqual([valuationRunChangeRappen(b.ctx, draft.id), pinnedRunChange(b.ctx, draft.id)], [null, null]);
});

test('an answer looked at while an entry by hand waits for a word: no amount is promised for the next run', () => {
  const b = bothFaults('weighted_average');
  const look = () => must(inv.inventoryWriteDownTakeoverPreview(b.ctx, { asOf: END, lines: [{ itemId: b.itemIds[0], netRealisableValueMinor: 600 }] }));
  const free = look();
  assert.deepEqual([free.openStockEntries, typeof free.nextRunDeltaRappen], [0, 'number']);
  b.manual('4200', '1200', 5000, '2026-12-10', 'Von Hand');
  assert.deepEqual([look().openStockEntries, look().nextRunDeltaRappen], [1, null]);
  answerOldBook(b.ctx, END);
  assert.equal(b.tryDraft(END).error, 'stock_entries_open');
});

test('an old write-down in a book with several stock accounts: refused before the question, at the draft, the post and the opening', () => {
  const b = bothFaults('weighted_average');
  moveStockAccount(b, '1170');
  const lines = [{ itemId: b.itemIds[0], qty: 1, valueRappen: 1000 }];
  assert.equal(b.tryDraft(END).error, 'several_stock_accounts');
  assert.equal(b.check('2026-12').error, 'several_stock_accounts');
  assert.equal(inv.inventoryValuationOpening(b.ctx, { asOf: END, lines, idempotencyKey: b.key() }).error, 'several_stock_accounts');
  const look = must(inv.inventoryWriteDownTakeoverPreview(b.ctx, { asOf: END, lines: [{ itemId: b.itemIds[0], netRealisableValueMinor: 600 }] }));
  assert.deepEqual([look.nextRunDeltaRappen, look.severalStockAccounts.map((a) => a.accountNumber)], [null, ['1170', '1200']]);

  const c = started();
  const draft = c.draft(END);
  c.freight(c.line, 500, END, { account: '1170' });
  c.oldRun(NOV);
  c.db.exec('DROP TRIGGER IF EXISTS inventory_valuation_line_no_update');
  c.db.prepare('UPDATE inventory_valuation_line SET market_value_rappen = 600, is_market_write_down = 1, write_down_rappen = NULL WHERE run_id = (SELECT id FROM inventory_valuation_run ORDER BY rowid DESC LIMIT 1)').run();
  c.db.prepare('UPDATE inventory_valuation_run SET ledger_fingerprint = NULL WHERE id = ?').run(draft.id);
  assert.equal(inv.inventoryValuationPost(c.ctx, { runId: draft.id, idempotencyKey: c.key() }).error, 'several_stock_accounts');
  assert.deepEqual([valuationRunChangeRappen(c.ctx, draft.id), pinnedRunChange(c.ctx, draft.id)], [null, null]);
});

for (const method of ['weighted_average', 'fifo']) {
  test(`an old book with an open write-down, a doubled freight and an entry by hand (${method}): two questions, one figure`, () => {
    const b = bothFaults(method);
    const entryId = b.manual('4200', '1200', 45000, '2026-12-10', 'Fracht korrigiert');
    const first = b.tryDraft(END);
    assert.equal(first.error, 'old_write_downs_open');
    answerOldBook(b.ctx, END);
    const second = b.tryDraft(END);
    assert.equal(second.error, 'stock_entries_open', JSON.stringify(second).slice(0, 300));
    assert.deepEqual([second.deltaIfCountedRappen, second.deltaIfBesideRappen], [-85000, -130000]);
    const run = b.run(END, { stockEntries: [{ entryId, counts: true }] });
    assert.deepEqual([run.totalValueRappen, run.deltaRappen, run.goodsChangeRappen], [60000, -85000, -85000]);
    assert.deepEqual(partsOf(run), ['freight_twice -45000', 'counted_entry 45000']);
    assert.deepEqual([b.ledger(), b.stock()], [60000, 60000]);
    assert.equal(b.run('2027-01-31').deltaRappen, 0);
    assert.equal(b.check('2027-01').status, 'balanced');
  });

  test(`a voucher taken back under a write-down (${method}): the lower value stays, no amount is booked for it`, () => {
    const b = started({ method });
    const voucher = b.freight(b.line, 45000, '2026-11-15');
    must(inv.inventoryWriteDownSet(b.ctx, { itemId: b.itemIds[0], netRealisableValueMinor: 600, asOf: NOV, idempotencyKey: b.key() }));
    assert.deepEqual([b.run(NOV).deltaRappen, b.ledger(NOV)], [-85000, 60000]);
    b.unfreight(voucher);
    const run = b.run(END);
    assert.deepEqual([run.totalValueRappen, run.deltaRappen, partsOf(run)], [60000, 45000, []], 'the reversal took 450.00 off the account; the goods are still worth 600.00');
    assert.equal(b.ledger(), 60000);
  });
}

// --- a first run with nothing in stock posts nothing (§12, owner 23.12.2026) ---------------------------

const JAN = '2026-01-31';

test('nothing in stock before the first run: the status and the look at the answers promise no amount either', () => {
  const b = company();
  b.manual('1200', '2800', 30000, '2026-01-01', 'Eröffnung');
  const look = must(inv.inventoryWriteDownTakeoverPreview(b.ctx, { asOf: JAN }));
  assert.deepEqual([look.openCount, look.nextRunDeltaRappen], [0, 0]);
  const status = () => must(inv.inventoryValuationStatus(b.ctx, { as_of: JAN }));
  assert.deepEqual([status().status, status().next_run_rappen], ['never_posted', 0]);
  assert.equal(b.run(JAN).deltaRappen, 0);
  assert.deepEqual([status().status, status().next_run_rappen, status().drift_rappen], ['drift_present', 0, -30000]);
  assert.equal(b.ledger(JAN), 30000);
});

test('goods written down to nothing are goods: the first run takes the opening balance over', () => {
  const b = company();
  b.manual('1200', '2800', 30000, '2026-01-01', 'Eröffnung');
  b.receive(10, 1000, '2026-01-05');
  must(inv.inventoryWriteDownSet(b.ctx, { itemId: b.itemIds[0], netRealisableValueMinor: 0, asOf: JAN, idempotencyKey: b.key() }));
  const run = b.run(JAN);
  assert.deepEqual([run.lineCount, run.totalValueRappen, run.deltaRappen, partsOf(run), b.ledger(JAN)], [1, 0, -30000, ['before_first_run -30000'], 0]);
});

test('an answer is never dropped unseen: a draft with one is refused once the book is back at its beginning', () => {
  const b = company();
  const entryId = b.manual('1200', '2800', 30000, '2026-01-01', 'Eröffnung');
  b.receive(50, 1000, '2026-01-05');
  const first = b.run(JAN);
  b.sell(50, '2026-02-02');
  const words = { stockEntries: [{ entryId, counts: false }] };
  const draft = b.draft('2026-02-28', words);
  assert.equal(valuationRunChangeRappen(b.ctx, draft.id), -20000, 'the opening balance goes back on the account');
  b.unrun(first);
  const before = b.ledger();
  assert.deepEqual([valuationRunChangeRappen(b.ctx, draft.id), pinnedRunChange(b.ctx, draft.id)], [null, null]);
  const post = inv.inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() });
  assert.deepEqual([post.error, post.field, post.reason, b.ledger()], ['invalid_input', 'stockEntries', 'nothing_in_stock', before]);
  assert.equal(b.tryDraft('2026-02-28', words).reason, 'nothing_in_stock');
  assert.equal(b.run('2026-02-28').deltaRappen, 0);
  b.receive(50, 1000, '2026-03-05');
  const next = b.run('2026-03-31', words);
  assert.deepEqual([next.deltaRappen, b.ledger('2026-03-31')], [50000, 80000]);
});
