// D342 point 7 (bills-saved, A18 US-A18.26): the rule by which a run is put together is saved and finds today's bills.
import test from 'node:test';
import assert from 'node:assert/strict';

import { secondWorkspace } from './support.mjs';
import { world as bankWorld, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { createContact, mergeContacts } from '../../dist/core/sales/index.js';
import { createSavedView } from '../../dist/core/customization/index.js';
import { createPaymentBatch, generatePain001, getCreditorBankProfile, getPaymentBatch, listPayableOpenItems, markBatchPaid, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { payableSelection, recordExpense, setVendorBillHold } from '../../dist/core/purchase/index.js';
import { setSkontoTerm } from '../../dist/core/liquidity/index.js';
import { bookToday } from '../../dist/core/time/day.js';
import { addDays } from '../../dist/core/recurring/dates.js';

let n = 0;
const key = () => `k${(n += 1)}`;
function world() {
  const t = bankWorld();
  const today = bookToday(t.ctx);
  const supplier = (name, iban = true) => {
    const id = must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: key() })).contact.id;
    if (iban) must(setCreditorBankProfile(t.ctx, { vendorId: id, iban: SAVINGS_IBAN, idempotencyKey: key() }));
    return id;
  };
  const [seil, glas] = [supplier('Seilerei Morgentau GmbH'), supplier('Glasbläserei Abendrot AG')];
  const bill = (vendorId, ref, amountMinor, dueIn, extra = {}) =>
    must(recordExpense(t.ctx, { vendorId, vendorReference: ref, billDate: addDays(today, -40), dueDate: addDays(today, dueIn), amountMinor, amountIsGross: true, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: key(), ...extra })).vendorBillId;
  const bills = {
    late: bill(seil, 'S-1', 10000, -3),
    today: bill(glas, 'G-1', 20000, 0),
    week: bill(seil, 'S-2', 30000, 7),
    later: bill(glas, 'G-2', 40000, 8),
  };
  const name = (id) => Object.entries(bills).find(([, v]) => v === id)?.[0] ?? id;
  const find = (rule) => {
    const r = must(payableSelection(t.ctx, rule));
    return r.items.map((i) => name(i.billId)).sort();
  };
  return { ...t, today, seil, glas, supplier, bill, bills, name, find };
}

test('each field narrows on its edge, and together they narrow both ways', () => {
  const w = world();
  assert.deepEqual(w.find({}), ['late', 'later', 'today', 'week']);
  assert.deepEqual(w.find({ dueWithinDays: -1 }), ['late']);
  assert.deepEqual(w.find({ dueWithinDays: 0 }), ['late', 'today']);
  assert.deepEqual(w.find({ dueWithinDays: 7 }), ['late', 'today', 'week']);
  assert.deepEqual(w.find({ vendorIds: [w.seil] }), ['late', 'week']);
  assert.deepEqual(w.find({ minAmountMinor: 20000, maxAmountMinor: 30000 }), ['today', 'week']);
  assert.deepEqual(w.find({ q: ' ABENDROT ' }), ['later', 'today']);
  assert.deepEqual(w.find({ q: 's-2' }), ['week']);
  assert.deepEqual(w.find({ currency: 'EUR' }), []);
  assert.deepEqual(w.find({ dueWithinDays: 7, vendorIds: [w.glas] }), ['today']);
  assert.deepEqual(must(payableSelection(w.ctx, { dueWithinDays: 0 })).totalByCurrency, { CHF: 30000 });
});

test('a saved rule counts its days from today, and what the caller says on top wins', () => {
  const w = world();
  const view = must(createSavedView(w.ctx, { entityKind: 'payable_item', name: 'Diese Woche', filters: { dueWithinDays: 7 }, idempotencyKey: key() })).savedView.viewId;
  assert.deepEqual(w.find({ savedViewId: view }), ['late', 'today', 'week']);
  assert.deepEqual(w.find({ savedViewId: view, dueWithinDays: 0 }), ['late', 'today']);
  const tomorrow = { ...w.ctx, clock: { ...w.ctx.clock, now: () => `${addDays(w.today, 1)}T10:00:00.000Z` } };
  assert.equal(must(payableSelection(tomorrow, { savedViewId: view })).items.length, 4, 'the bill of the eighth day is in tomorrow');
});

test('a bill the run refuses is said with the code of the run, and the run takes exactly the found ones', () => {
  const w = world();
  must(setVendorBillHold(w.ctx, { vendorBillId: w.bills.late, hold: true, reason: 'Menge strittig', idempotencyKey: key() }));
  const bare = w.supplier('Korbflechterei Nebelhorn', false);
  const noIban = w.bill(bare, 'K-1', 5000, 0);
  const r = must(payableSelection(w.ctx, { dueWithinDays: 0 }));
  assert.deepEqual(r.items.map((i) => w.name(i.billId)), ['today']);
  const refusals = new Map(must(listPayableOpenItems(w.ctx, {})).items.map((i) => [i.billId, i.runRefusal]));
  assert.deepEqual(new Map(r.left.map((l) => [l.billId, l.reason])), new Map([[w.bills.late, refusals.get(w.bills.late)], [noIban, refusals.get(noIban)]]));
  assert.ok(r.left.every((l) => typeof l.reason === 'string' && l.reason !== ''));
  must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: r.items.map((i) => i.billId), executionDate: addDays(w.today, 1), idempotencyKey: key() }));
  assert.deepEqual(w.find({ dueWithinDays: 0 }), [], 'a bill in a run is found by no rule');
});

test('Skonto still open: through the last day of the last step, not the day after, by the bill before its supplier', () => {
  const w = world();
  const term = (extra) => must(setSkontoTerm(w.ctx, { idempotencyKey: key(), ...extra }));
  assert.deepEqual(w.find({ withSkonto: true }), []);
  // Every bill is dated 40 days ago: 40 days run out today, 39 ran out yesterday.
  term({ vendorId: w.seil, rateBp: 300, days: 10, secondRateBp: 200, secondDays: 40 });
  term({ vendorId: w.glas, rateBp: 200, days: 39 });
  assert.deepEqual(w.find({ withSkonto: true }), ['late', 'week']);
  term({ vendorBillId: w.bills.later, rateBp: 100, untilDate: w.today });
  term({ vendorBillId: w.bills.late, rateBp: 0 });
  assert.deepEqual(w.find({ withSkonto: true }), ['later', 'week']);
  assert.equal(w.find({ withSkonto: false }).length, 4);
});

test('an unknown or misshapen field is refused, typed or saved, and never passed over', () => {
  const w = world();
  for (const [field, value] of [['dueWithinDay', 7], ['dueWithinDays', -2], ['dueWithinDays', 1.5], ['dueWithinDays', 367], ['currency', 'chf'], ['vendorIds', 'x'], ['minAmountMinor', -1], ['withSkonto', 'ja']]) {
    const r = payableSelection(w.ctx, { [field]: value });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', field], `${field}=${value}`);
  }
});

test('another company sees neither the bills nor the rule', () => {
  const w = world();
  const view = must(createSavedView(w.ctx, { entityKind: 'payable_item', name: 'Alles', filters: {}, idempotencyKey: key() })).savedView.viewId;
  const other = secondWorkspace(w);
  assert.deepEqual(must(payableSelection(other.ctx, {})).items, []);
  assert.equal(payableSelection(other.ctx, { savedViewId: view }).ok, false);
});

test('a rule that names a supplier who was joined with another since finds the bills of the one that is left, old and new', () => {
  const w = world();
  const left = w.supplier('Seilerei Abendtal AG', false);
  const view = must(createSavedView(w.ctx, { entityKind: 'payable_item', name: 'Seilerei', filters: { vendorIds: [w.seil] }, idempotencyKey: key() })).savedView.viewId;
  must(mergeContacts(w.ctx, { sourceId: w.seil, targetId: left, idempotencyKey: key() }));
  must(setCreditorBankProfile(w.ctx, { vendorId: left, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const fresh = w.bill(left, 'S-3', 5000, 0);
  for (const rule of [{ savedViewId: view }, { vendorIds: [w.seil] }, { vendorIds: [left] }, { vendorIds: [w.seil, left] }]) {
    const r = must(payableSelection(w.ctx, rule));
    assert.deepEqual([...r.items, ...r.left].map((i) => w.name(i.billId)).sort(), [fresh, 'late', 'week'].sort(), JSON.stringify(rule));
  }
  assert.deepEqual(w.find({ vendorIds: [w.glas] }), ['later', 'today']);
});

test('an IBAN set days ago is still flagged as new in a run after its supplier was joined with another, and its history is shown', () => {
  for (const joined of [false, true]) {
    const w = world();
    // The IBAN was paid once already, so only the change on record can flag it.
    const first = must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [w.bills.today], executionDate: addDays(w.today, 1), idempotencyKey: key() })).batchId;
    must(generatePain001(w.ctx, { batchId: first, idempotencyKey: key() }));
    must(markBatchPaid(w.ctx, { batchId: first, confirmation: true, valueDate: w.today, idempotencyKey: key() }));
    let payee = w.seil;
    if (joined) {
      payee = w.supplier('Seilerei Abendtal AG', false);
      must(mergeContacts(w.ctx, { sourceId: w.seil, targetId: payee, idempotencyKey: key() }));
    }
    const later = { ...w.ctx, clock: { ...w.ctx.clock, now: () => `${addDays(w.today, 2)}T10:00:00.000Z` } };
    const run = must(createPaymentBatch(later, { bankAccountId: w.bankAccountId, itemIds: [w.bills.late], executionDate: addDays(w.today, 3), idempotencyKey: key() })).batchId;
    const item = must(getPaymentBatch(later, { batchId: run })).batch.items[0];
    assert.deepEqual([item.vendorId, item.newIban], [payee, true], joined ? 'joined' : 'not joined');
    const profile = must(getCreditorBankProfile(w.ctx, { vendorId: payee })).bankProfile;
    assert.deepEqual(profile.history.map((h) => [h.newIban, h.outcome]), [[SAVINGS_IBAN, 'created']]);
  }
});
