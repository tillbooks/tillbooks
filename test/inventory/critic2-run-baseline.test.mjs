// Second critic of the run baseline (J06 §12), on ea666b4a5. Copy to test/inventory/ and run after a build:
//   node --test test/inventory/critic2-run-baseline.test.mjs
// Every test states the right figure; F1, F2 and F3 are red on ea666b4a5. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { pinFor, withLiveAmount } from '../../dist/core/agent/vorschlagPin.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { company, moveStockAccount, must } from './run-baseline-helpers.mjs';


for (const how of ['the setting', 'inventoryAccountId']) {
  test(`F1: the first run on the bank account by mistake (${how}), taken back, then on 1200: the bank keeps its balance`, () => {
    const b = company();
    b.manual('1020', '2800', 5000000, '2026-01-02', 'Kapital');
    b.receive(100, 1000, '2026-01-05');
    if (how === 'the setting') moveStockAccount(b, '1020');
    b.unrun(b.run('2026-01-31', how === 'the setting' ? {} : { inventoryAccountId: b.acc('1020') }));
    if (how === 'the setting') moveStockAccount(b, '1200');
    // Since 24.12.2026: the book has had two stock accounts, so TILL books nothing at all (docs/specs/critic/run-baseline-v4.md).
    assert.equal(b.tryDraft('2026-01-31').error, 'several_stock_accounts');
    assert.deepEqual({ bank: b.ledger(undefined, '1020'), stock: b.ledger() }, { bank: 5000000, stock: 0 });
  });
}

/** Goods 1'000.00, January run; the same goods entered by hand on 15.02. (1'000.00); the February run is told "beside", wrongly. */
function wrongAnswer() {
  const b = company();
  b.receive(100, 1000, '2026-01-05');
  const january = b.run('2026-01-31');
  const entryId = b.manual('1200', '2800', 100000, '2026-02-15', 'Eröffnung, spät');
  const february = b.run('2026-02-28', { stockEntries: [{ entryId, counts: false }] });
  assert.equal(b.ledger(), 200000);
  return { ...b, january, february, entryId };
}
test('F2 control: only February taken back: asked again', () => {
  const b = wrongAnswer();
  b.unrun(b.february);
  assert.equal(b.tryDraft('2026-02-28').error, 'stock_entries_open');
});
test('F2: February and January taken back and run again in order: February asks again', () => {
  const b = wrongAnswer();
  b.unrun(b.february);
  b.unrun(b.january);
  b.run('2026-01-31');
  const d = b.tryDraft('2026-02-28');
  assert.equal(d.error, 'stock_entries_open', `not asked: delta ${d.run?.deltaRappen}, parts ${JSON.stringify(d.run?.changeParts)}, account ${b.ledger()}, stock ${b.stock()}`);
});
test('F2: February taken back, any other run posted, then February: asks again', () => {
  const b = wrongAnswer();
  b.outOfOrder();
  b.unrun(b.february);
  b.run('2026-01-20');
  assert.equal(b.tryDraft('2026-02-28').error, 'stock_entries_open');
});
test('F2: two runs that booked nothing, the second taken back: its word goes with it', () => {
  const b = company();
  b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-01-05');
  const entryId = b.manual('1200', '2800', 50000, '2026-02-15');
  assert.equal(b.run('2026-01-31').deltaRappen, 0);
  const february = b.run('2026-02-28', { stockEntries: [{ entryId, counts: false }] });
  assert.equal(february.deltaRappen, 0);
  b.unrun(february);
  assert.equal(b.tryDraft('2026-02-28').error, 'stock_entries_open');
});
test('F2, the way around: the entry reversed and entered again is asked about', () => {
  const b = wrongAnswer();
  b.unrun(b.february); b.unrun(b.january); b.run('2026-01-31');
  must(reverseEntry(b.ctx, { entryId: b.entryId, date: '2026-02-15', idempotencyKey: b.key() }));
  b.manual('1200', '2800', 100000, '2026-02-15');
  assert.equal(b.tryDraft('2026-02-28').error, 'stock_entries_open');
});

test('F3: the draft and the approval card say that an entry was declared beside the stock', () => {
  const b = company();
  b.receive(100, 1000, '2026-01-05');
  b.unrun(b.run('2026-01-31'));
  const entryId = b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  const { run } = must(b.tryDraft('2026-01-31', { stockEntries: [{ entryId, counts: false }] }));
  const payload = { runId: run.id };
  const card = withLiveAmount(b.ctx, 'inventory_valuation_post', payload, pinFor(b.ctx, 'inventory_valuation_post', payload).figures);
  assert.equal(run.deltaRappen, 100000);
  assert.ok(JSON.stringify(run).includes(entryId), 'the draft names the entry');
  assert.ok((card.amountParts ?? []).length > 0, `the card names it: ${JSON.stringify(card)}`);
});
