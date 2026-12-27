// J06 + I03: freight booked between two valuation runs reaches the ledger ONCE. The voucher books it (Dr stock, Cr
// clearing), so the next run books only what is left. Before this the next run booked it again: stock 1'450.00, ledger
// 1'900.00, and the hard check of the period failed for good. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { poSend, poUpsert } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort, postEntry } from '../../dist/core/ledger/index.js';
import { postEventInternalChecked } from '../../dist/core/ledger/postingRules/door.js';
import { valuationReport } from '../../dist/core/stock/index.js';
import {
  inventoryEnsureDefaultLocation,
  inventoryMove,
  inventoryReconciliationCheck,
  inventoryValuationCreate,
  inventoryValuationMethodSetEnabled,
  inventoryValuationPost,
  inventoryValuationReverse,
  inventoryValuationSetItemMethod,
} from '../../dist/core/inventory/index.js';
import {
  goodsReceiptCreate,
  goodsReceiptGet,
  goodsReceiptPost,
  goodsReceiptUpsertLines,
  landedCostAllocateConfirm,
  landedCostReverse,
  landedCostVoucherCreate,
} from '../../dist/core/procurement/index.js';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

/** 100 pieces at 10.00 received on 05.10.2026 under `method`, one clock instant for every act. */
function book(method = 'weighted_average', deps = undefined) {
  const clock = deps?.clock ?? fixedClock('2026-12-20T00:00:00.000Z');
  const ids = deps?.ids ?? sequenceIdGen();
  const store = deps?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Muster AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  let n = 0;
  const key = () => `k${(n += 1)}`;
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx)).location.id;
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant', idempotencyKey: key() })).contact.id;
  const itemId = must(createItem(ctx, { name: 'Ware', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: key() })).item.id;
  if (method === 'standard_cost') must(inventoryValuationMethodSetEnabled(ctx, { method, enabled: true, idempotencyKey: key() }));
  if (method !== 'weighted_average') {
    must(inventoryValuationSetItemMethod(ctx, { itemId, method, effectiveFrom: '2026-01-01', ...(method === 'standard_cost' ? { standardCostMinor: 1000 } : {}), idempotencyKey: key() }));
  }
  const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId, qty: 100, unitPriceRappen: 1000 }], idempotencyKey: key() }));
  must(poSend(ctx, { poId: po.poId, idempotencyKey: key() }));
  const poLineId = store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(workspaceId, po.poId).id;
  // Two deliveries of 50: a receipt line carries freight once, so a second freight needs goods of its own.
  const grLineIds = [50, 50].map((qty) => {
    const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: '2026-10-05', defaultLocationId: locationId, idempotencyKey: key() })).goodsReceipt;
    must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: key() }));
    must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: key() }));
    return must(goodsReceiptGet(ctx, { grId: gr.id })).goodsReceipt.lines[0].id;
  });

  const draft = (asOf) => must(inventoryValuationCreate(ctx, { asOf, idempotencyKey: key() })).run;
  return {
    deps: { store, clock, ids },
    grLineIds,
    ctx,
    draft,
    run: (asOf) => must(inventoryValuationPost(ctx, { runId: draft(asOf).id, idempotencyKey: key() })).run,
    unrun: (run) => must(inventoryValuationReverse(ctx, { runId: run.id, idempotencyKey: key() })),
    /** A run as every version before this repair posted it: the value less the value of the run before. */
    oldRun: (asOf, deltaRappen) => {
      const run = draft(asOf);
      const lines = [{ account: acc('1200'), debit: deltaRappen }, { account: acc('4200'), credit: deltaRappen }];
      const entry = must(postEventInternalChecked(ctx, 'inventory valuation posted', { date: asOf, source: 'inventory_valuation', lines, idempotencyKey: key() }, 'inventory_valuation_post_internal'));
      store.db
        .prepare("UPDATE inventory_valuation_run SET status = 'posted', delta_rappen = ?, journal_entry_id = ?, posted_at = ? WHERE id = ?")
        .run(deltaRappen, entry.entryId, clock.now(), run.id);
    },
    sell: (qty, date) => must(inventoryMove(ctx, { itemId, locationId, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: key() })),
    freight: (amountMinor, effectiveDate, targetGrLineIds = grLineIds) => {
      const voucher = must(landedCostVoucherCreate(ctx, {
        costLines: [{ componentType: 'freight', amountMinor }], targetGrLineIds, effectiveDate, allocationMethod: 'by_value',
        inventoryAccountId: acc('1200'), clearingAccountId: acc('2300'), varianceAccountId: acc('4000'), idempotencyKey: key(),
      })).voucher;
      must(landedCostAllocateConfirm(ctx, { voucherId: voucher.id, idempotencyKey: key() }));
      return voucher.id;
    },
    unfreight: (voucherId) => must(landedCostReverse(ctx, { voucherId, idempotencyKey: key() })),
    manual: (debit, credit, amount, date) =>
      must(postEntry(ctx, { date, source: 'manual', lines: [{ account: acc(debit), debit: amount }, { account: acc(credit), credit: amount }], idempotencyKey: key() })),
    ledger: (asOf, number = '1200') =>
      store.db
        .prepare(
          `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
            WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
        )
        .get(workspaceId, acc(number), asOf).n,
    check: (period) => inventoryReconciliationCheck(ctx, { period }),
    report: (asOf) => must(valuationReport(ctx, { asOf })),
  };
}

for (const [method, stock, sold] of [['weighted_average', 145000, 87000], ['fifo', 145000, 87000], ['standard_cost', 100000, 60000]]) {
  test(`${method}: freight between two runs is on the ledger once, all goods there and 40 of 100 sold`, () => {
    for (const [qty, value] of [[0, stock], [40, sold]]) {
      const b = book(method);
      b.run('2026-10-31');
      if (qty > 0) b.sell(qty, '2026-11-10');
      b.freight(45000, '2026-11-15');
      const draft = b.draft('2026-11-30');
      assert.equal(draft.totalValueRappen, value);
      assert.equal(draft.deltaRappen, qty === 0 ? 0 : -40000, 'the change is the goods sold at the value of the run before, never the freight');
      b.run('2026-11-30');
      assert.equal(b.ledger('2026-11-30'), value);
      assert.equal(must(b.check('2026-11')).status, 'balanced');
      assert.equal(b.run('2026-12-31').deltaRappen, 0, 'and it stays there');
      assert.equal(b.ledger('2026-12-31'), value);
    }
  });
}

test('freight before the first run, after a cut-off, and taken back after a run', () => {
  const first = book();
  first.freight(45000, '2026-10-20');
  assert.equal(first.run('2026-10-31').deltaRappen, 100000, 'the first run measures against the ledger, which holds the freight');
  assert.equal(first.ledger('2026-10-31'), 145000);

  const later = book();
  later.freight(45000, '2026-11-15');
  later.run('2026-10-31');
  assert.equal(later.ledger('2026-10-31'), 100000, 'freight dated after the cut-off is in neither figure');
  assert.equal(later.run('2026-11-30').deltaRappen, 0);
  assert.equal(later.ledger('2026-11-30'), 145000);

  const back = book();
  back.run('2026-10-31');
  const voucher = back.freight(45000, '2026-11-15');
  back.run('2026-11-30');
  back.unfreight(voucher);
  assert.equal(back.run('2026-12-31').deltaRappen, 0, 'the reversal took its own amount off');
  assert.equal(back.ledger('2026-12-31'), 100000);
});

test('a run taken back leaves the freight counted once', () => {
  const b = book();
  b.run('2026-10-31');
  b.freight(45000, '2026-11-15');
  b.sell(40, '2026-11-20');
  b.unrun(b.run('2026-11-30'));
  b.run('2026-11-30');
  assert.equal(b.ledger('2026-11-30'), 87000);
});

test('a book an older version booked twice: the next run takes the second freight off', () => {
  const b = book();
  b.run('2026-10-31');
  b.freight(45000, '2026-11-15', b.grLineIds.slice(0, 1));
  b.oldRun('2026-11-30', 45000);
  assert.equal(b.ledger('2026-11-30'), 190000, 'the fault: 1450.00 of stock, 1900.00 on the ledger');
  assert.equal(b.report('2026-12-31').unpostedDeltaMinor, -45000, 'the stock report names what the next run books');
  b.freight(10000, '2026-12-05', b.grLineIds.slice(1));
  assert.equal(b.run('2026-12-31').deltaRappen, -45000);
  assert.equal(b.ledger('2026-12-31'), 155000);
  assert.equal(must(b.check('2026-12')).status, 'balanced');
  assert.equal(b.run('2026-12-31').deltaRappen, 0, 'once');
});

test('a second freight already taken off by hand, or a stray entry beside it, is never guessed at', () => {
  const fixed = book();
  fixed.run('2026-10-31');
  fixed.freight(45000, '2026-11-15');
  fixed.oldRun('2026-11-30', 45000);
  const { entryId } = fixed.manual('4200', '1200', 45000, '2026-12-10');
  // J06 §12: the book is asked whether the entry was the correction, on either day, instead of guessing from the balance.
  const counted = { stockEntries: [{ entryId, counts: true }] };
  for (const day of ['2026-11-30', '2026-12-31']) assert.equal(inventoryValuationCreate(fixed.ctx, { asOf: day, idempotencyKey: `ask-${day}` }).error, 'stock_entries_open');
  const draft = must(inventoryValuationCreate(fixed.ctx, { asOf: '2026-12-31', idempotencyKey: 'said', ...counted })).run;
  assert.equal(must(inventoryValuationPost(fixed.ctx, { runId: draft.id, idempotencyKey: 'said-p' })).run.deltaRappen, 0);
  assert.equal(fixed.ledger('2026-12-31'), 145000);

  const stray = book();
  stray.run('2026-10-31');
  stray.freight(45000, '2026-11-15');
  const other = stray.manual('1200', '2000', 7000, '2026-11-20');
  assert.equal(inventoryValuationCreate(stray.ctx, { asOf: '2026-11-30', idempotencyKey: 'ask' }).error, 'stock_entries_open');
  const beside = must(inventoryValuationCreate(stray.ctx, { asOf: '2026-11-30', stockEntries: [{ entryId: other.entryId, counts: false }], idempotencyKey: 'beside' })).run;
  assert.equal(must(inventoryValuationPost(stray.ctx, { runId: beside.id, idempotencyKey: 'beside-p' })).run.deltaRappen, 0);
  assert.equal(stray.check('2026-11').error, 'reconciliation_drift', 'the stray 70.00 stays visible');
  assert.equal(stray.ledger('2026-11-30'), 152000);
});

test('the stock report names the freight as posted, and freight of another workspace never counts', () => {
  const b = book();
  b.run('2026-10-31');
  b.freight(45000, '2026-11-15');
  const report = b.report('2026-11-30');
  assert.equal(report.postedValueMinor, 145000);
  assert.equal(report.unpostedDeltaMinor, 0);

  const other = book('weighted_average', b.deps);
  other.run('2026-10-31');
  other.sell(40, '2026-11-20');
  assert.equal(other.run('2026-11-30').deltaRappen, -40000);
  assert.equal(b.run('2026-11-30').deltaRappen, 0);
});
