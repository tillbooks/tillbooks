// @ts-nocheck
/**
 * US-A17.39: `list_vendor_bills { worklist: true }` says what to do next with each bill, and the groups with their sums.
 *
 * What must hold: every bill stands in exactly one group, the open groups add up to `baseTotalOpenMinor`, and
 * `baseOwedMinor` is the balance of account 2000, measured off `journal_line` (`payablesBalance`). Data invented.
 * Fixture clock 2026-07-19.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, payablesBalance, secondWorkspace, seedRate } from './support.mjs';
import { world, postedBill, must as mustBank, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import {
  applyVendorCredit,
  approveVendorBill,
  createVendorBill,
  createVendorCredit,
  listVendorBills,
  postVendorBill,
  postVendorCredit,
  recordExpense,
  releaseBillRetention,
  refundVendorCredit,
  rejectVendorBill,
  setVendorBillHold,
  updateVendorBillDraft,
  voidVendorBill,
  VENDOR_BILL_LIST_CEILING,
} from '../../dist/core/purchase/index.js';
import { allocatePayment, recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createPaymentBatch, discardPaymentBatch, generatePain001, markBatchPaid, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { linkFile, uploadFile } from '../../dist/core/files/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setVendorBillParts } from '../../dist/core/purchase/billParts.js';
import { setVendorPaper } from '../../dist/core/purchase/vendorPapers.js';
import { makeContext } from '../../dist/core/context.js';

const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

function books() {
  const t = setup();
  const vendor = addVendor(t.ctx);
  let n = 0;
  const key = () => `wl-${(n += 1)}`;
  const input = (o) => ({
    vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 10000, amountIsGross: true, taxCode: 'none',
    expenseAccountId: t.acc('6500'), idempotencyKey: key(), ...o,
  });
  const draft = (o = {}, ctx = t.ctx) => must(createVendorBill(ctx, input(o)), 'draft').vendorBillId;
  const bill = (o = {}) => must(recordExpense(t.ctx, input(o)), 'bill').vendorBillId;
  const pay = (id, amountMinor, allocated = amountMinor) =>
    must(
      recordPayment(t.ctx, {
        direction: 'outgoing', date: '2026-07-10', amountMinor, bankAccountId: t.acc('1020'), counterpartyKind: 'supplier', counterpartyId: vendor,
        allocations: [{ vendorBillId: id, amountMinor: allocated }], intent: PAYMENT_INTENTS.record, idempotencyKey: key(),
      }),
      'pay',
    );
  const credit = (amountMinor, o = {}) => {
    const id = must(
      createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-05', amountMinor, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: key(), ...o }),
      'credit',
    ).vendorCreditId;
    must(postVendorCredit(t.ctx, { vendorCreditId: id, idempotencyKey: key() }), 'post credit');
    return id;
  };
  const list = (o = {}, ctx = t.ctx) => must(listVendorBills(ctx, { worklist: true, ...o }), 'list');
  const set = (k, value) => must(settingsSet(t.ctx, { key: k, value, idempotencyKey: key() }), k);
  return { t, vendor, key, draft, bill, pay, credit, list, set };
}

const stepOf = (page, id) => page.bills.find((b) => b.id === id)?.work?.step;
const groupsOf = (page) => Object.fromEntries(page.worklist.groups.map((g) => [g.step, [g.count, g.baseMinor]]));

/** The groups are a partition of the list, and what they add up to is the list's own total and the balance of 2000. */
function holds(w, page) {
  const sum = (steps) => page.worklist.groups.filter((g) => steps.includes(g.step)).reduce((n, g) => n + g.baseMinor, 0);
  assert.equal(page.worklist.groups.reduce((n, g) => n + g.count, 0), page.bills.length + page.worklist.credits.length);
  for (const g of page.worklist.groups) {
    const rows = page.bills.filter((b) => b.work.step === g.step);
    const credits = g.step === 'credit' ? page.worklist.credits : [];
    assert.equal(g.count, rows.length + credits.length, g.step);
    assert.equal(g.baseMinor, [...rows.map((b) => b.work.baseMinor ?? 0), ...credits.map((c) => c.baseMinor)].reduce((n, v) => n + v, 0), g.step);
  }
  assert.equal(sum(['pay', 'run', 'held', 'later']), page.baseTotalOpenMinor);
  assert.equal(page.worklist.baseOwedMinor, payablesBalance(w.t.store, w.t.workspaceId) - page.revaluationMinor - page.settlementDifferenceMinor, 'what is owed is the balance of 2000, less what the rates alone moved');
  assert.equal(page.reconciled, true);
}

test('every bill stands in one group, in the order of the work, and the sums are the list’s own', () => {
  const w = books();
  const draft = w.draft({ amountMinor: 4200 });
  const late = w.bill({ dueDate: '2026-07-05', amountMinor: 1000 });
  const soon = w.bill({ dueDate: '2026-07-26', amountMinor: 2000 });
  const later = w.bill({ dueDate: '2026-07-27', amountMinor: 4000 });
  const held = w.bill({ dueDate: '2026-07-05', amountMinor: 8000 });
  must(setVendorBillHold(w.t.ctx, { vendorBillId: held, hold: true, reason: 'Ware fehlt', idempotencyKey: w.key() }), 'hold');
  const paid = w.bill({ amountMinor: 16000 });
  w.pay(paid, 16000);
  const gone = w.bill({ amountMinor: 32000 });
  must(voidVendorBill(w.t.ctx, { vendorBillId: gone, reason: 'falsch', idempotencyKey: w.key() }), 'void');
  w.credit(300);

  const page = w.list();
  holds(w, page);
  assert.deepEqual(
    [draft, late, soon, later, held, paid, gone].map((id) => stepOf(page, id)),
    ['post', 'pay', 'pay', 'later', 'held', 'paid', 'void'],
  );
  assert.deepEqual(page.worklist.groups.map((g) => g.step), ['post', 'pay', 'held', 'later', 'credit', 'paid', 'void']);
  assert.deepEqual(groupsOf(page), { post: [1, 4200], pay: [2, 3000], held: [1, 8000], later: [1, 4000], credit: [1, -300], paid: [1, 0], void: [1, 0] });
  assert.equal(page.worklist.payUntil, '2026-07-26');
  // The day `pay` looks ahead to is the caller's: a month brings the later one in, none leaves what is due today.
  assert.equal(stepOf(w.list({ payWithinDays: 30 }), later), 'pay');
  assert.equal(stepOf(w.list({ payWithinDays: 0 }), soon), 'later');
});

test('a bill without a due date is due at once', () => {
  const w = books();
  const id = w.draft();
  w.t.store.db.prepare('UPDATE vendor_bill SET due_date = NULL WHERE id = ?').run(id);
  must(postVendorBill(w.t.ctx, { vendorBillId: id, idempotencyKey: w.key() }), 'post');
  assert.equal(stepOf(w.list(), id), 'pay');
});

test('a partly paid bill counts its rest', () => {
  const w = books();
  const id = w.bill({ amountMinor: 10000 });
  w.pay(id, 4000);
  const page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { pay: [1, 6000] });
});

test('a bill in a payment run stands in its own group until the run is dropped', () => {
  const t = world();
  const { vendorBillId, vendorId } = postedBill(t, { grossMinor: 100000, seed: 'wl' });
  mustBank(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'wl-iban' }));
  const list = () => must(listVendorBills(t.ctx, { worklist: true, payWithinDays: 366 }), 'list');
  assert.equal(stepOf(list(), vendorBillId), 'pay');
  const { batchId } = mustBank(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'wl-b' }));
  const page = list();
  assert.equal(stepOf(page, vendorBillId), 'run');
  assert.deepEqual(groupsOf(page), { run: [1, 100000] });
  assert.equal(page.baseTotalOpenMinor, 100000, 'a run that is not paid yet is still owed');
  mustBank(discardPaymentBatch(t.ctx, { batchId, idempotencyKey: 'wl-d' }));
  assert.equal(stepOf(list(), vendorBillId), 'pay');
});

test('a draft above the threshold waits for a second person, and the list says whose it is', () => {
  const w = books();
  w.set('bills.approval_threshold_minor', 50000);
  const small = w.draft({ amountMinor: 49999 });
  const big = w.draft({ amountMinor: 50000 });
  const page = w.list();
  assert.deepEqual([stepOf(page, small), stepOf(page, big)], ['post', 'approve']);
  assert.equal(page.bills.find((b) => b.id === big).work.ownDraft, true);
  const other = makeContext(w.t.store, { workspaceId: w.t.workspaceId, actor: 'user_2', clock: w.t.clock, ids: w.t.ids });
  assert.equal(w.list({}, other).bills.find((b) => b.id === big).work.ownDraft, undefined);
  // The list and the approval agree: the one it sends away is refused, the other person's click books it.
  assert.equal(approveVendorBill(w.t.ctx, { vendorBillId: big, idempotencyKey: w.key() }).error, 'approval_by_drafter');
  must(approveVendorBill(other, { vendorBillId: big, idempotencyKey: w.key() }), 'approve');
  assert.equal(stepOf(w.list(), big), 'pay');
});

test('the marks of a draft: an agent entered it, its number is already there, it has no paper', () => {
  const w = books();
  const first = w.bill({ vendorReference: '2026/0815' });
  const agent = makeContext(w.t.store, { workspaceId: w.t.workspaceId, actor: 'agent', clock: w.t.clock, ids: w.t.ids });
  const twin = w.draft({ vendorReference: '2026-0815' }, agent);
  const plain = w.draft({ vendorReference: '2026-0816' });
  const work = (id, page = w.list()) => page.bills.find((b) => b.id === id).work;
  assert.deepEqual(work(twin).sameNumber, { vendorBillId: first, vendorReference: '2026/0815' });
  assert.equal(work(twin).byAgent, true);
  assert.equal(work(twin).noOriginal, true);
  assert.deepEqual([work(plain).sameNumber, work(plain).byAgent], [undefined, undefined]);
  // Another supplier's number is another number, and a voided bill is none.
  const stranger = addVendor(w.t.ctx, 'Papier Muster AG', 'v-other');
  assert.equal(work(w.draft({ vendorId: stranger, vendorReference: '2026/0815' })).sameNumber, undefined);
  must(voidVendorBill(w.t.ctx, { vendorBillId: first, reason: 'doppelt', idempotencyKey: w.key() }), 'void');
  assert.equal(work(twin).sameNumber, undefined);
  w.t.store.db.prepare("UPDATE vendor_bill SET receipt_ref = 'beleg' WHERE id = ?").run(plain);
  assert.equal(work(plain).noOriginal, undefined);
  w.draft({ vendorReference: '2026-0816' });
  assert.notEqual(work(plain).sameNumber, undefined);
  w.set('bills.duplicate_check', 'off');
  assert.equal(work(plain).sameNumber, undefined);
});

test('a euro draft is priced at its rate, and one without a rate is counted, never guessed', () => {
  const w = books();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.9500', asOf: '2026-07-01' });
  const euro = w.draft({ currency: 'EUR', amountMinor: 10000 });
  assert.deepEqual(w.list().bills.find((b) => b.id === euro).work.baseMinor, 9500);
  w.t.store.db.prepare("UPDATE vendor_bill SET currency = 'USD', fx_rate = NULL WHERE id = ?").run(euro);
  const page = w.list();
  assert.equal(page.bills.find((b) => b.id === euro).work.baseMinor, null);
  assert.deepEqual(page.worklist.groups, [{ step: 'post', count: 1, baseMinor: 0, unpriced: 1 }]);
});

test('credits stand with their supplier, and only where no bill filter narrows the list', () => {
  const w = books();
  const stranger = addVendor(w.t.ctx, 'Papier Muster AG', 'v-other');
  w.bill({ amountMinor: 5000 });
  w.credit(700);
  w.credit(900, { vendorId: stranger });
  assert.deepEqual(groupsOf(w.list()).credit, [2, -1600]);
  assert.deepEqual(groupsOf(w.list({ vendorId: stranger })), { credit: [1, -900] });
  assert.deepEqual(groupsOf(w.list({ q: 'papier' })), { credit: [1, -900] });
  assert.deepEqual(w.list({ status: 'posted' }).worklist.credits, []);
});

test('past the ceiling the rows cut are the done ones, and the groups still count every bill', () => {
  const w = books();
  const old = w.bill({ billDate: '2026-02-01', dueDate: '2026-02-28', amountMinor: 7700 });
  const insert = w.t.store.db.prepare('SELECT * FROM vendor_bill WHERE id = ?').get(w.bill({ amountMinor: 100 }));
  const columns = Object.keys(insert);
  const copy = w.t.store.db.prepare(`INSERT INTO vendor_bill (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (let i = 0; i < VENDOR_BILL_LIST_CEILING; i += 1) {
    copy.run(...columns.map((c) => (c === 'id' ? `void-${i}` : c === 'status' ? 'void' : c === 'entry_id' || c === 'idempotency_key' ? null : c === 'bill_date' ? '2026-07-02' : insert[c])));
  }
  const page = w.list();
  assert.equal(page.truncated, true);
  assert.equal(page.bills.length, VENDOR_BILL_LIST_CEILING);
  assert.equal(stepOf(page, old), 'pay', 'the oldest open bill keeps its row');
  assert.deepEqual(groupsOf(page), { pay: [2, 7800], void: [VENDOR_BILL_LIST_CEILING, 0] });
  assert.equal(must(listVendorBills(w.t.ctx, {}), 'plain').bills.some((b) => b.id === old), false, 'without the work the list is as before');
});

/** A payment to (or from) the supplier that names no bill, or pays more than the bill it names. */
const loose = (w, amountMinor, o = {}) =>
  must(
    recordPayment(w.t.ctx, {
      direction: 'outgoing', date: '2026-07-10', amountMinor, bankAccountId: w.t.acc('1020'), counterpartyKind: 'supplier', counterpartyId: w.vendor,
      allocations: [], intent: PAYMENT_INTENTS.record, idempotencyKey: w.key(), ...o,
    }),
    'loose payment',
  ).paymentId;

test('money a supplier has without a bill is taken off what is owed, and stands as a row of its payment', () => {
  const w = books();
  w.bill({ amountMinor: 50000 });
  const paymentId = loose(w, 20000);
  let page = w.list();
  holds(w, page);
  assert.equal(page.worklist.baseOwedMinor, 30000);
  assert.deepEqual(groupsOf(page), { pay: [1, 50000], credit: [1, -20000] });
  assert.deepEqual(page.worklist.credits.map((c) => [c.vendorCreditId, c.paymentId, c.vendorId, c.creditDate, c.baseMinor]), [[null, paymentId, w.vendor, '2026-07-10', -20000]]);
  // Half of it comes back: what is left is the rest. All of it: the supplier has nothing with us, and no row says so.
  loose(w, 5000, { direction: 'incoming', date: '2026-07-12' });
  page = w.list();
  holds(w, page);
  assert.deepEqual([page.worklist.baseOwedMinor, page.reconciled], [35000, true]);
  const rest = loose(w, 15000, { direction: 'incoming', date: '2026-07-13' });
  page = w.list();
  holds(w, page);
  assert.deepEqual([groupsOf(page), page.reconciled], [{ pay: [1, 50000] }, true]);
  must(reversePayment(w.t.ctx, { paymentId: rest, idempotencyKey: w.key(), intent: PAYMENT_INTENTS.reverse }), 'reverse');
  page = w.list();
  holds(w, page);
  assert.equal(page.worklist.baseOwedMinor, 35000);
});

test('a bill paid with more than it asked for is paid, and the rest is what the supplier owes', () => {
  const w = books();
  const id = w.bill({ amountMinor: 50000 });
  w.pay(id, 60000, 50000);
  const page = w.list();
  holds(w, page);
  assert.equal(stepOf(page, id), 'paid');
  assert.deepEqual([groupsOf(page), page.worklist.baseOwedMinor], [{ credit: [1, -10000], paid: [1, 0] }, -10000]);
  // A payment dated ahead already pays a bill of this list, and what it leaves is counted the same way.
  loose(w, 300, { date: '2026-07-30' });
  holds(w, w.list());
});

test('a euro bill counts what is open in francs, part paid and paid at another rate', () => {
  const w = books();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.9500', asOf: '2026-07-01' });
  const id = w.bill({ currency: 'EUR', amountMinor: 10000 });
  assert.deepEqual(groupsOf(w.list()), { pay: [1, 9500] });
  holds(w, w.list());
  loose(w, 4000, { currency: 'EUR', fxRate: '0.9700', allocations: [{ vendorBillId: id, amountMinor: 4000 }] });
  const page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { pay: [1, 5700] });
});

test('a credit note used on a bill or paid back counts only its rest', () => {
  const w = books();
  const id = w.bill({ amountMinor: 5000 });
  const used = w.credit(900);
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: used, applications: [{ vendorBillId: id, amountMinor: 200 }], date: '2026-07-10', idempotencyKey: w.key() }), 'apply');
  let page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { pay: [1, 4800], credit: [1, -700] });
  must(refundVendorCredit(w.t.ctx, { vendorCreditId: used, amountMinor: 300, date: '2026-07-11', bankAccountId: w.t.acc('1020'), idempotencyKey: w.key() }), 'refund');
  page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page).credit, [1, -400]);
});

test('a sent-back draft still waits for the second person, corrected or not', () => {
  const w = books();
  w.set('bills.approval_threshold_minor', 50000);
  const id = w.draft({ amountMinor: 60000 });
  const other = makeContext(w.t.store, { workspaceId: w.t.workspaceId, actor: 'user_2', clock: w.t.clock, ids: w.t.ids });
  must(rejectVendorBill(other, { vendorBillId: id, reason: 'Betrag falsch', idempotencyKey: w.key() }), 'reject');
  assert.equal(stepOf(w.list(), id), 'approve');
  must(updateVendorBillDraft(w.t.ctx, { vendorBillId: id, amountMinor: 55000, amountIsGross: true, idempotencyKey: w.key() }), 'correct');
  assert.deepEqual([stepOf(w.list(), id), stepOf(w.list({}, other), id)], ['approve', 'approve']);
  assert.equal(postVendorBill(w.t.ctx, { vendorBillId: id, idempotencyKey: w.key() }).error, 'needs_approval');
  must(approveVendorBill(other, { vendorBillId: id, idempotencyKey: w.key() }), 'approve');
  assert.equal(stepOf(w.list(), id), 'pay');
});

test('a run with its file is still a run, one that is paid is none, and a hold does not hide it', () => {
  const t = world();
  const { vendorBillId, vendorId } = postedBill(t, { grossMinor: 100000, seed: 'wr' });
  mustBank(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'wr-iban' }));
  const step = () => stepOf(must(listVendorBills(t.ctx, { worklist: true, payWithinDays: 366 }), 'list'), vendorBillId);
  const { batchId } = mustBank(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId, amountMinor: 40000 }], executionDate: '2026-07-20', idempotencyKey: 'wr-b' }));
  t.store.db.prepare("UPDATE vendor_bill SET hold_reason = 'Ware fehlt' WHERE id = ?").run(vendorBillId);
  assert.equal(step(), 'run');
  t.store.db.prepare("UPDATE vendor_bill SET hold_reason = NULL WHERE id = ?").run(vendorBillId);
  mustBank(generatePain001(t.ctx, { batchId, idempotencyKey: 'wr-g' }));
  assert.equal(step(), 'run');
  mustBank(markBatchPaid(t.ctx, { batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'wr-m' }));
  assert.equal(step(), 'pay', 'the rest is open again');
});

test('a file on the bill is its paper', () => {
  const w = books();
  const id = w.draft();
  assert.equal(w.list().bills[0].work.noOriginal, true);
  const { file } = must(uploadFile(w.t.ctx, { filename: 'rechnung.txt', mime: 'text/plain', contentBase64: Buffer.from('Rechnung').toString('base64'), idempotencyKey: w.key() }), 'upload');
  must(linkFile(w.t.ctx, { fileId: file.id, entityKind: 'vendor_bill', entityId: id, idempotencyKey: w.key() }), 'link');
  assert.equal(w.list().bills[0].work.noOriginal, undefined);
});

test('a Garantierückbehalt: a draft owes its sum without it, and once released it is owed, in the list as on 2000', () => {
  const w = books();
  must(createAccount(w.t.ctx, { number: '2980', name: 'Garantierückbehalte', type: 'liability', idempotencyKey: w.key() }), 'account');
  must(settingsSet(w.t.ctx, { key: 'bills.retention_account', value: '2980', idempotencyKey: w.key() }), 'setting');
  const id = w.draft({ amountMinor: 1000000, retentionMinor: 100000 });
  assert.deepEqual(w.list().bills[0].work, { step: 'post', baseMinor: 900000, noOriginal: true });
  must(postVendorBill(w.t.ctx, { vendorBillId: id, idempotencyKey: w.key() }), 'post');
  w.pay(id, 900000);
  const { releaseBillId } = must(releaseBillRetention(w.t.ctx, { vendorBillId: id, date: '2026-07-10', dueDate: '2026-07-22', idempotencyKey: w.key() }), 'release');
  const agrees = (openMinor) => {
    const list = w.list();
    assert.deepEqual(list.bills.find((b) => b.id === releaseBillId).work, { step: openMinor === 0 ? 'paid' : 'pay', baseMinor: openMinor });
    assert.deepEqual([list.worklist.baseOwedMinor, list.baseTotalOpenMinor, list.onAccountMinor, list.reconciled], [openMinor, openMinor, 0, true]);
    assert.equal(payablesBalance(w.t.store, w.t.workspaceId), openMinor);
  };
  agrees(100000);
  w.pay(releaseBillId, 40000);
  agrees(60000);
  w.pay(releaseBillId, 60000);
  agrees(0);
});

test('euros paid ahead at another rate and set off later: nothing is owed, and only the difference of the rates stays on 2000', () => {
  const w = books();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.9500', asOf: '2026-07-01' });
  w.bill({ currency: 'EUR', amountMinor: 10000 });
  const { paymentId } = must(
    recordPayment(w.t.ctx, {
      direction: 'outgoing', date: '2026-07-10', amountMinor: 10000, currency: 'EUR', fxRate: '0.9700', bankAccountId: w.t.acc('1020'), counterpartyKind: 'supplier',
      counterpartyId: w.vendor, allocations: [], intent: PAYMENT_INTENTS.record, idempotencyKey: w.key(),
    }),
    'ahead',
  );
  const ahead = w.list();
  holds(w, ahead);
  assert.deepEqual(ahead.worklist.credits.map((c) => [c.paymentId, c.currency, c.baseMinor]), [[paymentId, 'EUR', -9700]]);
  must(allocatePayment(w.t.ctx, { paymentId, allocations: [{ vendorBillId: ahead.bills[0].id, amountMinor: 10000 }], intent: 'allocate_payment', idempotencyKey: w.key() }), 'set off');
  const page = w.list();
  holds(w, page);
  assert.deepEqual([page.worklist.baseOwedMinor, page.worklist.credits, payablesBalance(w.t.store, w.t.workspaceId), page.settlementDifferenceMinor], [0, [], -200, -200]);
});

test('credits leave a list that a day or an amount narrows', () => {
  const w = books();
  w.bill({ amountMinor: 5000 });
  w.credit(700);
  loose(w, 300);
  for (const narrowed of [{ from: '2026-07-01' }, { to: '2026-07-31' }, { minAmountMinor: 1 }]) assert.deepEqual(w.list(narrowed).worklist.credits, [], JSON.stringify(narrowed));
});

test('it stays inside its workspace, refuses a wrong horizon, and says nothing about a past day', () => {
  const w = books();
  w.bill();
  w.credit(500);
  loose(w, 400);
  const other = secondWorkspace(w.t);
  const theirs = must(listVendorBills(other.ctx ?? other, { worklist: true }), 'theirs');
  assert.deepEqual([theirs.bills, theirs.worklist.groups, theirs.worklist.credits, theirs.worklist.baseOwedMinor], [[], [], [], 0]);
  for (const payWithinDays of [-1, 1.5, 367, '7']) assert.equal(listVendorBills(w.t.ctx, { worklist: true, payWithinDays }).field, 'payWithinDays');
  assert.equal(listVendorBills(w.t.ctx, { worklist: 'yes' }).field, 'worklist');
  assert.equal(w.list({ openAsOf: '2026-07-10' }).worklist, undefined);
  assert.equal(must(listVendorBills(w.t.ctx, {}), 'plain').worklist, undefined);
});

test('a euro credit note takes off the francs it still stands for, used in part and paid back in part (D341)', () => {
  const w = books();
  seedRate(w.t.ctx, { currency: 'EUR', rate: '0.9500', asOf: '2026-07-01' });
  const id = w.bill({ currency: 'EUR', amountMinor: 50000 });
  const credit = w.credit(10000, { currency: 'EUR', fxRate: '0.9200' });
  let page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { pay: [1, 47500], credit: [1, -9200] });
  must(applyVendorCredit(w.t.ctx, { vendorCreditId: credit, applications: [{ vendorBillId: id, amountMinor: 4000 }], date: '2026-07-10', idempotencyKey: w.key() }), 'apply');
  page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page).credit, [1, -5520]);
});

test('a bill whose supplier owes a paper is held, until somebody lets it through (D342)', () => {
  const w = books();
  const id = w.bill();
  w.set('creditor_payments.vendor_papers', 'hold');
  must(setVendorPaper(w.t.ctx, { vendorId: w.vendor, name: 'Versicherungsnachweis', idempotencyKey: w.key() }), 'paper');
  let page = w.list();
  holds(w, page);
  assert.equal(stepOf(page, id), 'held');
  must(setVendorPaper(w.t.ctx, { vendorId: w.vendor, name: 'Versicherungsnachweis', receivedOn: '2026-07-18', idempotencyKey: w.key() }), 'arrived');
  page = w.list();
  holds(w, page);
  assert.equal(stepOf(page, id), 'pay');
});

test('a bill in parts stands where its next open part is due, with all that is open (D342)', () => {
  const w = books();
  w.set('bills.parts', 'on');
  const id = w.bill();
  must(setVendorBillParts(w.t.ctx, { vendorBillId: id, parts: [{ dueDate: '2026-07-20', amountMinor: 4000 }, { dueDate: '2026-09-20', amountMinor: 6000 }], idempotencyKey: w.key() }), 'parts');
  let page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { pay: [1, 10000] });
  w.pay(id, 4000);
  page = w.list();
  holds(w, page);
  assert.deepEqual(groupsOf(page), { later: [1, 6000] });
});
