/**
 * B1 (ERP-ERRORS-2312): once money of a Bankkonto stands on its ledger account, currency and ledger account are fixed, so its
 * bookings never split over two accounts. The rule: docs/planning/lane-rulings/bank-account-link-design.md. Every name, IBAN
 * and amount is invented (published samples).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { eurBook } from '../support/fx-year-end.mjs';
import { camt } from './bank-inbox-support.mjs';
import { getBankAccount, updateBankAccount } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { payrollAdvancePost } from '../../dist/core/payroll/payout.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { book as payrollBook, must, pay } from '../payroll/lohn-l1c-support.mjs';

const CHF = 'CH9300762011623852957';
const SECOND = 'CH5604835012345678009';
const NO_LINK = ['currency', 'ledgerAccountId'];

function francs({ beside } = {}) {
  const b = eurBook({ at: '2026-07-31', bank: false, ...(beside === undefined ? {} : { beside }) });
  b.must('create_account', { number: '9100', name: 'Eröffnungsbilanz', type: 'equity' });
  b.must('create_account', { number: '1021', name: 'Zweites Konto', type: 'asset' });
  b.bank = b.must('create_bank_account', { name: 'Franken', iban: CHF, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.update = (fields, bank = b.bank) => b.call('update_bank_account', { bankAccountId: bank, ...fields });
  b.locked = (bank = b.bank) => b.must('get_bank_account', { bankAccountId: bank }).bankAccount.locked ?? {};
  b.second = (account = '1020', currency = 'CHF') =>
    b.must('create_bank_account', { name: 'Zweites', iban: SECOND, currency, ledgerAccountId: b.acc(account) }).bankAccountId;
  b.import = (statementId, entries, { bank = b.bank, iban = CHF, currency = 'CHF' } = {}) =>
    b.must('import_camt', { bankAccountId: bank, xml: camt({ statementId, iban, currency, entries }) });
  b.line = (ref) => b.must('list_bank_inbox', { status: 'all' }).lines.find((l) => l.entryRef === ref);
  b.book = (ref, number, key = `book-${ref}`) =>
    b.must('book_bank_line', {
      bankTxnId: b.line(ref).bankTxnId,
      target: { kind: 'accounts', legs: [{ accountId: b.acc(number), amountMinor: Math.abs(b.line(ref).amountMinor) }] },
      idempotencyKey: key,
    });
  b.takeBack = (ref, key = `back-${ref}`) => b.must('reopen_bank_line', { bankTxnId: b.line(ref).bankTxnId, reason: 'Test', idempotencyKey: key });
  b.hand = (debit, credit, amountMinor, key = 'von Hand') =>
    b.must('post_entry', { date: '2026-07-10', description: 'von Hand', source: 'manual', lines: [{ account: b.acc(debit), debit: amountMinor }, { account: b.acc(credit), credit: amountMinor }], idempotencyKey: key }).entryId;
  b.balance = (number) =>
    b.db.prepare("SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?").get(b.workspaceId, b.acc(number)).n;
  return b;
}

/** Both fields are refused with this reason, and the refused call changes nothing. */
function held(b, reason, bank = b.bank) {
  assert.deepEqual(Object.keys(b.locked(bank)).filter((f) => f !== 'iban').sort(), NO_LINK);
  const before = b.must('get_bank_account', { bankAccountId: bank }).bankAccount;
  for (const [field, value] of [['currency', 'USD'], ['ledgerAccountId', b.acc('1021')]]) {
    const r = b.update({ name: 'Anders', [field]: value }, bank);
    assert.deepEqual([r.error, r.field, r.reason], ['account_in_use', field, reason]);
    assert.ok(typeof r.entryId === 'string' && /^2026-/.test(r.entryDate), 'the entry is named');
  }
  assert.deepEqual(b.must('get_bank_account', { bankAccountId: bank }).bankAccount, before);
}

test('B1: nothing booked, nothing held: lines alone leave currency and ledger account free', () => {
  const b = francs();
  assert.deepEqual(b.locked(), {});
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  assert.deepEqual(b.locked(), {});
  assert.equal(b.update({ ledgerAccountId: b.acc('1021') }).ok, true);
  b.book('L1', '6500');
  assert.deepEqual([b.balance('1020'), b.balance('1021')], [0, -3300], 'the whole account lies on the corrected ledger account');
});

test('B1: a booked line holds both, the way out is take back, correct, book again', () => {
  const b = francs();
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  b.book('L1', '6500');
  held(b, 'booked');
  assert.equal(b.update({ name: 'Anderer Name', currency: 'CHF', ledgerAccountId: b.acc('1020') }).ok, true, 'unchanged values are no change');
  b.takeBack('L1');
  assert.deepEqual(b.locked(), {});
  assert.equal(b.update({ ledgerAccountId: b.acc('1021') }).ok, true);
  b.book('L1', '6500', 'again');
  assert.deepEqual([b.balance('1020'), b.balance('1021')], [0, -3300]);
  held({ ...b, acc: (n) => b.acc(n === '1021' ? '1020' : n) }, 'booked');
});

test('B1: an entry of the past does not hold an account registered today, once a line claims it it does', () => {
  const b = francs();
  const old = b.hand('6500', '1020', 3300, 'alt');
  b.db.exec('DROP TRIGGER IF EXISTS journal_entry_no_update_posted; DROP TRIGGER IF EXISTS journal_entry_immutable');
  for (const { name } of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_entry'").all()) b.db.exec(`DROP TRIGGER "${name}"`);
  b.db.prepare("UPDATE journal_entry SET created_at = '2026-07-11T08:00:00.000Z' WHERE id = ?").run(old);
  assert.deepEqual(b.locked(), {});
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT', date: '2026-07-10' }]);
  b.must('book_bank_line', { bankTxnId: b.line('L1').bankTxnId, target: { kind: 'existing_entry', entryId: old }, idempotencyKey: 'match' });
  held(b, 'booked');
});

test('B1: a transfer booked from the other account holds the receiving one too', () => {
  const b = francs();
  const other = b.second('1021');
  b.import('T', [{ ref: 'T1', amountMinor: 50000, cd: 'DBIT' }]);
  b.book('T1', '1021');
  assert.equal(b.locked().ledgerAccountId.reason, 'booked');
  assert.equal(b.locked(other).ledgerAccountId.reason, 'unproven_booking');
  assert.equal(b.update({ ledgerAccountId: b.acc('1020') }, other).error, 'account_in_use');
});

test('B1: on a shared ledger account the lines of the other account hold nothing here, an entry by hand holds both', () => {
  const b = francs();
  const other = b.second('1020');
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  b.book('L1', '6500');
  assert.deepEqual(b.locked(other), {});
  assert.equal(b.locked().ledgerAccountId.reason, 'booked');
  b.must('archive_bank_account', { bankAccountId: b.bank });
  assert.deepEqual(b.locked(other), {}, 'archived or not');
  b.hand('6500', '1020', 1200);
  held(b, 'unproven_booking', other);
});

test('B1: a person passes an unproven booking with a reason, kept with old and new; an agent and a stored rule do not', () => {
  const b = francs();
  const entryId = b.hand('6500', '1020', 1200);
  const change = { bankAccountId: b.bank, ledgerAccountId: b.acc('1021') };
  assert.equal(b.call('update_bank_account', { ...change, overrideReason: '   ' }).error, 'account_in_use');
  const agent = updateBankAccount({ ...b.context(), actor: 'agent' }, { ...change, overrideReason: 'gehört zum anderen Konto' });
  assert.deepEqual([agent.error, agent.entryId], ['human_only', entryId]);
  assert.equal(b.must('get_bank_account', { bankAccountId: b.bank }).bankAccount.ledgerAccountId, b.acc('1020'));
  // What was booked after the reason was written is not passed with it.
  const seen = { overrideReason: 'gehört zum anderen Konto', overrideSeen: b.locked().currency.seen };
  assert.match(seen.overrideSeen, /^1:/);
  const later = b.hand('6500', '1020', 777, 'später');
  const again = b.update({ ledgerAccountId: b.acc('1021'), ...seen });
  assert.deepEqual([again.error, again.reason, again.entryId, again.seen.split(':')[0]], ['account_in_use', 'unproven_booking', entryId, '2']);
  // Other bookings, the same number.
  b.must('reverse_entry', { entryId, date: '2026-07-10', idempotencyKey: 'weg' });
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), ...seen }).error, 'account_in_use');
  const now = b.locked().ledgerAccountId;
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), overrideReason: seen.overrideReason }).error, 'account_in_use', 'a reason alone passes nothing');
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), ...seen, overrideSeen: now.seen }).ok, true);
  const row = b.db.prepare('SELECT * FROM config_change WHERE workspace_id = ? AND object = ?').get(b.workspaceId, `bankAccounts.${b.bank}.ledgerAccountId`);
  assert.deepEqual([JSON.parse(row.before_json), JSON.parse(row.after_json)], [b.acc('1020'), b.acc('1021')]);
  assert.ok(Object.values(row).includes(`gehört zum anderen Konto [${now.seen}, ${later}]`), JSON.stringify(row));
  assert.deepEqual(b.locked(), {}, 'nothing stands on the new account');
  assert.equal(isNotAutomatable('update_bank_account'), true);
});

test('B1: a reason passes no booking of the account itself', () => {
  const b = francs();
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  b.book('L1', '6500');
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), overrideReason: 'trotzdem' }).reason, 'booked');
});

test('B1: a storno frees, a storno taken back holds again', () => {
  const b = francs();
  const entryId = b.hand('6500', '1020', 1200);
  const { reversalId } = b.must('reverse_entry', { entryId, date: '2026-07-10', idempotencyKey: 's1' });
  assert.deepEqual(b.locked(), {});
  b.must('reverse_entry', { entryId: reversalId, date: '2026-07-10', idempotencyKey: 's2' });
  held(b, 'unproven_booking');
});

test('B1: a wrong currency goes to the one the bank states, also when lines are booked, and nowhere else', () => {
  const b = francs();
  b.rate('0.9400', '2026-07-01');
  b.import('E', [{ ref: 'E1', amountMinor: 3300, cd: 'DBIT' }], { currency: 'EUR' });
  b.hand('6500', '1020', 1200);
  assert.equal(b.locked().currency.mayBecome, 'EUR');
  assert.equal(b.update({ currency: 'USD' }).error, 'account_in_use');
  assert.equal(b.update({ currency: 'EUR', ledgerAccountId: b.acc('1021') }).field, 'ledgerAccountId');
  assert.equal(b.must('get_bank_account', { bankAccountId: b.bank }).bankAccount.currency, 'CHF', 'the refused call changed neither');
  assert.equal(b.update({ currency: 'EUR' }).ok, true);
  assert.equal(b.locked().currency.mayBecome, undefined);
  assert.equal(b.update({ currency: 'CHF' }).error, 'account_in_use');
});

/** A payment run on the account over one invented supplier bill. */
function run(b, ref, amountMinor) {
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: `Muster ${ref} AG`, address: { street: 'Hauptstrasse', houseNo: '1', zip: '8000', city: 'Zürich', country: 'CH' }, idempotencyKey: `s-${ref}` }).contact.id;
  b.must('set_creditor_bank_profile', { vendorId, iban: SECOND, bic: 'POFICHBEXXX' });
  const billId = b.must('create_vendor_bill', { vendorId, billDate: '2026-07-01', amountMinor, taxCode: 'none', expenseAccountId: b.acc('6500'), idempotencyKey: `b-${ref}` }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: billId, idempotencyKey: `p-${ref}` });
  return b.must('create_payment_batch', { bankAccountId: b.bank, itemIds: [billId], executionDate: '2026-07-31', idempotencyKey: `r-${ref}` }).batchId;
}

test('B1: an open run holds IBAN and currency, a discarded one nothing, a paid one the link', () => {
  const b = francs();
  const first = run(b, 'R-1', 10000);
  assert.deepEqual(Object.keys(b.locked()).sort(), ['currency', 'iban']);
  assert.deepEqual([b.update({ currency: 'EUR' }).reason, b.update({ iban: SECOND }).batchId], ['payment_batch', first]);
  b.must('discard_payment_batch', { batchId: first, idempotencyKey: 'weg' });
  assert.deepEqual(b.locked(), {});
  const paid = run(b, 'R-2', 5000);
  b.must('generate_pain001', { batchId: paid });
  assert.equal(b.update({ ledgerAccountId: b.acc('1021') }).ok, true, 'nothing is booked yet');
  b.must('mark_batch_paid', { batchId: paid, confirmation: true, valueDate: '2026-07-31' });
  assert.deepEqual([b.balance('1020'), b.balance('1021')], [0, -5000], 'the run books on the link of the day');
  assert.equal(b.update({ ledgerAccountId: b.acc('1020') }).reason, 'booked');
});

test('B1: a standing first balance holds all three, its storno frees them, and cannot be taken back once the account moved', () => {
  const b = francs();
  b.must('set_bank_opening_balance', { bankAccountId: b.bank, amountMinor: 10000, date: '2026-01-01' });
  const { openingEntryId } = b.must('get_bank_account', { bankAccountId: b.bank }).bankAccount;
  assert.deepEqual(Object.keys(b.locked()).sort(), ['currency', 'iban', 'ledgerAccountId']);
  const r = b.update({ ledgerAccountId: b.acc('1021'), overrideReason: 'trotzdem' });
  assert.deepEqual([r.reason, r.entryId], ['opening_balance_posted', openingEntryId]);
  const { reversalId } = b.must('reverse_entry', { entryId: openingEntryId, date: '2026-01-01', idempotencyKey: 's1' });
  assert.deepEqual(b.locked(), {});
  for (const change of [{ ledgerAccountId: b.acc('1021') }, { ledgerAccountId: b.acc('1020'), currency: 'EUR' }]) {
    assert.equal(b.update(change).ok, true);
    const again = b.call('reverse_entry', { entryId: reversalId, date: '2026-01-01', idempotencyKey: `s-${JSON.stringify(change)}` });
    assert.deepEqual([again.error, again.verb], ['owned_by', 'set_bank_opening_balance']);
  }
  assert.equal(b.update({ currency: 'CHF' }).ok, true);
  b.must('reverse_entry', { entryId: reversalId, date: '2026-01-01', idempotencyKey: 's3' });
  assert.equal(b.locked().iban.reason, 'opening_balance_posted');
  assert.equal(b.balance('1020'), 10000);
});

const wages = (t) => pay(t, '2026-03', [{ employeeId: t.Q, netMinor: 500000 }], 'lohn');
const advance = (t) => payrollAdvancePost(t.ctx, { employeeId: t.Q, amountMinor: 50000, date: '2026-03-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'vorschuss' });
for (const [name, act, table, verb] of [['wages', wages, 'payroll_net_pay_runs', 'payroll_net_pay'], ['a wage advance', advance, 'payroll_advances', 'payroll_advance_post']]) {
  test(`B1: ${name} paid from the account hold it; the storno is not taken back onto the old ledger account`, () => {
    const t = payrollBook({ advances: true });
    must(createAccount(t.ctx, { number: '1021', name: 'Zweites Konto', type: 'asset', idempotencyKey: 'acc-1021' }), 'account');
    const move = () => updateBankAccount(t.ctx, { bankAccountId: t.bankAccountId, ledgerAccountId: t.acc('1021') });
    const locked = () => must(getBankAccount(t.ctx, { bankAccountId: t.bankAccountId }), 'read').bankAccount.locked;
    assert.equal(locked(), undefined);
    must(act(t), name);
    assert.deepEqual([move().error, move().reason, locked().currency.reason], ['account_in_use', 'booked', 'booked']);
    const { entry_id: entryId } = t.store.db.prepare(`SELECT entry_id FROM ${table}`).get();
    const { reversalId } = must(reverseEntry(t.ctx, { entryId, idempotencyKey: 'storno' }), 'storno');
    assert.equal(locked(), undefined);
    must(move(), 'move');
    const again = reverseEntry(t.ctx, { entryId: reversalId, idempotencyKey: 'zurück' });
    assert.deepEqual([again.error, again.verb], ['owned_by', verb]);
  });
}

test('B1: a collective entry holds each account by its own line, also after the other account matched its line', () => {
  const b = francs();
  const other = b.second('1020');
  const entryId = b.must('post_entry', {
    date: '2026-07-10', description: 'Sammelbuchung', source: 'manual', idempotencyKey: 'sammel',
    lines: [{ account: b.acc('6500'), debit: 5000 }, { account: b.acc('1020'), credit: 2000 }, { account: b.acc('1020'), credit: 3000 }],
  }).entryId;
  const match = (ref) => b.must('book_bank_line', { bankTxnId: b.line(ref).bankTxnId, target: { kind: 'existing_entry', entryId }, idempotencyKey: `match-${ref}` });
  b.import('B', [{ ref: 'B1', amountMinor: 3000, cd: 'DBIT' }], { bank: other, iban: SECOND });
  const both = b.locked().ledgerAccountId.seen;
  match('B1');
  held(b, 'unproven_booking');
  const one = b.locked().ledgerAccountId.seen;
  assert.deepEqual([both.split(':')[0], one.split(':')[0], both === one], ['1', '1', false], 'one entry, other lines');
  b.import('A', [{ ref: 'A1', amountMinor: 2000, cd: 'DBIT' }]);
  match('A1');
  held(b, 'booked');
  b.takeBack('A1');
  held(b, 'unproven_booking');
  b.takeBack('B1');
  held(b, 'unproven_booking', other);
});

test('B1: after the link was set anew only what stands since then holds it, a storno taken back since its day', () => {
  const b = francs();
  const entryId = b.hand('6500', '1020', 1200);
  const { reversalId } = b.must('reverse_entry', { entryId, date: '2026-07-10', idempotencyKey: 's1' });
  b.goTo('2026-08-02');
  assert.equal(b.update({ ledgerAccountId: b.acc('1021') }).ok, true);
  b.goTo('2026-08-03');
  assert.equal(b.update({ ledgerAccountId: b.acc('1020') }).ok, true);
  b.goTo('2026-08-04');
  b.must('reverse_entry', { entryId: reversalId, date: '2026-07-10', idempotencyKey: 's2' });
  assert.equal(b.locked().ledgerAccountId.entryId, entryId);
  // A person moves it away and back: what stood before the link was set anew no longer holds it.
  const reason = { overrideReason: 'gehört zum anderen Konto', overrideSeen: b.locked().ledgerAccountId.seen };
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), ...reason }).ok, true);
  b.goTo('2026-08-05');
  assert.equal(b.update({ ledgerAccountId: b.acc('1020') }).ok, true);
  assert.deepEqual(b.locked(), {});
});

test('B1: a credit entered by hand holds the account it names once it is booked, not the other one', () => {
  const b = francs();
  const other = b.second('1020');
  const invoiceId = b.invoice('2026-07-05', 100, 'CHF');
  const { credit } = b.must('record_incoming_credit', { bankAccountId: b.bank, amountMinor: 10810, valueDate: '2026-07-20', payerName: 'Zahler AG' });
  assert.deepEqual(b.locked(), {});
  b.must('override_qr_match', { creditId: credit.creditId, invoiceId });
  b.must('apply_qr_match', { creditId: credit.creditId, invoiceId, confirmed: true });
  assert.equal(b.locked().ledgerAccountId.reason, 'booked');
  assert.deepEqual(b.locked(other), {});
});

test('B1: a bank line of the other account matched to a payment run of this one holds both, never frees this one', () => {
  const b = francs();
  const other = b.second('1020');
  const batchId = run(b, 'R-1', 5000);
  b.must('generate_pain001', { batchId });
  b.must('mark_batch_paid', { batchId, confirmation: true, valueDate: '2026-07-31' });
  const { entryId } = b.locked().ledgerAccountId;
  b.import('B', [{ ref: 'B1', amountMinor: 5000, cd: 'DBIT', bookingDate: '2026-07-31', valueDate: '2026-07-31' }], { bank: other, iban: SECOND });
  b.must('book_bank_line', { bankTxnId: b.line('B1').bankTxnId, target: { kind: 'existing_entry', entryId }, idempotencyKey: 'falsch' });
  held(b, 'booked');
  held(b, 'booked', other);
  b.takeBack('B1');
  assert.equal(b.locked().ledgerAccountId.reason, 'booked');
  assert.deepEqual(b.locked(other), {});
});

test('B1: a first balance holds its own account, booked again too, never the other one', () => {
  const b = francs();
  const other = b.second('1020');
  b.must('set_bank_opening_balance', { bankAccountId: b.bank, amountMinor: 50000, date: '2026-07-01', idempotencyKey: 'eb' });
  assert.equal(b.locked().ledgerAccountId.reason, 'opening_balance_posted');
  assert.deepEqual(b.locked(other), {});
});

test('B1: the system passes nothing', () => {
  const b = francs();
  b.hand('6500', '1020', 1200);
  const r = updateBankAccount({ ...b.context(), actor: 'system' }, { bankAccountId: b.bank, ledgerAccountId: b.acc('1021'), overrideReason: 'automatisch' });
  assert.equal(r.error, 'human_only');
});

test('B1: a wage run that wired nothing can be reversed and put back, the link never moved', () => {
  const t = payrollBook({ advances: true });
  must(payrollAdvancePost(t.ctx, { employeeId: t.Q, amountMinor: 8000, date: '2026-03-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'vorschuss' }), 'advance');
  must(pay(t, '2026-03', [{ employeeId: t.Q, netMinor: 5000 }], 'lohn'), 'wages');
  const run = t.store.db.prepare('SELECT entry_id, msg_id FROM payroll_net_pay_runs').get();
  assert.equal(run.msg_id, null);
  const { reversalId } = must(reverseEntry(t.ctx, { entryId: run.entry_id, idempotencyKey: 'storno' }), 'storno');
  must(reverseEntry(t.ctx, { entryId: reversalId, idempotencyKey: 'zurück' }), 'back');
});

test('B1: a link to an account that is no money account can still move, its currency not', () => {
  const b = francs();
  b.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE id = ?').run(b.acc('1100'), b.bank);
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  b.book('L1', '6500');
  assert.deepEqual(Object.keys(b.locked()), ['currency']);
  assert.equal(b.update({ ledgerAccountId: b.acc('1020') }).ok, true);
});

test('B1: the bookings of another company hold nothing here', () => {
  const a = francs();
  const b = francs({ beside: a });
  a.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  a.book('L1', '6500');
  a.hand('6500', '1020', 1200);
  assert.deepEqual(b.locked(), {});
  assert.equal(b.update({ ledgerAccountId: b.acc('1021'), currency: 'EUR' }).ok, true);
  assert.equal(b.update({ currency: 'EUR' }, a.bank).error, 'bank_account_not_found');
});

test('B1: a booking the reader sees is the one that refuses, for sixty accounts on one ledger account', () => {
  const b = francs();
  b.import('A', [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }]);
  b.book('L1', '6500');
  const insert = b.db.prepare('INSERT INTO bank_account (id, workspace_id, name, iban, currency, ledger_account_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 60; i += 1) insert.run(`bank_x${i}`, b.workspaceId, `Konto ${i}`, `INVENTED${i}`, 'CHF', b.acc('1020'), '2026-07-31T09:00:00.000Z');
  const list = b.must('list_bank_accounts', {}).bankAccounts;
  assert.deepEqual(list.filter((r) => r.locked !== undefined).map((r) => r.id), [b.bank]);
  for (const r of list) assert.deepEqual(b.must('get_bank_account', { bankAccountId: r.id }).bankAccount, r);
});
