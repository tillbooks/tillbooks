// J06 §12: the four §H-TENANT filters a critic could drop without a red test (round 5, 23.12.2026), and three sentences
// nothing held. The other company's runs stand on the same file. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { inventoryValuationCreate, inventoryValuationGet, inventoryValuationList, inventoryValuationPost, inventoryValuationReverse } from '../../dist/core/inventory/index.js';
import { inventoryValuationStatus } from '../../dist/core/inventory/agent.js';
import { purchaseAccountProblem } from '../../dist/core/purchase/purchaseAccounts.js';
import { valuationReport } from '../../dist/core/stock/valuation.js';
import { END, company, must, started } from './run-baseline-helpers.mjs';

const status = (b, more = {}) => must(inventoryValuationStatus(b.ctx, { as_of: END, ...more }));

test('§H-TENANT: a run another company posted at the period end is not the missing run of this one', () => {
  const b = company();
  b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-01-05');
  const other = company({ shared: b.shared });
  other.receive(10, 1000, '2026-01-05');
  other.run('2026-01-31');
  assert.equal(other.check('2026-01').status, 'balanced');
  assert.equal(b.check('2026-01').error, 'valuation_missing');
});

test('§H-TENANT: older runs of another company do not make this one ask about entries of a later day', () => {
  const b = started();
  const now = b.manual('1200', '2800', 5000, '2026-12-10', 'Einkauf');
  b.manual('1200', '2800', 7000, '2026-12-20', 'Später');
  const other = company({ shared: b.shared });
  other.receive(10, 1000, '2026-01-05');
  other.oldRun('2026-01-31');
  const words = { stockEntries: [{ entryId: now, counts: true }] };
  assert.equal(must(b.tryDraft('2026-12-15', words)).run.deltaRappen, -5000);
  b.oldRun('2026-11-30');
  assert.equal(b.tryDraft('2026-12-15', words).error, 'stock_entries_open', 'an older run of its own does');
});

test('§H-TENANT: the stock report names the method of its own last run', () => {
  const b = company();
  b.receive(100, 1000, '2026-01-05');
  const other = company({ shared: b.shared, method: 'fifo' });
  other.receive(10, 1000, '2026-01-05');
  other.run('2026-01-31');
  const said = () => { const r = must(valuationReport(b.ctx, { asOf: END, method: 'weighted_avg' })); return [r.priorMethod, r.methodChanged]; };
  assert.deepEqual(said(), [null, false], 'this company has no run yet');
  b.run('2026-01-31');
  other.run('2026-02-28', { method: 'fifo' });
  assert.deepEqual(said(), ['weighted_average', false]);
});

test('§H-TENANT: a run of another company does not close the stock account to purchases of this one', () => {
  const b = company();
  const other = started({ shared: b.shared });
  assert.equal(purchaseAccountProblem(other.ctx, other.acc('1200'), true)?.reason, 'purchase_account_is_inventory');
  assert.notEqual(purchaseAccountProblem(b.ctx, b.acc('1200'), true)?.reason, 'purchase_account_is_inventory');
});

test('before the first run nothing drifts: what stands on the account is that run\'s to take over', () => {
  const b = company();
  b.manual('1200', '2800', 30000, '2026-01-01', 'Eröffnung');
  b.receive(100, 1000, '2026-01-05');
  const s = status(b);
  assert.deepEqual([s.status, s.drift_rappen, s.drift_pct, s.next_run_rappen], ['never_posted', 0, null, 70000]);
});

test('the status asked for under another method values the goods by it', () => {
  const b = company();
  b.receive(10, 1000, '2026-01-05');
  b.receive(10, 2000, '2026-01-06');
  b.sell(10, '2026-01-07');
  const by = (method) => { const s = status(b, { method }); return [s.method, s.current_value_rappen]; };
  assert.deepEqual([by('weighted_average'), by('fifo')], [['weighted_average', 15000], ['fifo', 20000]]);
});

test('§H-TENANT: a run of another company is not found, not listed, not posted and not taken back', () => {
  const b = started();
  const other = company({ shared: b.shared });
  other.receive(10, 1000, '2026-01-05');
  const theirs = other.run('2026-01-31');
  const waiting = other.draft('2026-02-28');
  const before = other.ledger();
  assert.equal(inventoryValuationGet(b.ctx, { runId: theirs.id }).error, 'not_found');
  assert.equal(inventoryValuationPost(b.ctx, { runId: waiting.id, idempotencyKey: b.key() }).error, 'not_found');
  assert.equal(inventoryValuationReverse(b.ctx, { runId: theirs.id, idempotencyKey: b.key() }).error, 'not_found');
  assert.deepEqual(must(inventoryValuationList(b.ctx, {})).items.map((r) => r.id), [b.first.id]);
  assert.deepEqual(must(inventoryValuationList(other.ctx, {})).items.map((r) => r.id).sort(), [theirs.id, waiting.id].sort());
  assert.equal(other.ledger(), before);
});

test('§H-TENANT: a run cannot be drawn up on an account of another company', () => {
  const b = started();
  const other = company({ shared: b.shared });
  for (const [field, number] of [['inventoryAccountId', '1200'], ['changeAccountId', '4200']]) {
    const r = inventoryValuationCreate(b.ctx, { asOf: END, [field]: other.acc(number), idempotencyKey: b.key() });
    assert.deepEqual([r.error, r.field], ['invalid_reference', field]);
  }
});

test('what a posted run kept, its account, its reasons and its place among the others, cannot be changed', () => {
  const b = started();
  for (const change of ["control_account_id = 'x'", "change_parts_json = '[1]'", 'posted_seq = 99']) {
    assert.throws(() => b.db.prepare(`UPDATE inventory_valuation_run SET ${change} WHERE id = ?`).run(b.first.id), /immutable/, change);
  }
});
