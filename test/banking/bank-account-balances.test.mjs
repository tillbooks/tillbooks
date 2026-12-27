// @ts-nocheck
// A19 US-A19.7 / US-A19.8: what is on each bank account as of a day, the last statement, whether books and bank agree, and
// the word in Pendenzen (an old statement, an account under its lowest balance). SYNTHETIC DATA ONLY: invented IBANs over
// the unused clearing number 09999, invented amounts.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setup as bareSetup } from './support.mjs';
import { syntheticIban, camt053 } from './ebics-support.mjs';
import { archiveBankAccount, bankAccountBalances, createBankAccount, getBankAccount, updateBankAccount } from '../../dist/core/banking/index.js';
import { importCamt } from '../../dist/core/banking/camtReconcile.js';
import { bankAccountWatchProvider } from '../../dist/core/banking/accountBalances.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { makeContext } from '../../dist/core/context.js';

let seq = 0;
const key = (p) => `${p}-${(seq += 1)}`;
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const setup = (options) => {
  const t = bareSetup(options);
  must(createAccount(t.ctx, { number: '1021', name: 'Zweites Konto', type: 'asset', idempotencyKey: 'acc-1021' }));
  const all = t.acc;
  return { ...t, acc: (n) => (n === '1021' ? t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1021'").get(t.workspaceId).id : all(n)) };
};
const account = (t, n, extra = {}) =>
  must(createBankAccount(t.ctx, { name: `Konto ${n}`, iban: syntheticIban(n), ledgerAccountId: t.acc('1020'), idempotencyKey: key('ba'), ...extra })).bankAccountId;
const statement = (t, bankAccountId, n, date, opening, entries = [], more = {}) =>
  must(importCamt(t.ctx, { bankAccountId, xml: camt053({ iban: syntheticIban(n), seq: Number(date.slice(5).replace('-', '')), date, opening, entries, ...more }), idempotencyKey: key('imp') }));
const book = (t, date, minor, account = '1020', contra = '3000') =>
  must(postEntry(t.ctx, { date, description: 'Beispiel', lines: [{ account: t.acc(account), debit: minor }, { account: t.acc(contra), credit: minor }], source: 'manual', idempotencyKey: key('je') }));
const set = (t, key_, value) => must(settingsSet(t.ctx, { key: key_, value, idempotencyKey: key('set') }));
const read = (t, input) => must(bankAccountBalances(t.ctx, input));
const words = (t) => bankAccountWatchProvider.list(t.ctx, { limit: 50 });

test('the books of the day asked for, and the comparison at the last statement up to it', () => {
  const t = setup();
  const id = account(t, 11);
  book(t, '2026-06-01', 100_000);
  book(t, '2026-06-20', 5_000);
  statement(t, id, 11, '2026-06-10', 100_000);
  statement(t, id, 11, '2026-06-25', 105_000, [{ minor: 700 }]);

  const [a] = read(t, { asOf: '2026-06-15' }).accounts;
  assert.equal(a.booksMinor, 100_000);
  assert.equal(a.lastStatementDay, '2026-06-10');
  assert.equal(a.statementAgeDays, 5);
  assert.deepEqual([a.bank.day, a.bank.bankMinor, a.bank.booksMinor, a.bank.differenceMinor, a.bank.verdict, a.bank.reason], ['2026-06-10', 100_000, 100_000, 0, 'agrees', null]);

  const [b] = read(t, { asOf: '2026-06-30' }).accounts;
  assert.equal(b.booksMinor, 105_000);
  assert.deepEqual([b.bank.bankMinor, b.bank.booksMinor, b.bank.openCount, b.bank.openMinor, b.bank.differenceMinor, b.bank.verdict], [105_700, 105_000, 1, 700, 0, 'open_lines']);

  book(t, '2026-06-24', 300);
  const [c] = read(t, { asOf: '2026-06-30' }).accounts;
  assert.deepEqual([c.booksMinor, c.bank.differenceMinor, c.bank.verdict], [105_300, -300, 'differs']);
  const none = read(t, { asOf: '2026-05-01' }).accounts[0].bank;
  assert.deepEqual([none.reason, none.booksMinor, none.bankMinor, none.openCount], ['no_statement', null, null, null]);
  assert.equal(bankAccountBalances(t.ctx, { asOf: '2026-02-30' }).ok, false);
});

test('two accounts on one ledger account: the books stand once, one difference, one verdict', () => {
  const t = setup();
  const one = account(t, 12);
  const two = account(t, 13);
  book(t, '2026-06-01', 90_000);
  const half = read(t, { asOf: '2026-06-30' }).accounts;
  assert.deepEqual(half.map((a) => [a.booksMinor, a.countedIn, a.noBooksReason, a.bank.verdict]), [
    [90_000, null, null, 'unknown'],
    [null, one, 'counted_in_another', 'unknown'],
  ]);
  statement(t, one, 12, '2026-06-10', 60_000);
  assert.equal(read(t, { asOf: '2026-06-30' }).accounts[0].bank.reason, 'partly_no_balance');
  statement(t, two, 13, '2026-06-10', 25_000);
  const both = read(t, { asOf: '2026-06-30' }).accounts;
  assert.deepEqual(both.map((a) => a.bank.verdict), ['differs', 'differs'], 'nobody knows which of the two is wrong');
  assert.deepEqual(both.map((a) => a.bank.differenceMinor), [-5_000, null]);
  assert.equal(both.reduce((n, a) => n + a.bank.booksMinor, 0), 90_000);
  statement(t, two, 13, '2026-06-12', 25_000);
  assert.deepEqual(read(t, { asOf: '2026-06-30' }).accounts.map((a) => [a.bank.verdict, a.bank.reason]), [
    ['unknown', 'statements_of_different_days'],
    ['unknown', 'statements_of_different_days'],
  ]);
  assert.deepEqual(read(t, { asOf: '2026-06-30' }).accounts.map((a) => a.bank.booksMinor), [null, null], 'no part of a day that is not the statement day');
});

test('accounts in two currencies on one ledger account: nobody can divide it, and no figure is invented', () => {
  const t = setup();
  account(t, 14);
  account(t, 15, { currency: 'EUR' });
  book(t, '2026-06-01', 90_000);
  assert.deepEqual(read(t, { asOf: '2026-06-30' }).accounts.map((a) => [a.booksMinor, a.noBooksReason, a.bank.verdict]), [
    [null, 'several_currencies', 'unknown'],
    [null, 'several_currencies', 'unknown'],
  ]);
});

test('a EUR account counts euros, and says when francs without an amount in euros stand on it', () => {
  const t = setup();
  account(t, 16, { currency: 'EUR', ledgerAccountId: t.acc('1021') });
  must(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-01', idempotencyKey: key('fx') }));
  must(postEntry(t.ctx, { date: '2026-06-01', description: 'Beispiel', currency: 'EUR', lines: [{ account: t.acc('1021'), debit: 10_000 }, { account: t.acc('3000'), credit: 10_000 }], source: 'manual', idempotencyKey: key('je') }));
  assert.equal(read(t, { asOf: '2026-06-30' }).accounts[0].booksMinor, 10_000);
  book(t, '2026-06-02', 4_000, '1021');
  const [a] = read(t, { asOf: '2026-06-30' }).accounts;
  assert.deepEqual([a.booksMinor, a.noBooksReason], [null, 'foreign_amount_unknown']);
});

test('where nobody can tell the books of the statement day there is no verdict, and never «agrees»', () => {
  const t = setup();
  const id = account(t, 27, { currency: 'EUR', ledgerAccountId: t.acc('1021') });
  must(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-01', idempotencyKey: key('fx') }));
  must(postEntry(t.ctx, { date: '2026-06-01', description: 'Beispiel', currency: 'EUR', lines: [{ account: t.acc('1021'), debit: 10_000 }, { account: t.acc('3000'), credit: 10_000 }], source: 'manual', idempotencyKey: key('je') }));
  statement(t, id, 27, '2026-06-10', 10_000, [], { currency: 'EUR' });
  const bank = () => read(t, { asOf: '2026-06-30' }).accounts[0].bank;
  assert.deepEqual([bank().verdict, bank().booksMinor], ['agrees', 10_000]);
  book(t, '2026-06-12', 4_000, '1021');
  assert.deepEqual([bank().verdict, bank().booksMinor], ['agrees', 10_000], 'francs booked after the statement do not touch its day');
  book(t, '2026-06-02', 4_000, '1021');
  assert.deepEqual([bank().verdict, bank().reason, bank().booksMinor, bank().differenceMinor, bank().bankMinor], ['unknown', 'foreign_amount_unknown', null, null, 10_000]);
});

test('an archived account is listed on request, or while the books still hold money on it', () => {
  const t = setup();
  const live = account(t, 17);
  const old = account(t, 18);
  const alone = account(t, 19, { ledgerAccountId: t.acc('1021') });
  book(t, '2026-06-01', 40_000);
  statement(t, live, 17, '2026-06-10', 40_000);
  for (const bankAccountId of [old, alone]) must(archiveBankAccount(t.ctx, { bankAccountId }));
  assert.deepEqual(read(t, { asOf: '2026-06-30' }).accounts.map((a) => a.bankAccountId), [live]);
  const shown = read(t, { asOf: '2026-06-30', includeArchived: true }).accounts;
  assert.equal(shown[0].bank.verdict, 'agrees', 'naming the archived one changes nothing for the live one');
  assert.deepEqual(shown.filter((a) => a.bankAccountId === old).map((a) => [a.booksMinor, a.countedIn, a.bank.reason]), [[null, live, 'archived_beside_live']]);
  book(t, '2026-06-05', 1_500, '1021');
  assert.deepEqual(read(t, { asOf: '2026-06-30' }).accounts.map((a) => [a.bankAccountId, a.booksMinor]), [[live, 40_000], [alone, 1_500]]);
});

test('Pendenzen says nothing by default; an old statement after so many days; an account never read in is no old one', () => {
  const t = setup(); // the clock stands in the test's own day
  const id = account(t, 20);
  account(t, 21, { ledgerAccountId: t.acc('1021') });
  const today = read(t, {}).asOf;
  const before = (n) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
  statement(t, id, 20, before(10), 0);
  assert.equal(read(t, {}).accounts[0].statementOverdue, null);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 0);
  set(t, 'bank.statement_max_age_days', 10);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 0, 'ten days old is not older than ten days');
  set(t, 'bank.statement_max_age_days', 9);
  assert.deepEqual(words(t).map((i) => [i.reasonCode, i.titleParams.bank, i.titleParams.day, i.titleParams.days]), [['statement_overdue', 'Konto 20', before(10), 10]]);
  assert.deepEqual(read(t, {}).accounts.map((a) => a.statementOverdue), [true, null]);
  statement(t, id, 20, before(1), 0);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 0, 'the next statement clears it by itself');
});

test('the lowest balance: set, passed, taken away; it is no change of the bank account and a new currency drops it', () => {
  const t = setup({ realPeriods: true });
  const id = account(t, 22);
  const today = read(t, {}).asOf;
  book(t, today, 50_000);
  must(updateBankAccount(t.ctx, { bankAccountId: id, lowestBalanceMinor: 50_000 }));
  assert.deepEqual([read(t, {}).accounts[0].belowLowest, bankAccountWatchProvider.count(t.ctx)], [false, 0]);
  must(updateBankAccount(t.ctx, { bankAccountId: id, lowestBalanceMinor: 50_001, name: 'Konto 22' }));
  assert.deepEqual(words(t).map((i) => [i.reasonCode, i.titleParams.amountMinor, i.titleParams.lowestMinor, i.titleParams.currency]), [['below_lowest_balance', 50_000, 50_001, 'CHF']]);
  const actions = t.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'bank_account' AND entity_id = ? ORDER BY rowid").all(t.workspaceId, id).map((r) => r.action);
  assert.deepEqual(actions, ['create', 'set_lowest_balance', 'set_lowest_balance'], 'never `update`, which makes every earlier statement count for nothing at the year end');
  must(updateBankAccount(t.ctx, { bankAccountId: id, lowestBalanceMinor: null }));
  assert.equal(read(t, {}).accounts[0].belowLowest, null);
  must(updateBankAccount(t.ctx, { bankAccountId: id, lowestBalanceMinor: -20_000 }));
  assert.equal(getBankAccount(t.ctx, { bankAccountId: id }).bankAccount.lowestBalanceMinor, -20_000);
  assert.equal(updateBankAccount(t.ctx, { bankAccountId: id, lowestBalanceMinor: 1.5 }).error, 'invalid_input');

  const free = account(t, 23, { ledgerAccountId: t.acc('1021') });
  must(updateBankAccount(t.ctx, { bankAccountId: free, lowestBalanceMinor: 100 }));
  assert.equal(must(updateBankAccount(t.ctx, { bankAccountId: free, currency: 'EUR' })).lowestBalanceCleared, true);
  assert.equal(getBankAccount(t.ctx, { bankAccountId: free }).bankAccount.lowestBalanceMinor, undefined);
});

test('where the books are shared the bank says whether one account is under its lowest balance', () => {
  const t = setup();
  const one = account(t, 24);
  account(t, 25);
  book(t, '2026-06-01', 90_000);
  must(updateBankAccount(t.ctx, { bankAccountId: one, lowestBalanceMinor: 80_000 }));
  assert.equal(read(t, {}).accounts[0].belowLowest, null, 'nobody knows what this one holds');
  statement(t, one, 24, '2026-06-10', 70_000);
  const [a] = read(t, {}).accounts;
  assert.deepEqual([a.belowLowest, a.judgedMinor, a.judgedBy, a.judgedDay], [true, 70_000, 'statement', '2026-06-10']);
  assert.deepEqual(words(t).map((i) => [i.titleKey.split('.').at(-1), i.titleParams.day]), [['lowByStatement', '2026-06-10']], 'the word names the day the bank said it');
});

test('an archived account beside a live one takes neither its figures nor its warning away', () => {
  const t = setup();
  const live = account(t, 28);
  const twin = account(t, 29);
  const euro = account(t, 30, { currency: 'EUR' });
  for (const bankAccountId of [twin, euro]) must(archiveBankAccount(t.ctx, { bankAccountId }));
  book(t, '2026-06-01', 10_000);
  statement(t, live, 28, '2026-06-10', 10_000);
  must(updateBankAccount(t.ctx, { bankAccountId: live, lowestBalanceMinor: 50_000 }));
  const [a] = read(t, {}).accounts;
  assert.deepEqual([a.booksMinor, a.bank.verdict, a.belowLowest, a.judgedBy], [10_000, 'agrees', true, 'books']);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 1);
  // Euros still standing there cannot be divided from the francs.
  must(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-01', idempotencyKey: key('fx') }));
  must(postEntry(t.ctx, { date: '2026-06-02', description: 'Beispiel', currency: 'EUR', lines: [{ account: t.acc('1020'), debit: 700 }, { account: t.acc('3000'), credit: 700 }], source: 'manual', idempotencyKey: key('je') }));
  assert.deepEqual([read(t, {}).accounts[0].booksMinor, read(t, {}).accounts[0].bank.verdict], [null, 'unknown']);
});

test('a franc account alone keeps its figure with a line in euros on it; archived accounts give no word and no borrowed figure', () => {
  const t = setup();
  const alone = account(t, 33, { ledgerAccountId: t.acc('1021') });
  must(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-01', idempotencyKey: key('fx') }));
  must(postEntry(t.ctx, { date: '2026-06-02', description: 'Beispiel', currency: 'EUR', lines: [{ account: t.acc('1021'), debit: 1_000 }, { account: t.acc('3000'), credit: 1_000 }], source: 'manual', idempotencyKey: key('je') }));
  assert.equal(read(t, {}).accounts[0].booksMinor, 950);
  must(updateBankAccount(t.ctx, { bankAccountId: alone, lowestBalanceMinor: 5_000 }));
  account(t, 34);
  const old = account(t, 35);
  must(updateBankAccount(t.ctx, { bankAccountId: old, lowestBalanceMinor: 5_000 }));
  for (const bankAccountId of [alone, old]) must(archiveBankAccount(t.ctx, { bankAccountId }));
  set(t, 'bank.statement_max_age_days', 1);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 0);
  const shown = read(t, { includeArchived: true }).accounts;
  assert.deepEqual(shown.map((a) => a.archived), [false, true, true]);
  assert.deepEqual([shown.find((a) => a.bankAccountId === old).judgedMinor, shown.find((a) => a.bankAccountId === alone).belowLowest], [null, true]);
});

test('two archived accounts in two currencies with nothing on them are not listed', () => {
  const t = setup();
  for (const [n, currency] of [[31, 'CHF'], [32, 'EUR']]) must(archiveBankAccount(t.ctx, { bankAccountId: account(t, n, { currency }) }));
  assert.deepEqual(read(t, {}).accounts, []);
});

test('§H-TENANT: another company in the same store, stored first, is never read', () => {
  const t = setup();
  const other = createWorkspace(t.deps, { name: 'Beispiel Nachbar GmbH' }).workspaceId;
  const octx = makeContext(t.store, { workspaceId: other, actor: 'user_1', clock: t.clock, ids: t.ids });
  const theirs = { ...t, ctx: octx, workspaceId: other, acc: (n) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, n).id };
  const x = account(theirs, 26);
  book(theirs, '2026-06-01', 999_900);
  statement(theirs, x, 26, '2026-06-10', 999_900, [{ minor: 1 }]);
  must(updateBankAccount(octx, { bankAccountId: x, lowestBalanceMinor: 1_000_000 }));
  account(t, 26);
  const [mine] = read(t, {}).accounts;
  assert.deepEqual([read(t, {}).accounts.length, mine.booksMinor, mine.lastStatementDay, mine.lowestBalanceMinor], [1, 0, null, null]);
  assert.equal(bankAccountWatchProvider.count(t.ctx), 0);
  assert.equal(updateBankAccount(t.ctx, { bankAccountId: x, lowestBalanceMinor: 5 }).error, 'bank_account_not_found');
});
