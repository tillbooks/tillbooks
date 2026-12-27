// A19: a Bankkonto links to a MONEY account of the chart, never to 1109 Delkredere or any other asset account (the owner's
// fault 3 of 23.12.2026). The chart decides, by its own group 100 «Flüssige Mittel»: every account of the chart is asked
// here, none is listed in the engine. A book that already holds such a link keeps working and is told.
// SYNTHETIC DATA ONLY: published sample IBANs and invented names.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createBankAccount, updateBankAccount, archiveBankAccount, unarchiveBankAccount, listBankAccounts, getBankAccount, setBankOpeningBalance, listBankInbox, bookBankLine } from '../../dist/core/banking/index.js';
import { createAccount, archiveAccount, listAccounts } from '../../dist/core/accounts/index.js';
import { isLiquidFundsAccount } from '../../dist/core/accounts/liquidFunds.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { world, importLines, must, refused, secondWorkspace, MAIN_IBAN, SAVINGS_IBAN } from './bank-inbox-support.mjs';

const make = (t, number, over = {}) =>
  createBankAccount(t.ctx, { name: 'Zweitkonto', iban: SAVINGS_IBAN, currency: 'CHF', ledgerAccountId: t.acc(number), idempotencyKey: `b-${number}`, ...over });
const account = (t, number, name, type = 'asset') => must(createAccount(t.ctx, { number, name, type, idempotencyKey: `acc-${number}` }));
const banks = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_account WHERE workspace_id = ?').get(t.workspaceId).n;

/** A book from before the check: its Bankkonto stands on 1109. */
function oldBook() {
  const t = world();
  t.store.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE id = ?').run(t.acc('1109'), t.bankAccountId);
  return t;
}
const PROBLEM = { reason: 'not_a_money_account', accountNumber: '1109', accountName: 'Wertberichtigung auf Forderungen' };

test('1109 is refused, the possible accounts are named, and nothing is written', () => {
  const t = world();
  account(t, '1021', 'Bankkonto EUR');
  const audits = t.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  const res = refused(make(t, '1109'), 'needs_ledger_account');
  assert.equal(res.reason, 'not_a_money_account');
  assert.deepEqual([res.accountNumber, res.accountName], ['1109', 'Wertberichtigung auf Forderungen']);
  assert.deepEqual(res.possibleAccounts.map((a) => a.number), ['1000', '1020', '1021']);
  assert.match(res.hint, /1021/);
  assert.equal(banks(t), 1);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, audits);
  // Each named account is really possible.
  for (const a of res.possibleAccounts) assert.equal(must(updateBankAccount(t.ctx, { bankAccountId: t.bankAccountId, ledgerAccountId: a.ledgerAccountId })).ok, true, a.number);
});

test('the whole seeded chart: only 1000 and 1020 are taken, every other asset account is refused by name', () => {
  const t = world();
  const taken = [];
  for (const a of must(listAccounts(t.ctx, {})).accounts) {
    const res = make(t, a.number, { idempotencyKey: `sweep-${a.number}` });
    if (res.ok) {
      taken.push(a.number);
      t.store.db.prepare('DELETE FROM bank_account WHERE id = ?').run(res.bankAccountId);
    } else {
      assert.equal(res.error, 'needs_ledger_account', a.number);
      assert.equal(res.reason, a.type === 'asset' ? 'not_a_money_account' : 'not_an_asset_account', a.number);
    }
  }
  assert.deepEqual(taken, ['1000', '1020']);
});

test('the group decides for accounts a person added: 1021, 1045 and 10201 are money, 1060, 1090, 1190 and a name are not', () => {
  const yes = ['1000', '1021', '1045', '1059', '10201', '1020.2', ' 1025'];
  const no = ['1060', '1069', '1090', '1099', '1100', '1109', '1190', '1200', '1500', '100', '10', '2010', 'Sonderkonto', ''];
  for (const number of yes) assert.equal(isLiquidFundsAccount({ number, type: 'asset' }), true, number);
  for (const number of no) assert.equal(isLiquidFundsAccount({ number, type: 'asset' }), false, number);
  assert.equal(isLiquidFundsAccount({ number: '1020', type: 'liability' }), false);
});

test('a retry of a create that succeeded still answers its own success; another key is refused', () => {
  const t = world();
  const first = must(make(t, '1000', { idempotencyKey: 'same' }));
  t.store.db.prepare("UPDATE account SET number = '1109.1' WHERE id = ?").run(t.acc('1000'));
  const wrong = t.store.db.prepare("SELECT id FROM account WHERE number = '1109.1'").get().id;
  assert.deepEqual(make(t, '1020', { ledgerAccountId: wrong, idempotencyKey: 'same' }), first);
  refused(make(t, '1020', { ledgerAccountId: wrong, idempotencyKey: 'other' }), 'needs_ledger_account');
  assert.equal(banks(t), 2);
});

test('update: a new link is checked, archived accounts are not offered', () => {
  const t = world();
  account(t, '1021', 'Bankkonto EUR');
  must(archiveAccount(t.ctx, { accountId: t.acc('1021') }));
  const res = refused(updateBankAccount(t.ctx, { bankAccountId: t.bankAccountId, ledgerAccountId: t.acc('1109'), idempotencyKey: 'u' }), 'needs_ledger_account');
  assert.deepEqual(res.possibleAccounts.map((a) => a.number), ['1000', '1020']);
  assert.equal(must(getBankAccount(t.ctx, { bankAccountId: t.bankAccountId })).bankAccount.ledgerAccountNumber, '1020');
});

test('an old Bankkonto on 1109 keeps working: it is told, renamed, imported to, booked, archived, and can move to 1020', () => {
  const t = oldBook();
  const read = () => must(getBankAccount(t.ctx, { bankAccountId: t.bankAccountId })).bankAccount;
  assert.deepEqual(read().ledgerAccountProblem, PROBLEM);
  assert.deepEqual(must(listBankAccounts(t.ctx, {})).bankAccounts.map((b) => b.ledgerAccountProblem), [PROBLEM]);

  // The editor sends every field with a new name; the unchanged link is not a new one.
  must(updateBankAccount(t.ctx, { bankAccountId: t.bankAccountId, name: 'Neuer Name', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: t.acc('1109'), idempotencyKey: 'r' }));
  assert.equal(read().name, 'Neuer Name');

  const { lines } = importLines(t, { statementId: 'S', entries: [{ ref: 'A', cd: 'DBIT', amountMinor: 4200, name: 'Papeterie Muster GmbH' }] });
  assert.equal(must(listBankInbox(t.ctx, { status: 'open' })).lines.length, 1);
  must(bookBankLine(t.ctx, { bankTxnId: lines.A, target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: 4200 }] }, idempotencyKey: 'b' }));

  must(archiveBankAccount(t.ctx, { bankAccountId: t.bankAccountId }));
  assert.equal('ledgerAccountProblem' in read(), false, 'an archived Bankkonto asks for nothing');
  must(unarchiveBankAccount(t.ctx, { bankAccountId: t.bankAccountId }));

  must(updateBankAccount(t.ctx, { bankAccountId: t.bankAccountId, ledgerAccountId: t.acc('1020'), idempotencyKey: 'move' }));
  assert.equal('ledgerAccountProblem' in read(), false);
});

test('an old Bankkonto on 1109 still takes its opening balance', () => {
  const t = oldBook();
  must(createAccount(t.ctx, { number: '9100', name: 'Eröffnungsbilanz', type: 'equity', idempotencyKey: 'acc-9100' }));
  must(setBankOpeningBalance(t.ctx, { bankAccountId: t.bankAccountId, amountMinor: 5000, date: '2026-01-01', idempotencyKey: 'open' }));
});

test('a Bankkonto on a money account is read exactly as before', () => {
  const t = world();
  assert.equal('ledgerAccountProblem' in must(listBankAccounts(t.ctx, {})).bankAccounts[0], false);
});

test('payments.money_accounts = any_asset takes other asset accounts, never 1109 or the receivables', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'payments.money_accounts', value: 'any_asset', idempotencyKey: 's' }));
  for (const number of ['1100', '1109', '1170', '1176']) {
    const res = refused(make(t, number), 'needs_ledger_account');
    assert.equal(res.possibleAccounts.some((a) => a.number === number), false);
  }
  must(make(t, '1060'));
  assert.equal(must(listBankAccounts(t.ctx, {})).bankAccounts.every((b) => !('ledgerAccountProblem' in b)), true);
});

test('§H-TENANT: another workspace\'s account is unusable, and never named as possible', () => {
  const t = world();
  const b = secondWorkspace(t);
  assert.deepEqual(make(t, '1020', { ledgerAccountId: b.acc('1020') }), { ok: false, error: 'needs_ledger_account', reason: 'unusable' });
  assert.deepEqual(make(t, '1020', { ledgerAccountId: b.acc('1109') }), { ok: false, error: 'needs_ledger_account', reason: 'unusable' });
  must(createAccount(b.ctx, { number: '1022', name: 'Fremdes Bankkonto', type: 'asset', idempotencyKey: 'x' }));
  assert.deepEqual(refused(make(t, '1109'), 'needs_ledger_account').possibleAccounts.map((a) => a.ledgerAccountId), [t.acc('1000'), t.acc('1020')]);
});
