// @ts-nocheck
/**
 * V12 (VAT benchmark, 26.12.2026), the second half: a bill with Vorsteuer on Ziffer 405 (investments) that moves to an
 * account of Ziffer 400 (material, goods, services) kept its code, so the return showed the deduction on the wrong
 * Ziffer (the total was right). The reclassification now names the code of the other Ziffer, and where the company
 * says so (`bills.reclass_vat_box` = `follow`) the same step corrects it. A Skonto a payment already took goes along,
 * so the payment need not be reversed first; reversing it later takes that part back.
 *
 * Asserted: the figures of the return and the VAT accounts after each step, the return of an earlier period stays as
 * it was, a replay writes nothing, another company in the same database is not touched. Through the public verbs.
 * Every book, name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `vb-${(n += 1)}`;

function book({ deps = freshDeps(), name = 'Schreinerei Auwald GmbH', method = 'effektiv', follow = false } = {}) {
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
  b.must('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}) });
  if (follow !== null) b.must('settings_set', { key: 'bills.reclass_vat_box', value: follow ? 'follow' : 'name' });
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  b.bal = (number) =>
    deps.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS b FROM journal_line l
           JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? AND a.number = ?`,
      )
      .get(b.workspaceId, number).b;
  b.entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.workspaceId).n;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  /** A bill of 3'243.00 gross (3'000.00 and 243.00 Vorsteuer). */
  b.bill = (account = '1500', taxCode = 'VST-I', more = {}) =>
    b.must('record_expense', { vendorId: b.vendor, billDate: '2026-05-17', dueDate: '2026-06-09', amountMinor: 324_300, amountIsGross: true, expenseAccountId: b.acc(account), description: 'Maschine', taxCode, ...more }).vendorBillId;
  /** Pays the bill with a Skonto of 60.00 net (64.86 with its Vorsteuer). */
  b.pay = (vendorBillId) =>
    b.must('record_payment', {
      direction: 'outgoing',
      date: '2026-05-25',
      amountMinor: 324_300 - 6_486,
      bankAccountId: b.acc('1020'),
      counterpartyKind: 'supplier',
      counterpartyId: b.vendor,
      intent: 'post_payment',
      allocations: [{ vendorBillId, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
    }).paymentId;
  b.reclass = (vendorBillId, account, more = {}) => b.run('reclassify_vendor_bill', { vendorBillId, expenseAccountId: b.acc(account), reason: 'falsches Konto', ...more });
  b.returned = (periodStart = '2026-04-01', periodEnd = '2026-06-30') => b.must('vat_return', { periodStart, periodEnd });
  /** [base, tax] of a Ziffer in the second quarter. */
  b.box = (code) => {
    const line = b.returned().lines.find((l) => l.code === code);
    return line === undefined ? [0, 0] : [line.baseMinor, line.taxMinor];
  };
  return b;
}

test('name: the move stands as before and the answer names the code of the other Ziffer', () => {
  const b = book();
  const bill = b.bill();
  const form = JSON.stringify(b.returned().lines);
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.vatCode, { stands: 'VST-I', standsFormLine: '405', proposed: 'VST-M', proposedFormLine: '400', vorsteuerMinor: 24_300, setting: 'bills.reclass_vat_box', by: 'setting', followed: false, verb: 'correct_vendor_bill_vat' });
  assert.deepEqual([b.bal('1171'), b.bal('1170')], [24_300, 0], 'no VAT account moves');
  assert.equal(JSON.stringify(b.returned().lines), form, 'no Ziffer changes');
  assert.equal(b.must('get_vendor_bill', { vendorBillId: bill }).vendorBill.taxCode, 'VST-I');
});

test('follow: the same call moves the deduction from Ziffer 405 to 400, the total stays', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  assert.deepEqual([b.box('405'), b.box('400')], [[300_000, 24_300], [0, 0]]);
  const total = b.returned().totalInputTaxMinor;

  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, true);
  assert.equal(typeof r.vatCode.entryId, 'string');
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [300_000, 24_300]]);
  assert.equal(b.returned().totalInputTaxMinor, total);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('1500'), b.bal('4400'), b.bal('2000')], [0, 24_300, 0, 300_000, -324_300]);
  assert.equal(b.returned().inputTaxCheck.kind, 'match');
  assert.equal(b.must('get_vendor_bill', { vendorBillId: bill }).vendorBill.taxCode, 'VST-M');
  const kinds = b.must('get_vendor_bill_history', { vendorBillId: bill }).events.map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => k === 'reclassify' || k === 'correct_vat').sort(), ['correct_vat', 'reclassify']);
});

test('V12, the case of the benchmark with follow: a Skonto taken goes along, and comes back when the payment is reversed', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  const payment = b.pay(bill);
  assert.deepEqual([b.box('405'), b.box('400')], [[294_000, 23_814], [0, 0]]);

  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, true);
  assert.equal(r.vatCode.skontoEntryIds.length, 1);
  // Before: 405 unchanged, 400 empty, 1500 at minus 60.00.
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [294_000, 23_814]]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('1500'), b.bal('4400'), b.bal('2000')], [0, 23_814, 0, 294_000, 0]);
  assert.equal(b.returned().inputTaxCheck.kind, 'match');
  assert.equal(b.returned().reconciled, true);

  b.must('reverse_payment', { paymentId: payment, intent: 'reverse_payment', date: '2026-06-10' });
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [300_000, 24_300]]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('1500'), b.bal('4400')], [0, 24_300, 0, 300_000]);
  b.pay(bill);
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [294_000, 23_814]]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('4400'), b.bal('2000')], [0, 23_814, 294_000, 0]);
  assert.equal(b.returned().inputTaxCheck.kind, 'match');
});

test('correct_vendor_bill_vat alone: 405 to 400 at the same rate takes a Skonto along; another rate still asks for the payment first', () => {
  const b = book();
  const bill = b.bill('6500');
  b.pay(bill);
  const other = b.run('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-I26' });
  assert.equal(other.error, 'old_code_in_use');
  assert.deepEqual([b.box('405'), b.bal('1171')], [[294_000, 23_814], 23_814]);

  const r = b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-M' });
  assert.equal(r.skontoEntryIds.length, 1);
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [294_000, 23_814]]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('6500')], [0, 23_814, 294_000]);
  // And back again: the Skonto follows every time.
  b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-I' });
  assert.deepEqual([b.box('405'), b.box('400')], [[294_000, 23_814], [0, 0]]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('6500')], [23_814, 0, 294_000]);
  assert.equal(b.returned().inputTaxCheck.kind, 'match');
});

test('a credit note on the bill still refuses the code: under follow the move stands and the refusal is named', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: bill });
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, false);
  assert.equal(r.vatCode.refusal.error, 'old_code_in_use');
  assert.deepEqual([b.bal('1500'), b.bal('4400'), b.bal('1171'), b.bal('1170')], [0, 300_000, 24_300, 0]);
});

test('nothing is named inside one Ziffer, for a bill without input tax, and under Saldo', () => {
  const b = book({ follow: true });
  const same = b.reclass(b.bill('6500'), '6570');
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.vatCode, undefined);
  const none = b.reclass(b.bill('1500', 'none'), '4400');
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.equal(none.vatCode, undefined);

  const s = book({ method: 'saldo', follow: true, name: 'Atelier Lindenhof GmbH' });
  const saldo = s.reclass(s.bill(), '4400');
  assert.equal(saldo.ok, true, JSON.stringify(saldo));
  assert.equal(saldo.vatCode, undefined);
});

test('the account\'s own default code wins over the seeded twin, and an own code without a default proposes nothing', () => {
  const b = book({ follow: true });
  b.must('vat_code_upsert', { code: 'VORM', kind: 'input', rateBp: 0, formLine: '400', label: 'Vorsteuer Material, eigener Code' });
  b.must('account_set_tax_default', { accountId: b.acc('4400'), taxCode: 'VORM' });
  const r = b.reclass(b.bill(), '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.proposed, 'VORM');
  assert.equal(r.vatCode.followed, true);
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [300_000, 24_300]]);

  // An own code on the bill, and the new account has no default: nothing is guessed.
  b.must('vat_code_upsert', { code: 'VORI', kind: 'input', rateBp: 0, formLine: '405', label: 'Vorsteuer Investitionen, eigener Code' });
  const own = b.reclass(b.bill('1500', 'VORI'), '4200');
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(own.vatCode, undefined);
});

test('the return of an earlier period stays as it was: the correction lands on its own day', () => {
  const b = book({ follow: true });
  const bill = b.bill('1500', 'VST-I', { billDate: '2026-02-17', dueDate: '2026-03-17' });
  const first = JSON.stringify(b.returned('2026-01-01', '2026-03-31'));
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, true);
  assert.equal(JSON.stringify(b.returned('2026-01-01', '2026-03-31')), first);
  // The second quarter takes 405 back and books 400: both periods together show the deduction once, on 400.
  assert.deepEqual([b.box('405'), b.box('400')], [[-300_000, -24_300], [300_000, 24_300]]);
});

test('idempotent on rows under follow: the same call again answers the same and writes nothing', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.pay(bill);
  const input = { vendorBillId: bill, expenseAccountId: b.acc('4400'), idempotencyKey: 'same-follow' };
  const first = b.run('reclassify_vendor_bill', input);
  assert.equal(first.ok, true, JSON.stringify(first));
  const count = b.entries();
  assert.deepEqual(b.run('reclassify_vendor_bill', input), first);
  assert.equal(b.entries(), count);
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [294_000, 23_814]]);
});

test('§H-TENANT: follow in another company of the same database does not correct my code', () => {
  const deps = freshDeps();
  const mine = book({ deps });
  const other = book({ deps, name: 'Velowerk Sihl GmbH', follow: true });
  const otherBill = other.bill();
  const r = mine.reclass(mine.bill(), '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, false);
  assert.deepEqual([mine.bal('1171'), mine.bal('1170')], [24_300, 0]);
  assert.deepEqual([other.bal('1171'), other.bal('1170'), other.bal('4400')], [24_300, 0, 0]);
  assert.equal(mine.run('correct_vendor_bill_vat', { vendorBillId: otherBill, taxCode: 'VST-M' }).error, 'not_found');
});

test('the setting is a person\'s: an agent seat cannot switch follow on', () => {
  const b = book({ follow: false });
  b.deps.actor = 'agent';
  const r = b.run('settings_set', { key: 'bills.reclass_vat_box', value: 'follow' });
  assert.equal(r.ok, false, JSON.stringify(r));
  b.deps.actor = 'studio';
  assert.equal(b.reclass(b.bill(), '4400').vatCode.followed, false);
});

test('with a Skonto taken, the other Ziffer at ANOTHER rate still asks for the payment first', () => {
  const b = book();
  const bill = b.bill('6500');
  b.pay(bill);
  assert.equal(b.run('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-M26' }).error, 'old_code_in_use');
  assert.deepEqual([b.bal('1171'), b.bal('1170')], [23_814, 0]);
});

test('a payment that was reversed carries nothing: only the bill changes Ziffer', () => {
  const b = book();
  const bill = b.bill('6500');
  const payment = b.pay(bill);
  b.must('reverse_payment', { paymentId: payment, intent: 'reverse_payment', date: '2026-06-10' });
  const r = b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-M' });
  assert.deepEqual(r.skontoEntryIds, []);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('6500')], [0, 24_300, 300_000]);
});

test('a payment run that plans a Skonto still refuses the code, and a bill in another currency too', () => {
  const b = book();
  // The IBAN is the published sample of the Swiss standard, not an account of anybody.
  const iban = 'CH9300762011623852957';
  const bank = b.must('create_bank_account', { name: 'Kontokorrent', iban, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.must('set_creditor_bank_profile', { vendorId: b.vendor, iban });
  const planned = b.bill('1500', 'VST-I', { dueDate: '2026-07-09' });
  b.must('create_payment_batch', { bankAccountId: bank, items: [{ vendorBillId: planned, skontoMinor: 6_000, skontoReason: 'abgemacht' }], executionDate: '2026-06-15' });
  const run = b.run('correct_vendor_bill_vat', { vendorBillId: planned, taxCode: 'VST-M' });
  assert.equal(run.error, 'old_code_in_use');
  assert.equal(typeof run.batchId, 'string');

  const eur = b.bill('1500', 'VST-I', { currency: 'EUR', fxRate: '0.95' });
  b.must('record_payment', {
    direction: 'outgoing', date: '2026-05-25', amountMinor: 324_300 - 6_486, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vendor,
    intent: 'post_payment', currency: 'EUR', fxRate: '0.95', allocations: [{ vendorBillId: eur, amountMinor: 324_300 - 6_486, skontoMinor: 6_000 }],
  });
  assert.equal(b.run('correct_vendor_bill_vat', { vendorBillId: eur, taxCode: 'VST-M' }).error, 'old_code_in_use');
});

test('follow never changes the amount of the deduction: a bill whose Vorsteuer was typed from the paper is named, not corrected', () => {
  const b = book({ follow: true });
  b.must('settings_set', { key: 'bills.vat_change_max_rappen', value: 5 });
  const bill = b.bill('1500', 'VST-I', { taxAmountMinor: 24_303 });
  assert.equal(b.bal('1171'), 24_303);
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, false);
  assert.equal(r.vatCode.refusal.error, 'changes_deduction');
  assert.equal(r.vatCode.refusal.vorsteuerDeltaMinor, -3);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('4400')], [24_303, 0, 299_997]);
});

const audits = (b, action) => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = ?').get(b.workspaceId, action).n;

test('the default of a new company takes the VAT line along (picked 26.12.2026)', () => {
  const b = book({ follow: null });
  const r = b.reclass(b.bill(), '4400');
  assert.equal(r.vatCode.followed, true);
  assert.equal(r.vatCode.by, 'setting');
  assert.deepEqual([b.box('405'), b.box('400')], [[0, 0], [300_000, 24_300]]);
  assert.equal(audits(b, 'reclass_vat_box_once'), 0);
});

test('vatBox decides one move against the setting, both ways, and that is on record; the setting stays', () => {
  const stays = book({ follow: true });
  const kept = stays.reclass(stays.bill(), '4400', { vatBox: 'name' });
  assert.deepEqual([kept.vatCode.followed, kept.vatCode.by], [false, 'call']);
  assert.deepEqual([stays.bal('1171'), stays.bal('1170'), stays.bal('4400')], [24_300, 0, 300_000]);
  assert.equal(audits(stays, 'reclass_vat_box_once'), 1);
  assert.equal(stays.reclass(stays.bill(), '4400').vatCode.followed, true, 'the next move goes by the setting');

  const goes = book({ follow: false });
  const moved = goes.reclass(goes.bill(), '4400', { vatBox: 'follow' });
  assert.deepEqual([moved.vatCode.followed, moved.vatCode.by], [true, 'call']);
  assert.deepEqual([goes.bal('1171'), goes.bal('1170')], [0, 24_300]);
  assert.equal(audits(goes, 'reclass_vat_box_once'), 1);
});

test('vatBox that says what the setting says is no exception; one that means nothing here changes nothing; another word is refused before anything is booked', () => {
  const b = book({ follow: true });
  assert.equal(b.reclass(b.bill(), '4400', { vatBox: 'follow' }).vatCode.by, 'call');
  const same = b.reclass(b.bill('6500'), '6570', { vatBox: 'name' });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.vatCode, undefined);
  assert.equal(audits(b, 'reclass_vat_box_once'), 0);
  const count = b.entries();
  const wrong = b.reclass(b.bill('1500'), '4400', { vatBox: '400' });
  assert.deepEqual([wrong.error, wrong.field], ['invalid_input', 'vatBox']);
  assert.equal(b.entries(), count + 1, 'only the new bill itself');
});

test('vendor_bill_reclass_vat says before the booking what the booking then does, and books nothing', () => {
  for (const follow of [true, false]) {
    const b = book({ follow });
    const bill = b.bill();
    const count = b.entries();
    const asked = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') });
    assert.deepEqual(asked.vatCode, { stands: 'VST-I', standsFormLine: '405', proposed: 'VST-M', proposedFormLine: '400', vorsteuerMinor: 24_300, follows: follow, setting: 'bills.reclass_vat_box' });
    assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('1520') }).vatCode, null);
    assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('1500') }).vatCode, null);
    assert.equal(b.entries(), count);
    assert.equal(b.reclass(bill, '4400').vatCode.followed, follow);
  }
});

test('vendor_bill_reclass_vat names why the line cannot go along, the same refusal the booking names', () => {
  const b = book({ follow: true });
  b.must('settings_set', { key: 'bills.vat_change_max_rappen', value: 5 });
  const typed = b.bill('1500', 'VST-I', { taxAmountMinor: 24_303 });
  const credited = b.bill();
  b.must('create_vendor_credit', { creditDate: '2026-05-20', amountMinor: 10_810, correctsBillId: credited });
  for (const [bill, error] of [[typed, 'changes_deduction'], [credited, 'old_code_in_use']]) {
    const asked = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode;
    assert.deepEqual([asked.follows, asked.refusal.error], [false, error]);
    const done = b.reclass(bill, '4400', { vatBox: 'follow' }).vatCode;
    assert.deepEqual(done.refusal, asked.refusal);
    assert.equal(done.followed, false);
  }
});

test('§H-TENANT: vendor_bill_reclass_vat reads neither another company\'s bill nor its account', () => {
  const deps = freshDeps();
  const mine = book({ deps });
  const other = book({ deps, name: 'Velowerk Sihl GmbH' });
  assert.equal(mine.run('vendor_bill_reclass_vat', { vendorBillId: other.bill(), expenseAccountId: mine.acc('4400') }).error, 'not_found');
  assert.equal(mine.run('vendor_bill_reclass_vat', { vendorBillId: mine.bill(), expenseAccountId: other.acc('4400') }).ok, false);
});

test('the ledger refuses the VAT entry itself: the move stands alone, the refusal is named, no half of the step stays', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.pay(bill);
  // Somebody renumbered 1171: the plan is fine, the ledger then refuses the entry.
  b.deps.store.db.prepare("UPDATE account SET number = '1179' WHERE workspace_id = ? AND number = '1171'").run(b.workspaceId);
  const rows = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_correction WHERE workspace_id = ?').get(b.workspaceId).n;
  const count = b.entries();
  const r = b.reclass(bill, '4400');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, false);
  assert.equal(r.vatCode.refusal.error, 'vat_trace_unreconciled');
  assert.equal(b.entries(), count + 2, 'the move and its Skonto');
  assert.equal(rows(), 2);
  assert.deepEqual([b.bal('1179'), b.bal('1170'), b.bal('4400')], [23_814, 0, 294_000]);
  assert.equal(audits(b, 'correct_vat'), 0);
});

test('a move inside one Ziffer keeps a code somebody chose against it: named, not corrected unasked; the call can say it', () => {
  const b = book({ follow: true });
  const bill = b.bill('6500', 'VST-M');
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('6570') }).vatCode.follows, false);
  const kept = b.reclass(bill, '6570');
  assert.deepEqual([kept.vatCode.followed, kept.vatCode.proposed, kept.vatCode.refusal], [false, 'VST-I', undefined]);
  assert.deepEqual([b.bal('1170'), b.bal('1171')], [24_300, 0]);
  const said = b.reclass(bill, '6500', { vatBox: 'follow' });
  assert.equal(said.vatCode.followed, true);
  assert.deepEqual([b.bal('1170'), b.bal('1171')], [0, 24_300]);
  assert.equal(audits(b, 'reclass_vat_box_once'), 1);
});

test('the account\'s own default code says its Ziffer: a move to an account of the same chart group with another default follows', () => {
  const b = book({ follow: true });
  b.must('account_set_tax_default', { accountId: b.acc('6570'), taxCode: 'VST-M' });
  const r = b.reclass(b.bill('6500', 'VST-I'), '6570');
  assert.deepEqual([r.vatCode.proposed, r.vatCode.followed], ['VST-M', true]);
});

test('with a Skonto taken the answer says what moves, before and after: 238.14, not the 243.00 of the bill', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.pay(bill);
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode.vorsteuerMinor, 23_814);
  assert.equal(b.reclass(bill, '4400').vatCode.vorsteuerMinor, 23_814);
  assert.deepEqual([b.bal('1171'), b.bal('1170')], [0, 23_814]);
});

test('the amount is the one that stands today: after a correction to another rate, not the one of the bill as it was booked', () => {
  const b = book({ follow: true });
  const bill = b.bill('1500', 'VST-I26');
  const booked = b.bal('1171');
  b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-I' });
  assert.notEqual(booked, 24_300);
  const asked = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode;
  assert.deepEqual([asked.vorsteuerMinor, asked.follows, asked.refusal], [24_300, true, undefined]);
  const r = b.reclass(bill, '4400');
  assert.deepEqual([r.vatCode.vorsteuerMinor, r.vatCode.followed], [24_300, true], JSON.stringify(r.vatCode));
  assert.deepEqual([b.bal('1171'), b.bal('1170')], [0, 24_300]);
});

const dayOf = (b, entryId) => b.deps.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(b.workspaceId, entryId).date;

test('the VAT step is booked on the day the call names, like the move itself', () => {
  const b = book({ follow: true });
  const bill = b.bill('1500', 'VST-I', { billDate: '2026-02-17', dueDate: '2026-03-17' });
  const r = b.reclass(bill, '4400', { date: '2026-03-30' });
  assert.equal(r.vatCode.followed, true, JSON.stringify(r));
  assert.deepEqual([dayOf(b, r.entryId), dayOf(b, r.vatCode.entryId)], ['2026-03-30', '2026-03-30']);
  const first = b.returned('2026-01-01', '2026-03-31').lines;
  assert.equal(first.find((l) => l.code === '400').taxMinor, 24_300);
  assert.equal(first.find((l) => l.code === '405')?.taxMinor ?? 0, 0);
});

test('booked in a year under Saldosteuersatz: the question and the booking refuse the VAT step, no Vorsteuer moves, and the next settlement goes through', () => {
  const b = book({ follow: true });
  const bill = b.bill('1500', 'VST-I', { billDate: '2026-02-17', dueDate: '2026-03-17' });
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  const move = { vendorBillId: bill, expenseAccountId: b.acc('4400') };
  const asked = b.must('vendor_bill_reclass_vat', move).vatCode;
  assert.deepEqual([asked.follows, asked.refusal.error, asked.refusal.method, asked.refusal.day], [false, 'vat_method_without_input_tax', 'saldo', '2027-02-10']);
  // On a day of the old method the line still goes along.
  assert.equal(b.must('vendor_bill_reclass_vat', { ...move, date: '2026-12-31' }).vatCode.follows, true);
  const said = b.reclass(bill, '4400', { vatBox: 'follow' });
  assert.equal(said.ok, true, JSON.stringify(said));
  assert.deepEqual([said.vatCode.followed, said.vatCode.refusal], [false, asked.refusal]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('4400'), b.bal('1500')], [24_300, 0, 300_000, 0]);
  const inYear = b.deps.store.db
    .prepare("SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.date >= '2027-01-01' AND a.number IN ('1170', '1171')")
    .get(b.workspaceId).n;
  assert.equal(inYear, 0, 'no Vorsteuer account moves in the Saldo year');
});

test('the question before the booking refuses what the booking refuses: a reserved, archived or unknown account, a locked month', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.must('archive_account', { accountId: b.acc('4200') });
  b.must('close_month', { period: '2026-05' });
  for (const [account, more, error] of [['1170', {}, 'needs_account'], ['2000', {}, 'needs_account'], ['4200', {}, 'needs_account'], ['4400', { date: '2026-05-20' }, 'period_locked'], ['4400', { date: '20.05.2026' }, 'invalid_input']]) {
    const asked = b.run('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc(account), ...more });
    const done = b.reclass(bill, account, more);
    assert.deepEqual([asked.error, done.error], [error, error], `${account} ${JSON.stringify([asked, done]).slice(0, 400)}`);
    assert.deepEqual([asked.field, asked.reason, asked.period], [done.field, done.reason, done.period]);
  }
});

test('the month of the booking has a filed return: the move goes in, the VAT step is refused and named, before and after', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  // What a filing leaves behind on a month (`vat_filed`), without the way there.
  b.must('close_month', { period: '2026-05' });
  b.deps.store.db.prepare("UPDATE period_lock SET kind = 'hard', reason = 'vat_filed', own_kind = 'none' WHERE workspace_id = ? AND period = '2026-05'").run(b.workspaceId);
  const asked = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400'), date: '2026-05-31' }).vatCode;
  assert.deepEqual([asked.follows, asked.refusal.error], [false, 'period_locked']);
  const r = b.reclass(bill, '4400', { date: '2026-05-31' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.vatCode.refusal, asked.refusal);
  assert.deepEqual([b.bal('4400'), b.bal('1171'), b.bal('1170')], [300_000, 24_300, 0]);
});

test('the second half of the VAT step fails: its first entry goes with it, the move stands', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.pay(bill);
  const count = b.entries();
  // The bill's own VAT entry goes in; then 1170 is gone when the Skonto's entry asks for it.
  b.deps.store.db.exec(`CREATE TRIGGER second_half AFTER INSERT ON vendor_bill_correction WHEN NEW.kind = 'vat' AND NEW.workspace_id = '${b.workspaceId}'
    BEGIN UPDATE account SET number = '1179' WHERE workspace_id = NEW.workspace_id AND number = '1170'; END`);
  const r = b.reclass(bill, '4400');
  b.deps.store.db.exec('DROP TRIGGER second_half');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vatCode.followed, false, JSON.stringify(r.vatCode));
  assert.equal(typeof r.vatCode.refusal.error, 'string');
  assert.equal(b.entries(), count + 2, 'the move and its Skonto, no half of the VAT step');
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('4400')], [23_814, 0, 294_000]);
  assert.equal(b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM account WHERE workspace_id = ? AND number = '1170'").get(b.workspaceId).n, 1, 'what the step changed on the way is back too');
  assert.equal(b.must('get_vendor_bill', { vendorBillId: bill }).vendorBill.taxCode, 'VST-I');
  assert.equal(audits(b, 'correct_vat'), 0);
});

test('booked after the end of the VAT duty: the VAT step is refused and named, before and after, and no Vorsteuer moves', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  b.must('vat_configure', { method: 'none', timing: 'soll', registered: false, methodChange: { validFrom: '2027-01-01' } });
  const move = { vendorBillId: bill, expenseAccountId: b.acc('4400') };
  const asked = b.must('vendor_bill_reclass_vat', move).vatCode;
  assert.deepEqual([asked.follows, asked.refusal.error, asked.refusal.day], [false, 'vat_outside_duty', '2027-02-10']);
  const r = b.reclass(bill, '4400', { vatBox: 'follow' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.vatCode.followed, r.vatCode.refusal], [false, asked.refusal]);
  assert.deepEqual([b.bal('1171'), b.bal('1170'), b.bal('4400')], [24_300, 0, 300_000]);
});

test('a Skonto whose payment was reversed is no longer off the amount that moves', () => {
  const b = book({ follow: true });
  const bill = b.bill();
  b.must('reverse_payment', { paymentId: b.pay(bill), intent: 'reverse_payment', date: '2026-06-10' });
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode.vorsteuerMinor, 24_300);
  assert.equal(b.reclass(bill, '4400').vatCode.vorsteuerMinor, 24_300);
});

// --- a day under Saldo, by hand (27.12.2026) ---------------------------------------------------------------------------

const toSaldo = (b) => {
  b.deps.clock = fixedClock('2027-02-10T09:00:00.000Z');
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
};

test('correct_vendor_bill_vat by hand on a day under Saldo: refused with the way out, nothing booked; on an open day before the change it goes in', () => {
  const b = book();
  const bill = b.bill();
  toSaldo(b);
  const count = b.entries();
  for (const taxCode of ['VST-M', 'VST-I26', 'none']) {
    const r = b.run('correct_vendor_bill_vat', { vendorBillId: bill, taxCode });
    assert.deepEqual([r.error, r.method, r.day], ['vat_method_without_input_tax', 'saldo', '2027-02-10'], taxCode);
  }
  assert.equal(b.entries(), count);
  const before = b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-M', date: '2026-12-31' });
  assert.equal(dayOf(b, before.entryId), '2026-12-31');
  assert.deepEqual([b.bal('1171'), b.bal('1170')], [0, 24_300]);
});

test('from a code without tax to one that deducts on a day under Saldo: refused as well', () => {
  const b = book();
  const bill = b.bill('1500', 'none');
  toSaldo(b);
  assert.equal(b.run('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-I' }).error, 'vat_method_without_input_tax');
  assert.equal(b.bal('1171'), 0);
});

// --- a bill of several lines (27.12.2026) -----------------------------------------------------------------------------

/** Lines of [account, code, gross], the head on the first one's account. */
const lined = (b, ...lines) =>
  b.must('post_vendor_bill', {
    vendorBillId: b.must('create_vendor_bill', {
      vendorId: b.vendor, billDate: '2026-05-17', dueDate: '2026-06-09', amountIsGross: true,
      lines: lines.map(([account, taxCode, amountMinor], i) => ({ text: `Position ${i + 1}`, amountMinor, taxCode, accountId: b.acc(account) })),
    }).vendorBillId,
  }).vendorBillId;

test('several lines, the head already on the new account: the line that moves is named with its Vorsteuer, before and after', () => {
  for (const follow of [true, false]) {
    const b = book({ follow });
    const bill = lined(b, ['4400', 'VST-M', 108_100], ['1500', 'VST-I', 324_300]);
    const asked = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode;
    assert.deepEqual(
      [asked.stands, asked.standsFormLine, asked.proposed, asked.proposedFormLine, asked.vorsteuerMinor, asked.follows, asked.refusal.error, asked.refusal.reason],
      ['VST-I', '405', 'VST-M', '400', 24_300, false, 'unsupported', 'bill_with_lines'],
    );
    const r = b.reclass(bill, '4400');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.vatCode.vorsteuerMinor, r.vatCode.followed, r.vatCode.verb, r.vatCode.refusal], [24_300, false, undefined, asked.refusal]);
    assert.deepEqual([b.bal('4400'), b.bal('1500'), b.bal('1171'), b.bal('1170')], [400_000, 0, 24_300, 8_100]);
    // Everything sits on the new account now: back on 1500 it is the other line that would stand wrong.
    const back = b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('1500') }).vatCode;
    assert.deepEqual([back.stands, back.proposed, back.vorsteuerMinor], ['VST-M', 'VST-I', 8_100]);
  }
});

test('several lines on one code: named with the whole Vorsteuer and refused; lines that fit the new account say nothing', () => {
  const b = book({ follow: true });
  const one = lined(b, ['1500', 'VST-I', 108_100], ['1520', 'VST-I', 54_050]);
  const r = b.reclass(one, '4400');
  assert.deepEqual([r.vatCode.vorsteuerMinor, r.vatCode.followed, r.vatCode.refusal.reason], [12_150, false, 'between_400_and_405']);
  const fits = b.reclass(lined(b, ['4400', 'VST-M', 108_100], ['4200', 'VST-M', 54_050]), '4400');
  assert.equal(fits.ok, true, JSON.stringify(fits));
  assert.equal(fits.vatCode, undefined);
});

// --- a bill in another currency (27.12.2026) --------------------------------------------------------------------------

test('a bill in EUR: after the move and its VAT step nothing is left on the old account, the old VAT account or the old Ziffer', () => {
  const b = book({ follow: true });
  const base = (number) =>
    b.deps.store.db
      .prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ?`)
      .pluck()
      .get(b.workspaceId, number);
  // Amounts whose parts round another way when they are converted again (10'144 and 10'829 left 0.01 before).
  for (const amountMinor of [10_144, 10_829, 10_007, 33_333, 77_777, 101]) {
    const bill = b.bill('1500', 'VST-I', { amountMinor, currency: 'EUR', fxRate: '0.9537' });
    const [tax, cost, owed] = [base('1171'), base('1500'), base('2000')];
    const was = [base('1170'), base('4400')];
    const r = b.reclass(bill, '4400');
    assert.equal(r.vatCode.followed, true, JSON.stringify(r));
    assert.deepEqual([base('1171'), base('1500'), base('2000')], [0, 0, owed], String(amountMinor));
    assert.deepEqual([base('1170') - was[0], base('4400') - was[1]], [tax, cost], `${amountMinor}: exactly what stood before`);
    assert.deepEqual(b.box('405'), [0, 0]);
    // And back again, by the two verbs, still without a rest.
    b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'VST-I' });
    b.reclass(bill, '1500', { vatBox: 'name' });
    assert.deepEqual([base('1171'), base('1500')], [tax, cost]);
    b.must('void_vendor_bill', { vendorBillId: bill, reason: 'Test' });
    assert.deepEqual([base('1171'), base('1500'), base('1170'), base('4400')], [0, 0, 0, 0]);
  }
  assert.equal(b.returned().inputTaxCheck.kind, 'match');
});

test('a bill in EUR of several lines and cost centres keeps its worth in francs through a correction to another rate', () => {
  const b = book();
  const cc = b.must('create_cost_center', { code: 'W1', name: 'Werkstatt' });
  const id = cc.costCenter?.id ?? cc.costCenterId;
  const bill = b.must('create_vendor_bill', {
    vendorId: b.vendor, billDate: '2026-05-17', dueDate: '2026-06-09', amountIsGross: true, currency: 'EUR', fxRate: '0.9537',
    lines: [
      { text: 'Holz', amountMinor: 10_144, taxCode: 'VST-M', accountId: b.acc('4400') },
      { text: 'Leim', amountMinor: 10_829, taxCode: 'VST-M', accountId: b.acc('4200'), costCenterId: id },
      { text: 'Rabatt', kind: 'discount', amountMinor: 333, taxCode: 'VST-M', accountId: b.acc('4400') },
    ],
  }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: bill });
  const worth = () =>
    b.deps.store.db
      .prepare(`SELECT a.number AS n, SUM(l.base_debit_minor - l.base_credit_minor) AS b, SUM(l.debit_minor - l.credit_minor) AS t FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? GROUP BY a.number HAVING b <> 0 OR t <> 0 ORDER BY a.number`)
      .raw()
      .all(b.workspaceId);
  const first = worth();
  b.must('correct_vendor_bill_vat', { vendorBillId: bill, taxCode: 'none' });
  assert.equal(worth().find(([n]) => n === '1170'), undefined, 'the tax is out, in both currencies');
  assert.deepEqual(worth().find(([n]) => n === '2000'), first.find(([n]) => n === '2000'));
  assert.equal(worth().reduce((n, [, x]) => n + x, 0), 0);
});

test('several lines moved together to a third account: asked again, both are judged from where they sit now', () => {
  const b = book({ follow: true });
  const bill = lined(b, ['4400', 'VST-M', 108_100], ['1500', 'VST-I', 324_300]);
  b.reclass(bill, '6500');
  // The second line came from 1500; it sits on 6500 now, so a move back to 1500 moves it and the first one alone stands wrong.
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('1500') }).vatCode.vorsteuerMinor, 8_100);
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('4400') }).vatCode.vorsteuerMinor, 24_300);
  assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId: bill, expenseAccountId: b.acc('6500') }).vatCode, null);
});
