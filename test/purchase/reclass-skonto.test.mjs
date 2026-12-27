// @ts-nocheck
/**
 * V12 (VAT benchmark, 26.12.2026): a bill that moves to another account takes the Skonto a payment already took
 * with it. Before, the cost moved and the Skonto stayed: a machine of 3'000.00 on 1500 with a Skonto of 60.00,
 * moved to 4400, left 1500 at minus 60.00 and 4400 at 3'000.00.
 *
 * The move of the Skonto is an entry of its own per payment, so reversing the payment takes exactly that move back.
 * Money path asserted here: every account the bill touched ends where it belongs after each step, the journal only
 * grows, a replay writes nothing, another company in the same database is not read and not written, and the move
 * cannot be taken back alone. Through the public verbs. Every book, name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `rs-${(n += 1)}`;

function book({ deps = freshDeps(), name = 'Schreinerei Auwald GmbH' } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-06-10T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  // The account side alone: the VAT line stays where it is (`reclass-vat-box.test.mjs` holds the other one).
  b.must('settings_set', { key: 'bills.reclass_vat_box', value: 'name' });
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  /** The balance of an account, straight off the lines of THIS company. */
  b.bal = (number) =>
    deps.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_line l
           JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? AND a.number = ?`,
      )
      .get(b.workspaceId, number).b;
  b.entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.workspaceId).n;
  b.lines = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(b.workspaceId).n;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  /** A bill of 3'243.00 gross (3'000.00 and 243.00 Vorsteuer) on `account`. */
  b.bill = (account = '1500', more = {}) =>
    b.must('record_expense', { vendorId: b.vendor, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: b.acc(account), description: 'Maschine', taxCode: 'VST-I', ...more }).vendorBillId;
  /** Pays bills in one payment, each with a Skonto of 60.00 net (64.86 with its Vorsteuer). */
  b.pay = (...billIds) =>
    b.must('record_payment', {
      direction: 'outgoing',
      date: '2026-05-25',
      amountMinor: billIds.length * (324_300 - 6_486),
      bankAccountId: b.acc('1020'),
      counterpartyKind: 'supplier',
      counterpartyId: b.vendor,
      intent: 'post_payment',
      allocations: billIds.map((vendorBillId) => ({ vendorBillId, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 })),
    }).paymentId;
  b.unpay = (paymentId) => b.must('reverse_payment', { paymentId, intent: 'reverse_payment', date: '2026-06-10' });
  b.reclass = (vendorBillId, account, more = {}) => b.run('reclassify_vendor_bill', { vendorBillId, expenseAccountId: b.acc(account), reason: 'falsches Konto', ...more });
  b.form = () => {
    const r = b.must('vat_return', { periodStart: '2026-04-01', periodEnd: '2026-06-30' });
    return JSON.stringify(r.lines);
  };
  return b;
}

test('V12: the Skonto a payment took moves with the bill, and the return reads no new figure', () => {
  const b = book();
  const bill = b.bill();
  b.pay(bill);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('1171'), b.bal('2000')], [294_000, 0, 23_814, 0]);
  const form = b.form();

  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.movedMinor, 300_000);
  assert.equal(r.skontoMovedMinor, 6_000);
  assert.equal(r.skontoEntryIds.length, 1);
  assert.equal(r.skontoLeft, undefined);
  // The defect: 1500 stood at minus 60.00 and 4400 at 3'000.00.
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('1171'), b.bal('2000')], [0, 294_000, 23_814, 0]);
  assert.equal(b.form(), form, 'the moves carry no code: no Ziffer changes');
  // One «umgebucht» in the history, not two: the Skonto move is no correction of the coding.
  const history = b.must('get_vendor_bill_history', { vendorBillId: bill }).events.filter((e) => e.kind === 'reclassify');
  assert.equal(history.length, 1);
  assert.equal(b.must('get_vendor_bill', { vendorBillId: bill }).vendorBill.expenseAccountId, b.acc('4400'));
});

test('the payment is reversed afterwards: the Skonto goes back with it, and a new payment books it on the new account', () => {
  const b = book();
  const bill = b.bill();
  const payment = b.pay(bill);
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));

  b.unpay(payment);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('1171'), b.bal('2000')], [0, 300_000, 24_300, -324_300], 'the cost stands whole on the new account');
  b.pay(bill);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('1171'), b.bal('2000')], [0, 294_000, 23_814, 0]);
});

test('moved twice, then payment reversed and bill voided: every account returns to zero', () => {
  const b = book();
  const bill = b.bill();
  const payment = b.pay(bill);
  assert.equal(b.reclass(bill, '4400').ok, true);
  const second = b.reclass(bill, '6500');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.skontoMovedMinor, 6_000);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('6500')], [0, 0, 294_000]);

  // Voiding a paid bill is refused, so a standing Skonto move never meets a void.
  assert.equal(b.run('void_vendor_bill', { vendorBillId: bill }).error, 'already_settled');
  b.unpay(payment);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('6500')], [0, 0, 300_000]);
  b.must('void_vendor_bill', { vendorBillId: bill, reason: 'doppelt erfasst' });
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('6500'), b.bal('1171'), b.bal('2000'), b.bal('1020')], [0, 0, 0, 0, 0, 0]);
});

test('two bills in one payment on one account: only the moved bill takes its Skonto along', () => {
  const b = book();
  const one = b.bill();
  const two = b.bill();
  const payment = b.pay(one, two);
  assert.equal(b.bal('1500'), 588_000);
  const r = b.reclass(one, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 6_000);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [294_000, 294_000]);
  b.unpay(payment);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [300_000, 300_000]);
});

test('a Skonto booked on the Skonto account (bills.skonto_account 4900) is not on the bill and stays', () => {
  const b = book();
  b.must('settings_set', { key: 'bills.skonto_account', value: '4900' });
  const bill = b.bill();
  b.pay(bill);
  const on4900 = b.bal('4900');
  assert.equal(on4900, -6_000);
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 0);
  assert.deepEqual(r.skontoEntryIds, []);
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('4900')], [0, 300_000, -6_000]);
});

test('a bill without a Skonto moves as before: one entry, no Skonto entry', () => {
  const b = book();
  const bill = b.bill();
  const before = b.entries();
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 0);
  assert.equal(b.entries(), before + 1);
  assert.equal(b.reclass(bill, '4400').error, 'invalid_input', 'nothing left to move');
});

test('idempotent on rows: the same call again answers the same and writes nothing', () => {
  const b = book();
  const bill = b.bill();
  b.pay(bill);
  const input = { vendorBillId: bill, expenseAccountId: b.acc('4400'), idempotencyKey: 'same-call' };
  const first = b.run('reclassify_vendor_bill', input);
  assert.equal(first.ok, true, JSON.stringify(first));
  const counts = [b.entries(), b.lines()];
  const again = b.run('reclassify_vendor_bill', input);
  assert.deepEqual(again, first);
  assert.deepEqual([b.entries(), b.lines()], counts);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [0, 294_000]);
});

test('append-only: the Skonto move is not taken back alone, and no line of an earlier entry changes', () => {
  const b = book();
  const bill = b.bill();
  const payment = b.pay(bill);
  const snapshot = () => JSON.stringify(b.deps.store.db.prepare('SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.rowid').all(b.workspaceId));
  const before = snapshot();
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(snapshot().startsWith(before.slice(0, -1)), true, 'earlier lines stand as they were');
  const alone = b.run('reverse_entry', { entryId: r.skontoEntryIds[0], date: '2026-06-10' });
  assert.equal(alone.ok, false, 'the move belongs to the bill and goes back with the payment only');
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [0, 294_000]);
  b.unpay(payment);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [0, 300_000]);
});

test('§H-TENANT: the same in another company of the same database is not read and not written', () => {
  const deps = freshDeps();
  const mine = book({ deps });
  const other = book({ deps, name: 'Velowerk Sihl GmbH' });
  const myBill = mine.bill();
  const otherBill = other.bill();
  mine.pay(myBill);
  const otherPayment = other.pay(otherBill);
  const otherCounts = [other.entries(), other.lines()];
  assert.equal(mine.reclass(otherBill, '4400').error, 'not_found');
  assert.equal(mine.reclass(myBill, '4400').ok, true);
  assert.deepEqual([other.entries(), other.lines()], otherCounts);
  assert.deepEqual([other.bal('1500'), other.bal('4400')], [294_000, 0]);
  // And the other way: its payment reversed takes none of my moves back.
  other.unpay(otherPayment);
  assert.deepEqual([mine.bal('1500'), mine.bal('4400')], [0, 294_000]);
});

/** The balance of an account on one cost centre (null: without one), straight off the lines of this company. */
const onCc = (b, number, costCenterId) =>
  b.deps.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.number = ? AND COALESCE(l.cost_center_id, '') = ?`,
    )
    .get(b.workspaceId, number, costCenterId ?? '').b;
const centres = (b) => [b.must('create_cost_center', { code: 'K1', name: 'Werkstatt' }).costCenterId, b.must('create_cost_center', { code: 'K2', name: 'Montage' }).costCenterId];

test('only the cost centre is named: the Skonto changes cost centre with the bill', () => {
  const b = book();
  const [k1, k2] = centres(b);
  const bill = b.bill('6500', { costCenterId: k1 });
  const payment = b.pay(bill);
  assert.deepEqual([onCc(b, '6500', k1), onCc(b, '6500', k2)], [294_000, 0]);
  const r = b.run('reclassify_vendor_bill', { vendorBillId: bill, costCenterId: k2 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 6_000);
  assert.deepEqual([onCc(b, '6500', k1), onCc(b, '6500', k2)], [0, 294_000]);
  b.unpay(payment);
  assert.deepEqual([onCc(b, '6500', k1), onCc(b, '6500', k2)], [0, 300_000]);
});

test('a Skonto on 4900 stays on 4900, and its cost centre follows the bill', () => {
  const b = book();
  b.must('settings_set', { key: 'bills.skonto_account', value: '4900' });
  const [k1, k2] = centres(b);
  const bill = b.bill('6500', { costCenterId: k1 });
  const payment = b.pay(bill);
  assert.deepEqual([onCc(b, '4900', k1), onCc(b, '4900', k2)], [-6_000, 0]);
  const r = b.run('reclassify_vendor_bill', { vendorBillId: bill, expenseAccountId: b.acc('4400'), costCenterId: k2 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 6_000);
  assert.deepEqual([onCc(b, '4900', k1), onCc(b, '4900', k2), onCc(b, '4400', k2), b.bal('6500')], [0, -6_000, 300_000, 0]);
  b.unpay(payment);
  assert.deepEqual([b.bal('4900'), onCc(b, '4400', k2), b.bal('6500')], [0, 300_000, 0]);
});

test('two bills on two cost centres of one account in one payment: not told apart, named, nothing moved', () => {
  const b = book();
  const [k1, k2] = centres(b);
  const one = b.bill('6500', { costCenterId: k1 });
  const two = b.bill('6500', { costCenterId: k2 });
  const payment = b.pay(one, two);
  const r = b.reclass(one, '6570');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 0);
  assert.deepEqual(r.skontoLeft, [{ paymentId: payment, reason: 'not_told_apart' }]);
  assert.deepEqual([b.bal('6500'), b.bal('6570')], [294_000 - 6_000, 300_000]);
});

test('a bill in another currency than the books: its Skonto stays and is named', () => {
  const b = book();
  const bill = b.bill('1500', { currency: 'EUR', fxRate: '0.95' });
  const payment = b.must('record_payment', {
    direction: 'outgoing', date: '2026-05-25', amountMinor: 324_300 - 6_486, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vendor,
    intent: 'post_payment', currency: 'EUR', fxRate: '0.95', allocations: [{ vendorBillId: bill, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
  }).paymentId;
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 0);
  assert.deepEqual(r.skontoLeft, [{ paymentId: payment, reason: 'foreign_currency' }]);
});

test('a posted credit note on the account the bill left is named and stays', () => {
  const b = book();
  const bill = b.bill();
  const credit = b.must('create_vendor_credit', { correctsBillId: bill, creditDate: '2026-05-20', amountMinor: 54_050 }).vendorCreditId;
  b.must('post_vendor_credit', { vendorCreditId: credit });
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.creditNotesLeft, [credit]);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [-50_000, 300_000]);
});

test('two part payments, each with its share of the Skonto: each move belongs to its payment', () => {
  const b = book();
  b.must('settings_set', { key: 'bills.skonto_part_payment', value: 'pro_rata' });
  const bill = b.bill();
  const part = () =>
    b.must('record_payment', {
      direction: 'outgoing', date: '2026-05-25', amountMinor: (324_300 - 6_486) / 2, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vendor,
      intent: 'post_payment', allocations: [{ vendorBillId: bill, amountMinor: (324_300 - 6_486) / 2, skontoMinor: 3_000 }],
    }).paymentId;
  const first = part();
  part();
  assert.deepEqual([b.bal('1500'), b.bal('2000')], [294_000, 0]);
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skontoMovedMinor, 6_000);
  assert.equal(r.skontoEntryIds.length, 2);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [0, 294_000]);
  b.unpay(first);
  assert.deepEqual([b.bal('1500'), b.bal('4400')], [0, 297_000]);
});
