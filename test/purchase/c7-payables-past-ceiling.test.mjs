// @ts-nocheck
/**
 * C7 (beta readiness audit): the open payables figure past the list ceiling.
 *
 * `listVendorBills` returns at most VENDOR_BILL_LIST_CEILING rows, newest first. Its totals summed only
 * those rows, so in a book with more than 1000 bills the oldest, most overdue open bill dropped out of
 * the Kreditoren header, its aging line, the Übersicht tile, the aging per supplier and the payable
 * list, silently. The ceiling now bounds the ROWS only; every figure is the whole book's.
 *
 * The truth is measured the long way round: the posted balance of 2000 Kreditoren straight off
 * `journal_line` (`payablesBalance`), sharing no helper with the read model. Synthetic by construction.
 * Fixture clock 2026-07-19.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance } from './support.mjs';
import { recordExpense, listVendorBills, vendorAging, VENDOR_BILL_LIST_CEILING } from '../../dist/core/purchase/index.js';
import { listPayableOpenItems, countPayableOpenItems } from '../../dist/core/banking/index.js';
import { dashboardTile } from '../../dist/core/dashboards/index.js';

const RECENT_GROSS = 1081; // CHF 10.81 each
const OLD_GROSS = 54050; // CHF 540.50, the one that used to vanish

function bookPastTheCeiling() {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Beispiel Papier AG', 'c7-v');
  // The oldest bill: open, months overdue, and the 1001st row in the list's newest-first order.
  const old = recordExpense(
    t.ctx,
    billInput(t, vendor, { billDate: '2026-03-02', dueDate: '2026-03-31', amountMinor: OLD_GROSS, vendorReference: 'C7-OLD', idempotencyKey: 'c7-old' }),
  );
  assert.equal(old.ok, true, JSON.stringify(old));
  for (let i = 0; i < VENDOR_BILL_LIST_CEILING; i += 1) {
    const r = recordExpense(
      t.ctx,
      billInput(t, vendor, { amountMinor: RECENT_GROSS, vendorReference: `C7-${i}`, idempotencyKey: `c7-${i}` }),
    );
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return { t, vendor, oldId: old.vendorBillId };
}

test('C7: every open payables figure counts the bills past the 1000-row ceiling', () => {
  const { t, oldId } = bookPastTheCeiling();
  const truth = payablesBalance(t.store, t.workspaceId);
  assert.equal(truth, OLD_GROSS + VENDOR_BILL_LIST_CEILING * RECENT_GROSS, 'the ledger holds every bill');

  // The Kreditoren list: the rows are cut (and say so), the figures are not.
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.truncated, true);
  assert.equal(list.bills.length, VENDOR_BILL_LIST_CEILING);
  assert.equal(list.bills.some((b) => b.id === oldId), false, 'the oldest bill is past the ceiling');
  assert.equal(list.baseTotalOpenMinor, truth, 'the header total lost the bill past the ceiling');
  assert.equal(list.baseTotalOpenMinor, list.workspaceBaseTotalOpenMinor, 'the header and the reconciliation disagree');
  assert.equal(list.reconciled, true);
  assert.equal(list.baseOverdueMinor, OLD_GROSS, 'the overdue part lost the oldest, most overdue bill');
  assert.equal(list.notDueMinor, VENDOR_BILL_LIST_CEILING * RECENT_GROSS);
  assert.equal(Object.values(list.bucketTotals).reduce((n, v) => n + v, 0), truth, 'the aging line does not add up to the total');

  // The Übersicht tile reads the same figure.
  const tile = dashboardTile(t.ctx, { tile: 'ap_aging', from: '2026-07-01', to: '2026-07-19' });
  assert.equal(tile.ok, true, JSON.stringify(tile));
  assert.equal(tile.tile.valueRappen, truth, 'the Übersicht tile lost the bill past the ceiling');
  assert.equal(tile.tile.detail.overdueMinor, OLD_GROSS);

  // The aging per supplier, and the payable list and its count.
  const aging = vendorAging(t.ctx, {});
  assert.equal(aging.ok, true, JSON.stringify(aging));
  assert.equal(aging.totalMinor, truth, 'the aging per supplier lost the bill past the ceiling');
  const payable = listPayableOpenItems(t.ctx, {});
  assert.equal(payable.ok, true, JSON.stringify(payable));
  assert.equal(payable.total, VENDOR_BILL_LIST_CEILING + 1);
  assert.equal(payable.items.some((i) => i.billId === oldId), true, 'the most overdue bill is missing from the payment proposal');
  assert.equal(countPayableOpenItems(t.ctx).n, VENDOR_BILL_LIST_CEILING + 1);
});

test('C7: a derived filter runs before the ceiling, so it finds the bill past it', () => {
  const { t, oldId } = bookPastTheCeiling();
  const unpaid = listVendorBills(t.ctx, { settlementStatus: 'unpaid' });
  assert.equal(unpaid.ok, true, JSON.stringify(unpaid));
  assert.equal(unpaid.truncated, true);
  assert.equal(unpaid.baseTotalOpenMinor, payablesBalance(t.store, t.workspaceId));
  const old = listVendorBills(t.ctx, { to: '2026-03-31' });
  assert.deepEqual(old.bills.map((b) => b.id), [oldId]);
  assert.equal(old.truncated, false);
  assert.equal(old.baseTotalOpenMinor, OLD_GROSS);
});
