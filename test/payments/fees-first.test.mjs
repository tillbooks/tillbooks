/**
 * US-A14.14 (D233 decision 7, row pay-order): the "Rest verteilen" proposal of `suggest_payment_matches` for a
 * payment that names no invoice. Oldest due first; `payments.fees_first` (default `off`) puts a booked
 * Mahngebühr before its invoice's principal.
 *
 * SYNTHETIC BY CONSTRUCTION: the canonical 1'081.00 invoice of the A14 suites with a CHF 20.00 level-1 fee.
 * The proposal is a READ: it writes no row, and the proposal recorded as a payment settles exactly what it says.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { suggestPaymentMatches, recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { buildScorReference } from '../../dist/core/payments/reference.js';
import { setup, issueInvoice, counts, addCustomer } from './support.mjs';

const FEE_MINOR = 2000;

function worldWithFee(key) {
  const t = setup();
  const creditor = setCreditorProfile(t.ctx, {
    creditorName: 'Atelier Feldmann GmbH',
    address: { street: 'Seestrasse', buildingNo: '12', zip: '8800', town: 'Thalwil', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  assert.equal(creditor.ok, true, JSON.stringify(creditor));
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key });
  const cfg = setDunningConfig(t.ctx, {
    levels: [
      { level: 1, daysOverdue: 10, feeMinor: FEE_MINOR, bookFee: true, feeIncomeAccountId: t.acc('3200') },
      { level: 2, daysOverdue: 20, feeMinor: 0 },
      { level: 3, daysOverdue: 30, feeMinor: 0 },
    ],
    idempotencyKey: `${key}-cfg`,
  });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  const proposed = proposeDunningRun(t.ctx, { idempotencyKey: `${key}-propose` });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  const issued = issueDunningRun(t.ctx, { runId: proposed.runId, confirmed: true, idempotencyKey: `${key}-issue` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const item = issued.items.find((i) => i.documentId === inv.id);
  assert.equal(item.feeBooked, true);
  return { t, inv, feeId: item.id };
}

const ask = (t, amountMinor, extra = {}) =>
  suggestPaymentMatches(t.ctx, { direction: 'incoming', amountMinor, counterpartyId: t.customerId, ...extra });

test('off (the default): CHF 50.00 goes to the invoice', () => {
  const { t, inv } = worldWithFee('ff-off');
  const res = ask(t, 5000);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.distribution, [{ targetKind: 'document', targetId: inv.id, amountMinor: 5000 }]);
  assert.equal(res.distributionRestMinor, 0);
});

test('on: CHF 50.00 proposes 20.00 to the fee and 30.00 to the invoice', () => {
  const { t, inv, feeId } = worldWithFee('ff-on');
  const set = settingsSet(t.ctx, { key: 'payments.fees_first', value: 'on', reason: 'OR 85', idempotencyKey: 'ff' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const before = counts(t.store, t.workspaceId);
  const res = ask(t, 5000);
  assert.deepEqual(res.distribution, [
    { targetKind: 'dunning_fee', targetId: feeId, amountMinor: 2000 },
    { targetKind: 'document', targetId: inv.id, amountMinor: 3000 },
  ]);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a proposal writes nothing');

  // Recorded as proposed, it settles exactly that (the Studio's "Rest verteilen" then "Buchen").
  const paid = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 5000,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: res.distribution.map((s) => ({ targetKind: s.targetKind, targetId: s.targetId, amountMinor: s.amountMinor })),
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'p-ff',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(paid.onAccountMinor, 0);
});

test('more than everything open: the rest is named, oldest due first across two invoices', () => {
  const t = setup();
  const older = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'old' });
  const newer = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'new' });
  const res = ask(t, 300000);
  assert.deepEqual(res.distribution, [
    { targetKind: 'document', targetId: older.id, amountMinor: 108100 },
    { targetKind: 'document', targetId: newer.id, amountMinor: 108100 },
  ]);
  assert.equal(res.distributionRestMinor, 300000 - 216200);
});

test('a reference that names the invoice wins (OR 86), and no counterparty means no proposal', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'ref' });
  const number = t.store.db.prepare('SELECT number FROM document WHERE id = ?').get(inv.id).number;
  const named = ask(t, 5000, { reference: buildScorReference(number) });
  assert.equal(named.referenceMatchCount, 1);
  assert.deepEqual(named.distribution, [], 'the payer named the invoice: no order is proposed');
  const none = suggestPaymentMatches(t.ctx, { direction: 'incoming', amountMinor: 5000 });
  assert.deepEqual(none.distribution, []);
  const other = addCustomer(t.ctx, 'Andere GmbH', 'c-other');
  const foreign = suggestPaymentMatches(t.ctx, { direction: 'incoming', amountMinor: 5000, counterpartyId: other });
  assert.deepEqual(foreign.distribution, [], 'another customer\'s invoices are never proposed');
});
