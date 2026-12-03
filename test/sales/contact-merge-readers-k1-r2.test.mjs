// K1 round 2 (US-C00.8, code critic findings 1, 4, 7, 9): the readers the reader guard
// (`contact-ref-readers.test.mjs`) found, each held by behaviour. Every world posts a bill on a duplicate
// vendor BEFORE the merge, so the bill's frozen `contact_id` names the tombstone, then asserts the reader
// sees the survivor. Each test fails on the defect's own symptom with the resolve removed.
//
// SYNTHETIC BY CONSTRUCTION: invented names, a hand-spelled statement.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, importLines, postedBill, must } from '../banking/bank-inbox-support.mjs';
import { bookBankLine, confirmCamtMatch } from '../../dist/core/banking/index.js';
import { rankDebitCandidates, readCamtMatchConfig } from '../../dist/core/banking/debitRanking.js';
import { createContact, mergeContacts } from '../../dist/core/sales/index.js';
import { recordPayment, suggestPaymentMatches } from '../../dist/core/payments/index.js';
import { setSkontoTerm, listSkontoTerms } from '../../dist/core/liquidity/index.js';
import { dashboardSeries } from '../../dist/core/dashboards/series.js';

/** A bank-inbox world with a duplicate vendor's posted bill, merged into a survivor. */
function mergedVendorWorld(seed, { grossMinor = 21500, survivorName = 'Bleibt Werkstatt AG' } = {}) {
  const t = world();
  const dup = postedBill(t, { grossMinor, seed: `${seed}-dup`, vendorName: 'Doppel Druck GmbH', vendorReference: `RG-${seed}` });
  const survivor = must(createContact(t.ctx, { partyRole: 'vendor', name: survivorName, idempotencyKey: `${seed}-surv` }), 'survivor').contact.id;
  must(mergeContacts(t.ctx, { sourceId: dup.vendorId, targetId: survivor, idempotencyKey: `${seed}-merge` }), 'merge');
  const frozen = t.store.db.prepare('SELECT contact_id AS c FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(t.workspaceId, dup.vendorBillId).c;
  assert.equal(frozen, dup.vendorId, 'the posted bill keeps naming the tombstone');
  return { t, dupVendor: dup.vendorId, billId: dup.vendorBillId, survivor };
}

const counterpartyOf = (t, paymentId) =>
  t.store.db.prepare('SELECT counterparty_id AS c FROM payment WHERE workspace_id = ? AND id = ?').get(t.workspaceId, paymentId).c;

test('BLOCKER: the bank inbox books a debit against a merged vendor\'s posted bill, naming the survivor', () => {
  const { t, billId, survivor } = mergedVendorWorld('oi');
  const lines = importLines(t, { statementId: 'K1-OI', entries: [{ ref: 'PAY', amountMinor: 21500, cd: 'DBIT', name: 'Bleibt Werkstatt AG' }] }).lines;
  // The reproduction: `bookOpenItem` passed the tombstone and `recordPayment` refused `counterparty_merged`.
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lines.PAY, target: { kind: 'open_item', documentId: billId }, idempotencyKey: 'oi-1' }), 'open_item');
  assert.equal(counterpartyOf(t, booked.paymentIds[0]), survivor);
});

test('BLOCKER: A20 confirm_match settles a merged vendor\'s posted bill', () => {
  const { t, billId, survivor } = mergedVendorWorld('cm');
  const lines = importLines(t, { statementId: 'K1-CM', entries: [{ ref: 'PAY', amountMinor: 21500, cd: 'DBIT', name: 'Bleibt Werkstatt AG' }] }).lines;
  const confirmed = must(confirmCamtMatch(t.ctx, { bankTxnId: lines.PAY, vendorBillId: billId, idempotencyKey: 'cm-1' }), 'confirm_match');
  assert.equal(confirmed.kind, 'payment');
  assert.equal(counterpartyOf(t, confirmed.targetId), survivor);
});

test('finding 9: a payment with no counterparty derives the SURVIVOR from a merged vendor\'s bill', () => {
  const { t, billId, survivor } = mergedVendorWorld('dp');
  const paid = must(
    recordPayment(t.ctx, {
      direction: 'outgoing',
      date: '2026-07-21',
      amountMinor: 21500,
      bankAccountId: t.bankId,
      allocations: [{ vendorBillId: billId, amountMinor: 21500 }],
      intent: 'post_payment',
      idempotencyKey: 'dp-1',
    }),
    'record',
  );
  assert.equal(counterpartyOf(t, paid.paymentId), survivor, 'a new payment never freezes a tombstone');
});

test('finding 4: the debit ranker scores the line against the survivor\'s name', () => {
  const { t, billId } = mergedVendorWorld('rk');
  // A second open bill of the same amount from an unrelated vendor: only the counterparty signal tells them apart.
  postedBill(t, { grossMinor: 21500, seed: 'rk-other', vendorName: 'Ganz Andere Lieferanten AG' });
  const lines = importLines(t, { statementId: 'K1-RK', entries: [{ ref: 'PAY', amountMinor: 21500, cd: 'DBIT', name: 'Bleibt Werkstatt AG' }] }).lines;
  const row = t.store.db.prepare('SELECT * FROM bank_txn WHERE workspace_id = ? AND id = ?').get(t.workspaceId, lines.PAY);
  const proposal = rankDebitCandidates(t.ctx, row, readCamtMatchConfig(t.ctx));
  assert.equal(proposal.targetId, billId);
  assert.ok(proposal.signals.includes('counterparty'), 'the survivor\'s name matched');
  assert.equal(proposal.confidence, 'high');
});

test('finding 4: payment suggestions name the survivor and match a merged vendor\'s bill on it', () => {
  const { t, billId, survivor } = mergedVendorWorld('sg');
  const res = must(suggestPaymentMatches(t.ctx, { direction: 'outgoing', amountMinor: 21500, counterpartyId: survivor }), 'suggest');
  const hit = res.candidates.find((c) => c.targetId === billId);
  assert.ok(hit !== undefined, JSON.stringify(res.candidates));
  assert.equal(hit.contactId, survivor);
  assert.equal(hit.contactName, 'Bleibt Werkstatt AG');
  assert.equal(hit.kind, 'exact_amount_customer', 'the counterparty matches through the merge');
});

test('finding 4: the Skonto list filtered on the survivor includes the duplicate\'s bill term', () => {
  const { t, billId, survivor, dupVendor } = mergedVendorWorld('sk');
  must(setSkontoTerm(t.ctx, { vendorBillId: billId, rateBp: 200, untilDate: '2026-07-10', idempotencyKey: 'sk-1' }), 'skonto');
  const listed = must(listSkontoTerms(t.ctx, { vendorId: survivor }), 'list');
  assert.equal(listed.total, 1, 'the reproduction: a raw filter on the survivor found none');
  assert.equal(must(listSkontoTerms(t.ctx, { vendorId: dupVendor }), 'list dup').total, 1, 'the tombstone id reads the same identity');
});

test('finding 4: the vendor expense series counts a merged party once, under the survivor', () => {
  const { t, survivor } = mergedVendorWorld('ve');
  postedBill(t, { grossMinor: 10000, seed: 've-keep', vendorName: 'Zweitlieferant AG' });
  const series = must(dashboardSeries(t.ctx, { from: '2026-07-01', to: '2026-07-31' }), 'series');
  const names = series.topVendors.map((v) => v.name);
  assert.ok(names.includes('Bleibt Werkstatt AG'), JSON.stringify(series.topVendors));
  assert.ok(!names.includes('Doppel Druck GmbH'), 'the tombstone name is not a second row');
  assert.equal(series.topVendors.find((v) => v.name === 'Bleibt Werkstatt AG').contactId, survivor);
});
