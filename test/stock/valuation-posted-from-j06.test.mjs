// Lager round 3, MAJOR 2 (25.11.2026): `stock_valuation_report` reads the POSTED figure and the prior method from
// the last POSTED J06 valuation run, not from D01's `stock_valuation_run`, which is report-only and never posts.
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem } from '../sales/so-w0-support.mjs';
import { recordStockMove, valuationReport, runValuation } from '../../dist/core/stock/index.js';
import { inventoryValuationCreate, inventoryValuationPost } from '../../dist/core/inventory/reconciliation.js';
import { postEntry } from '../../dist/core/ledger/index.js';

const AS = '2026-12-31';

function receive(w, s) {
  for (const [q, c, k] of [[10, 1000, 'p1'], [10, 3000, 'p2']]) {
    const r = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: q, reason: 'receipt', unitCostMinor: c, movedAt: '2026-03-01', idempotencyKey: k });
    assert.ok(r.ok, JSON.stringify(r));
  }
}

test('posted equals the last posted J06 run (40000), the unposted delta is 0', () => {
  const w = book();
  const s = stockItem(w, 0);
  receive(w, s);
  const c = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'j1' });
  assert.ok(c.ok, JSON.stringify(c));
  const runId = c.run?.runId ?? c.run?.id;
  const p = inventoryValuationPost(w.ctx, { runId, idempotencyKey: 'j2' });
  assert.ok(p.ok, JSON.stringify(p));
  const rep = valuationReport(w.ctx, { asOf: AS });
  assert.ok(rep.ok, JSON.stringify(rep));
  assert.equal(rep.totalValueMinor, 40000);
  assert.equal(rep.postedValueMinor, 40000);
  assert.equal(rep.unpostedDeltaMinor, 0);
  assert.equal(rep.methodChanged, false);
  // A D01 run is report-only: it neither posts nor becomes the posted figure.
  const d = runValuation(w.ctx, { method: 'fifo', asOf: AS, idempotencyKey: 'd1' });
  assert.ok(d.ok, JSON.stringify(d));
  const again = valuationReport(w.ctx, { asOf: AS });
  assert.equal(again.postedValueMinor, 40000);
});

test('a what-if under another method than the posted run sets methodChanged; the same method does not', () => {
  const w = book();
  const s = stockItem(w, 0);
  receive(w, s);
  const c = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'j1' });
  assert.ok(inventoryValuationPost(w.ctx, { runId: c.run?.runId ?? c.run?.id, idempotencyKey: 'j2' }).ok);
  const fifo = valuationReport(w.ctx, { asOf: AS, method: 'fifo' });
  assert.ok(fifo.ok, JSON.stringify(fifo));
  assert.equal(fifo.methodChanged, true);
  const wa = valuationReport(w.ctx, { asOf: AS, method: 'weighted_avg' });
  assert.equal(wa.methodChanged, false);
});

test('without a posted J06 run nothing is posted: postedValueMinor 0, the whole figure unposted', () => {
  const w = book();
  const s = stockItem(w, 0);
  receive(w, s);
  const d = runValuation(w.ctx, { method: 'weighted_avg', asOf: AS, idempotencyKey: 'd1' });
  assert.ok(d.ok, JSON.stringify(d));
  const rep = valuationReport(w.ctx, { asOf: AS });
  assert.equal(rep.postedValueMinor, 0);
  assert.equal(rep.unpostedDeltaMinor, 40000);
});

// Round 4 MAJOR (critic r4, probe-norun): with no posted J06 run, J06's baseline is the control account's GL
// balance (`baselineForAccount`), so a migrated book whose opening balance sits on 1200 is not "all unposted".
test('no J06 run: posted is the GL balance of the control account, the same baseline J06 posts against', () => {
  const w = book();
  const s = stockItem(w, 10); // 10 at 2000 = 20000
  const acc = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, n)?.id;
  const pe = postEntry(w.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: acc('1200'), debit: 20000 }, { account: acc('2800') ?? acc('1000'), credit: 20000 }], idempotencyKey: 'ob' });
  assert.ok(pe.ok, JSON.stringify(pe));
  const rep = valuationReport(w.ctx, { asOf: AS });
  assert.equal(rep.totalValueMinor, 20000);
  assert.equal(rep.postedValueMinor, 20000);
  assert.equal(rep.unpostedDeltaMinor, 0);
  // Round 5: a DRAFT's delta is always 0 (reconciliation.ts writeDraftRun), so the comparison is with the POSTED
  // run's delta, the journal J06 actually books against the GL baseline.
  const draft = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'd' });
  assert.ok(draft.ok, JSON.stringify(draft));
  const posted = inventoryValuationPost(w.ctx, { runId: draft.run?.runId ?? draft.run?.id, idempotencyKey: 'p' });
  assert.ok(posted.ok, JSON.stringify(posted));
  const delta = posted.run?.deltaRappen ?? posted.deltaRappen;
  assert.equal(typeof delta, 'number', JSON.stringify(posted));
  assert.equal(delta, rep.unpostedDeltaMinor, 'the D01 report and the posted J06 run agree on what was unposted');
});

test('no J06 run with stock above the opening: the unposted part is exactly what J06 then posts', () => {
  const w = book();
  const s = stockItem(w, 10); // 10 at 2000 = 20000
  const acc = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, n)?.id;
  assert.ok(postEntry(w.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: acc('1200'), debit: 15000 }, { account: acc('2800') ?? acc('1000'), credit: 15000 }], idempotencyKey: 'ob' }).ok);
  const rep = valuationReport(w.ctx, { asOf: AS });
  assert.equal(rep.postedValueMinor, 15000);
  assert.equal(rep.unpostedDeltaMinor, 5000);
  const draft = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'd' });
  const posted = inventoryValuationPost(w.ctx, { runId: draft.run?.runId ?? draft.run?.id, idempotencyKey: 'p' });
  assert.ok(posted.ok, JSON.stringify(posted));
  assert.equal(posted.run?.deltaRappen ?? posted.deltaRappen, 5000);
  assert.ok(s.itemId);
});

test('the posted run is read as of the report date: a run dated after asOf is not posted yet, the GL then is', () => {
  const w = book();
  const s = stockItem(w, 0);
  receive(w, s); // 40000 on 01.03
  // Round 5: an opening balance on 1200 makes the GL as of mid-year non-zero (25000), so neither a zero baseline
  // nor the year-end run (40000) can pass for it.
  const acc = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, n)?.id;
  assert.ok(postEntry(w.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: acc('1200'), debit: 25000 }, { account: acc('2800') ?? acc('1000'), credit: 25000 }], idempotencyKey: 'ob' }).ok);
  const c = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'j1' });
  assert.ok(inventoryValuationPost(w.ctx, { runId: c.run?.runId ?? c.run?.id, idempotencyKey: 'j2' }).ok);
  assert.equal(valuationReport(w.ctx, { asOf: AS }).postedValueMinor, 40000);
  const mid = valuationReport(w.ctx, { asOf: '2026-06-30' });
  assert.equal(mid.postedValueMinor, 25000);
  assert.equal(mid.unpostedDeltaMinor, 15000);
});

// Round 5 MINOR (D172): the control account is the setting `inventory.control_account` (default 1200); the GL
// fallback and J06's posting both read it.
test('inventory.control_account names the account J06 posts to and whose GL balance is the posted figure', () => {
  const w = book();
  const s = stockItem(w, 10); // 20000
  const other = '1210';
  w.must('create_account', { number: other, name: 'Vorräte Rohmaterial', type: 'asset', idempotencyKey: w.key('acc') });
  const acc = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, n)?.id;
  assert.ok(postEntry(w.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: acc(other), debit: 12000 }, { account: acc('2800') ?? acc('1000'), credit: 12000 }], idempotencyKey: 'ob' }).ok);
  // Default 1200 holds nothing: the whole figure is unposted.
  assert.equal(valuationReport(w.ctx, { asOf: AS }).postedValueMinor, 0);
  w.must('settings_set', { key: 'inventory.control_account', value: other, idempotencyKey: w.key('ica') });
  const rep = valuationReport(w.ctx, { asOf: AS });
  assert.equal(rep.postedValueMinor, 12000);
  assert.equal(rep.unpostedDeltaMinor, 8000);
  const draft = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: 'd' });
  assert.ok(draft.ok, JSON.stringify(draft));
  const posted = inventoryValuationPost(w.ctx, { runId: draft.run?.runId ?? draft.run?.id, idempotencyKey: 'p' });
  assert.ok(posted.ok, JSON.stringify(posted));
  assert.equal(posted.run?.deltaRappen ?? posted.deltaRappen, 8000);
  const onOther = w.store.db
    .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?')
    .get(w.workspaceId, acc(other)).v;
  assert.equal(onOther, 20000, 'J06 brought the named account to the stock value');
  assert.ok(s.itemId);
});
