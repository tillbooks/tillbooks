// @ts-nocheck
/**
 * US-A14.27 (D344, error 8): an unusually large Skonto on a customer's invoice is named, and never held. The figures of the
 * first case are those of the report: an invoice of 940.47, 510.00 paid, a Skonto of 398.21 plus its VAT for the rest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, previewPayment, reversePayment, skontoShareWarning, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, secondWorkspace, issueInvoice, GROSS_MINOR } from './support.mjs';

const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const check = (t, value) => must(settingsSet(t.ctx, { key: 'payments.skonto_check_percent', value, idempotencyKey: `s-${value}` }), 'set');
const input = (t, amountMinor, allocations) => ({ direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, allocations });
const preview = (t, amountMinor, allocations) => must(previewPayment(t.ctx, input(t, amountMinor, allocations)), 'preview');
const record = (t, amountMinor, allocations, key = 'p') => must(recordPayment(t.ctx, { ...input(t, amountMinor, allocations), intent: PAYMENT_INTENTS.record, idempotencyKey: key }), 'record');

test('off by default: 45.77 percent Skonto passes without a word, as before', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', netMinor: 87000 });
  assert.equal(inv.totalMinor, 94047);
  assert.deepEqual(preview(t, 51000, [{ documentId: inv.id, amountMinor: 51000, skontoMinor: 39821 }]).warnings, []);
});

test('above the percentage it is named with its share, in the preview and in the answer, and it books', () => {
  const t = setup();
  check(t, 5);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', netMinor: 87000 });
  const rows = [{ documentId: inv.id, amountMinor: 51000, skontoMinor: 39821 }];
  const expected = [
    { code: 'skonto_above_check', targetKind: 'document', targetId: inv.id, number: inv.number, currency: 'CHF', skontoMinor: 43047, totalMinor: 94047, shareBasisPoints: 4577, checkPercent: 5 },
  ];
  const p = preview(t, 51000, rows);
  assert.deepEqual(p.warnings, expected);
  assert.equal(p.error, null, 'a warning holds nothing');
  assert.deepEqual(record(t, 51000, rows).warnings, expected, 'its own Skonto counts once');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status, 'settled');
});

test('exactly the percentage is not above it, one Rappen more is', () => {
  const t = setup();
  check(t, 2);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', netMinor: 100000, taxCode: 'none' });
  assert.deepEqual(preview(t, 98000, [{ documentId: inv.id, amountMinor: 98000, skontoMinor: 2000 }]).warnings, []);
  const [w] = preview(t, 97999, [{ documentId: inv.id, amountMinor: 97999, skontoMinor: 2001 }]).warnings;
  assert.equal(w.skontoMinor, 2001);
  assert.equal(w.shareBasisPoints, 200);
});

test('two small ones add up, and a reversed payment\'s Skonto is gone', () => {
  const t = setup();
  check(t, 5);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i', netMinor: 100000, taxCode: 'none' });
  const first = record(t, 40000, [{ documentId: inv.id, amountMinor: 40000, skontoMinor: 4000 }], 'a');
  assert.deepEqual(first.warnings, []);
  const rest = [{ documentId: inv.id, amountMinor: 40000, skontoMinor: 3000 }];
  assert.equal(preview(t, 40000, rest).warnings[0].skontoMinor, 7000);
  must(reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'r' }));
  assert.deepEqual(preview(t, 40000, rest).warnings, []);
});

test('each invoice is judged by itself, and a loss is not a Skonto', () => {
  const t = setup();
  check(t, 5);
  const a = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a', netMinor: 100000, taxCode: 'none' });
  const b = issueInvoice(t.ctx, { contactId: t.customerId, key: 'b', netMinor: 100000, taxCode: 'none' });
  const c = issueInvoice(t.ctx, { contactId: t.customerId, key: 'c', netMinor: 100000, taxCode: 'none' });
  const p = preview(t, 98000 + 90000 + 50000, [
    { documentId: a.id, amountMinor: 98000, skontoMinor: 2000 },
    { documentId: b.id, amountMinor: 90000, skontoMinor: 10000 },
    { documentId: c.id, amountMinor: 50000, writeOffMinor: 50000 },
  ]);
  assert.deepEqual(p.warnings.map((w) => w.targetId), [b.id]);
});

test('the same question can be asked of a bill, and it asks this book only', () => {
  const t = setup();
  check(t, 5);
  const n = secondWorkspace(t);
  const bill = { targetKind: 'vendor_bill', targetId: 'vbill_x', number: 'L-77', currency: 'CHF', totalMinor: GROSS_MINOR, skontoMinor: 10810 };
  assert.equal(skontoShareWarning(t.ctx, bill).shareBasisPoints, 1000);
  assert.equal(skontoShareWarning(n.ctx, bill), null, 'the neighbour set no check');
  // An earlier Skonto on the same id in the neighbour's book does not count here.
  must(settingsSet(n.ctx, { key: 'payments.skonto_check_percent', value: 5, idempotencyKey: 'n' }));
  const foreign = issueInvoice(n.ctx, { contactId: n.customerId, key: 'f', taxCode: 'none' });
  must(recordPayment(n.ctx, { ...input({ ...t, bankId: n.bankId }, 90000, [{ documentId: foreign.id, amountMinor: 90000, skontoMinor: 10000 }]), intent: PAYMENT_INTENTS.record, idempotencyKey: 'n' }));
  assert.equal(skontoShareWarning(t.ctx, { ...bill, targetKind: 'document', targetId: foreign.id }).skontoMinor, 10810);
});
