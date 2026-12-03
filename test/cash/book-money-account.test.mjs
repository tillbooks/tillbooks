// @ts-nocheck
// D243 R01 ka-use-pay-account (A14 Fehler): a payment lands only on a money account, the Bankkonten plus the
// Kassen, for the Studio and the agent alike. SYNTHETIC DATA ONLY (the IBAN is the published PostFinance sample).

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createBankAccount } from '../../dist/core/banking/bankAccounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';

const acc = (t, number) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number)?.id;

function addAccount(t, number, name) {
  t.store.db
    .prepare("INSERT INTO account (id, workspace_id, number, name, type, vat_code_default, cost_center_allowed) VALUES (?, ?, ?, ?, 'asset', NULL, 0)")
    .run(`acc-${number}-${t.workspaceId}`, t.workspaceId, number, name);
  return `acc-${number}-${t.workspaceId}`;
}

function pay(t, bankAccountId, key) {
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: `inv-${key}` });
  return recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: GROSS_MINOR,
    bankAccountId,
    allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: `p-${key}`,
  });
}

test('the default refuses 1200 Vorräte, 1500 Maschinen and 1045 Kreditkarten as the money account', () => {
  const t = setup();
  const k1045 = addAccount(t, '1045', 'Kreditkarten / Debitkarten');
  for (const [id, number] of [[acc(t, '1200'), '1200'], [acc(t, '1500'), '1500'], [k1045, '1045']]) {
    const res = pay(t, id, `bad-${number}`);
    assert.equal(res.ok, false, `${number} must be refused`);
    assert.equal(res.error, 'needs_bank_account');
    assert.equal(res.reason, 'not_a_money_account');
    assert.equal(res.accountNumber, number);
  }
  const n = t.store.db.prepare("SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?").get(t.workspaceId).n;
  assert.equal(n, 0, 'a refusal books nothing');
});

test('1000 Kasse and the implicit 1020 bank are accepted; 1020 alone stops being money once a Bankkonto is registered elsewhere', () => {
  const t = setup();
  assert.equal(pay(t, acc(t, '1000'), 'kasse').ok, true);
  assert.equal(pay(t, acc(t, '1020'), 'bank').ok, true);
  const k1021 = addAccount(t, '1021', 'Bank EUR');
  const created = createBankAccount(t.ctx, { name: 'Geschäftskonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: k1021, idempotencyKey: 'ba-1' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(pay(t, k1021, 'a19').ok, true, 'an A19 Bankkonto is money');
  const res = pay(t, acc(t, '1020'), 'bank-after');
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_a_money_account');
});

test('1090 Geldtransfer is money only once a person registered it', () => {
  const t = setup();
  const k1090 = addAccount(t, '1090', 'Geldtransfer');
  assert.equal(pay(t, k1090, 'transit-before').reason, 'not_a_money_account');
  t.store.db
    .prepare("INSERT INTO cash_register (id, workspace_id, name, kind, currency, ledger_account_id, cost_center_id, float_minor, is_default, archived, created_at, created_by) VALUES ('cr-1', ?, 'Geldtransfer', 'safe', 'CHF', ?, NULL, 0, 0, 0, '2026-07-19', 'studio')")
    .run(t.workspaceId, k1090);
  assert.equal(pay(t, k1090, 'transit-after').ok, true);
});

test('payments.money_accounts=any_asset restores the old rule (D172)', () => {
  const t = setup();
  const set = settingsSet(t.ctx, { key: 'payments.money_accounts', value: 'any_asset', idempotencyKey: 's-1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(pay(t, acc(t, '1200'), 'old').ok, true);
});

test('list_money_accounts answers the same rule the resolver applies', () => {
  const t = setup();
  const res = getAction('list_money_accounts').run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.accounts.map((a) => [a.number, a.kind]), [['1000', 'cash'], ['1020', 'bank']]);
});
