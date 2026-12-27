// @ts-nocheck
/**
 * Critic probes, round 5: the join of the payments lane (D344) with develop. Judged on rows. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, must } from './refund-world.mjs';

/** A head office that pays for two branches. */
function group(name) {
  const w = world(name);
  const branch = (label) => {
    const id = w.customer(label);
    w.c('contacts_set_head_office', { contactId: id, headOfficeId: w.kunde, headOfficePays: true });
    return id;
  };
  return { w, north: branch('Filiale Nord AG'), south: branch('Filiale Süd AG') };
}
/** Each customer's turnover over the year. */
const perCustomer = (w) => {
  const s = w.read('turnover_summary', { from: '2026-01-01', to: '2026-12-31' });
  // `rest` carries what names nobody: a payment for several customers may land there, never on the wrong one.
  assert.equal(s.byCustomer.top.reduce((n, c) => n + c.turnoverNetMinor, s.byCustomer.rest.turnoverNetMinor), s.totals.turnoverNetMinor);
  return { total: s.totals.turnoverNetMinor, of: Object.fromEntries(s.byCustomer.top.map((c) => [c.key, c.turnoverNetMinor])) };
};
const pay = (w, amountMinor, allocations) => w.receive(w.kunde, amountMinor, { allocations }).paymentId;

// SHOWS A DEFECT (fails until repaired). develop's reader `settledFor` (src/core/settlement/turnover.ts) reads: a payment settles
// invoices of ONE customer. The lane's US-C00.H1 lets a head office settle those of several in one payment.
test('one payment of a head office with a Skonto for one branch lowers that branch alone, or names nobody', () => {
  const { w, north, south } = group('skonto-two-branches');
  const a = w.invoice(north, 100000);
  const b = w.invoice(south, 100000);
  pay(w, 198000, [{ documentId: a, amountMinor: 98000, skontoMinor: 2000 }, { documentId: b, amountMinor: 100000 }]);
  const got = perCustomer(w);
  assert.equal(got.total, 198000);
  assert.equal(got.of[`contact:${south}`], 100000, 'the southern branch took no Skonto');
});

// SHOWS A DEFECT (fails until repaired). The same reader does not ask whether the assignment stands (US-A14.28).
test('a payment taken off one branch\'s invoice does not give that branch the Skonto of the other', () => {
  const { w, north, south } = group('released-branch');
  const a = w.invoice(north, 100000);
  const b = w.invoice(south, 100000);
  const paymentId = pay(w, 148000, [{ documentId: a, amountMinor: 98000, skontoMinor: 2000 }, { documentId: b, amountMinor: 50000 }]);
  const row = w.read('get_payment', { paymentId }).payment.allocations.find((x) => x.targetId === b);
  w.c('release_payment_allocation', { allocationId: row.id, intent: 'release_allocation' });
  const got = perCustomer(w);
  assert.deepEqual([got.of[`contact:${north}`], got.of[`contact:${south}`]], [98000, 100000], 'only the northern branch took a Skonto');
});
