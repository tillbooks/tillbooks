/**
 * D286 (op-tie-date): the supplier open-items control and the parallel run count only bills dated on
 * or before their Stichtag. A bill dated after the Stichtag made the AP tie-out falsely red (or
 * falsely green when it offset a real gap), and it entered a parallel-run period it does not belong to.
 *
 * Synthetic by construction: invented vendors, invented amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from '../payments/support.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { setOpeningBalances } from '../../dist/core/ledger/index.js';
import {
  createPlan,
  importOpenItems,
  previewOpenItems,
  projectCreate,
  declareParallelFigures,
  runParallelCheckVerb,
} from '../../dist/core/migration/index.js';
import { createVendorBill, postVendorBill, voidVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';

const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

function expenseAccountId(store, workspaceId) {
  return store.db
    .prepare("SELECT id FROM account WHERE workspace_id = ? AND type = 'expense' AND number NOT IN ('1170','1171') ORDER BY number LIMIT 1")
    .get(workspaceId).id;
}

/** A native posted bill without VAT, dated `billDate`, worth `amountMinor`. */
function postedBill(t, vendorId, expense, billDate, amountMinor, key) {
  const created = must(
    createVendorBill(t.ctx, { vendorId, billDate, amountMinor, taxCode: 'none', expenseAccountId: expense, idempotencyKey: key }),
    'createVendorBill',
  );
  const id = created.vendorBill?.id ?? created.vendorBillId ?? created.bill?.id;
  must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `${key}-post` }), 'postVendorBill');
  return id;
}

test('the AP control ignores a bill dated after the Stichtag (stays green)', () => {
  const t = setup(); // book today 2026-07-19
  const plan = must(createPlan(t.ctx, { sourceSystem: 'csv', cutoverDate: '2026-06-30', idempotencyKey: 'plan' }), 'plan');
  must(
    setOpeningBalances(t.ctx, {
      asOf: '2026-01-01',
      lines: [
        { account: '2000', creditMinor: 54000 },
        { account: '2800', debitMinor: 54000 },
      ],
      idempotencyKey: 'opening',
    }),
    'opening',
  );
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Holzwerk Muster AG', idempotencyKey: 'v' }), 'vendor').contact.id;
  const expense = expenseAccountId(t.store, t.workspaceId);
  // Posted in TILL after the Stichtag: it belongs to July, not to the migrated position.
  postedBill(t, vendor, expense, '2026-07-10', 12500, 'july');

  const res = must(
    importOpenItems(t.ctx, {
      planId: plan.planId,
      side: 'ap',
      rows: [
        {
          vendorId: vendor,
          number: 'ALT-7',
          billDate: '2026-06-12',
          dueDate: '2026-07-12',
          currency: 'CHF',
          netMinor: 54000,
          taxAmountMinor: 0,
          grossMinor: 54000,
          taxCode: null,
          expenseAccountId: expense,
        },
      ],
      idempotencyKey: 'imp',
    }),
    'import',
  );
  assert.equal(res.control.kind, 'ap_control');
  assert.equal(res.control.migratedOpenMinor, 54000, 'the July bill is not part of the Stichtag position');
  assert.equal(res.control.differenceMinor, 0);
  assert.equal(res.control.status, 'passed');
});

test('the parallel run counts the bills open at the period end: none dated later, a later payment changes nothing', () => {
  const t = setup(); // book today 2026-07-19
  const projectId = must(
    projectCreate(t.ctx, { sourceSystem: 'abacus', cutoverDate: '2026-09-30', mwstMethod: 'effektiv', idempotencyKey: 'proj' }),
    'project',
  ).projectId;
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Druckerei Beispiel GmbH', idempotencyKey: 'v' }), 'vendor').contact.id;
  const expense = expenseAccountId(t.store, t.workspaceId);
  const june = postedBill(t, vendor, expense, '2026-06-20', 30000, 'june');
  postedBill(t, vendor, expense, '2026-07-05', 7000, 'july');
  // A bill voided before the period end was not open on 30.06 (critic r2).
  const voided = postedBill(t, vendor, expense, '2026-06-22', 9000, 'voided');
  must(voidVendorBill(t.ctx, { vendorBillId: voided, date: '2026-06-28', idempotencyKey: 'void-june' }), 'void');
  // Critic r1: paid after the period end, the June bill was still open on 30.06 and counts in Q2.
  const bank = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(t.workspaceId).id;
  must(
    recordPayment(t.ctx, {
      direction: 'outgoing',
      date: '2026-07-10',
      amountMinor: 30000,
      currency: 'CHF',
      bankAccountId: bank,
      counterpartyKind: 'supplier',
      counterpartyId: vendor,
      allocations: [{ vendorBillId: june, amountMinor: 30000 }],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: 'pay-june',
    }),
    'pay june',
  );

  must(
    declareParallelFigures(t.ctx, {
      projectId,
      period: '2026-Q2',
      figures: [
        { kind: 'open_items_ap', ref: 'total', declaredRappen: 30000 },
        { kind: 'open_items_ap', ref: 'count', declaredRappen: 1 },
      ],
      idempotencyKey: 'decl',
    }),
    'declare',
  );
  const checked = must(runParallelCheckVerb(t.ctx, { projectId, period: '2026-Q2', idempotencyKey: 'chk' }), 'check');
  const total = checked.figures.find((f) => f.kind === 'open_items_ap' && f.ref === 'total');
  const count = checked.figures.find((f) => f.kind === 'open_items_ap' && f.ref === 'count');
  assert.equal(total.computedRappen, 30000, 'the July bill stays out of Q2');
  assert.equal(count.computedRappen, 1);
  assert.equal(total.status, 'passed');
  assert.equal(count.status, 'passed');
});

test('the open-items preview counts only rows dated up to the Stichtag, like the control after the write (critic r2)', () => {
  const t = setup();
  const plan = must(createPlan(t.ctx, { sourceSystem: 'csv', cutoverDate: '2026-06-30', idempotencyKey: 'plan' }), 'plan');
  must(
    setOpeningBalances(t.ctx, {
      asOf: '2026-01-01',
      lines: [
        { account: '2000', creditMinor: 54000 },
        { account: '2800', debitMinor: 54000 },
      ],
      idempotencyKey: 'opening',
    }),
    'opening',
  );
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Holzwerk Muster AG', idempotencyKey: 'v' }), 'vendor').contact.id;
  const expense = expenseAccountId(t.store, t.workspaceId);
  const row = (number, billDate, grossMinor) => ({ vendorId: vendor, number, billDate, currency: 'CHF', netMinor: grossMinor, taxAmountMinor: 0, grossMinor, taxCode: null, expenseAccountId: expense });
  const res = must(previewOpenItems(t.ctx, { planId: plan.planId, side: 'ap', rows: [row('ALT-1', '2026-06-12', 54000), row('NEU-1', '2026-07-03', 8000)] }), 'preview');
  assert.equal(res.control.migratedOpenMinor, 54000, 'a row dated after the Stichtag is not in the Stichtag tie-out');
  assert.equal(res.control.status, 'passed');
});
