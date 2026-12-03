// @ts-nocheck
// D243 R01 ka-use-transit and ka-use-deposit-fee: a cash deposit waits on the transit account until the bank shows it;
// a credit a little short of it clears all of it, the difference on the bank fee account, booked by A39's own
// book_bank_line. SYNTHETIC DATA ONLY ("Muster Grafik GmbH" from the bank support, invented amounts).

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { importCamt } from '../../dist/core/banking/index.js';
import { assertClaimInvariantHolds, world, must, camt, secondWorkspace } from '../banking/bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

function kasse(opts = {}) {
  const t = world();
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' };
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: t.workspaceId, ...input });
  const set = (key, value) => assert.equal(call('settings_set', { key, value, idempotencyKey: `set-${key}-${value}` }).ok, true, key);
  set('cash.deposit_via_transit', true);
  if (opts.feeMax !== undefined) set('cash.deposit_fee_max_minor', opts.feeMax);
  must(call('book_cash_entry', { direction: 'in', amountMinor: 60_000, date: '2026-07-01', reasonId: 'bankbezug', party: 'Eigene Bank', idempotencyKey: 'fund' }), 'fund');
  const dep = must(call('book_cash_entry', { direction: 'out', amountMinor: 50_000, date: '2026-07-14', reasonId: 'bareinzahlung_bank', party: 'Eigene Bank', idempotencyKey: 'dep' }), 'deposit');
  const balance = (number) =>
    t.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = ?`,
      )
      .get(t.workspaceId, number).n;
  const credit = (minor, ref) => {
    must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: camt({ statementId: `S-${ref}`, entries: [{ ref, amountMinor: minor, cd: 'CRDT', date: '2026-07-15' }] }), idempotencyKey: `imp-${ref}` }), 'import');
    return t.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND entry_ref = ?').get(t.workspaceId, ref)?.id
      ?? t.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(t.workspaceId).id;
  };
  return { t, call, set, dep, balance, credit };
}

test('the deposit books Kasse to 1090, created on first use; nothing touches the bank yet', () => {
  const k = kasse();
  assert.equal(k.balance('1090'), 50_000);
  assert.equal(k.balance('1000'), 10_000);
});

test('an exact credit clears the transit account through book_bank_line', () => {
  const k = kasse();
  const line = k.credit(50_000, 'R1');
  const c = must(k.call('cash_deposit_clearing', { bankTxnId: line }), 'clearing');
  assert.equal(c.case, 'exact');
  assert.equal(c.feeMinor, 0);
  must(k.call('book_bank_line', { bankTxnId: line, target: c.target, idempotencyKey: 'bbl' }), 'book');
  assert.equal(k.balance('1090'), 0);
});

test('fee cap off (default): a short credit clears only what it shows, the rest stays waiting', () => {
  const k = kasse();
  const line = k.credit(49_800, 'R1');
  const c = must(k.call('cash_deposit_clearing', { bankTxnId: line }), 'clearing');
  assert.equal(c.case, 'partial');
  must(k.call('book_bank_line', { bankTxnId: line, target: c.target, idempotencyKey: 'bbl' }), 'book');
  assert.equal(k.balance('1090'), 200, 'never booked as a fee without the setting');
});

test('fee cap CHF 5: a credit CHF 2 short clears all of 1090, CHF 2 on the bank fee account without VAT', () => {
  const k = kasse({ feeMax: 500 });
  const line = k.credit(49_800, 'R1');
  const c = must(k.call('cash_deposit_clearing', { bankTxnId: line }), 'clearing');
  assert.equal(c.case, 'fee');
  assert.equal(c.feeMinor, 200);
  assert.ok(['6940', '6900'].includes(c.feeAccountNumber), 'the A14 fee ladder: bank.fee_account, else 6940, else 6900');
  const booked = must(k.call('book_bank_line', { bankTxnId: line, target: c.target, idempotencyKey: 'bbl' }), 'book');
  assert.equal(k.balance('1090'), 0);
  assert.equal(k.balance(c.feeAccountNumber), 200);
  assert.equal(k.balance('1020'), -60_000 + 49_800, 'the fund came from 1020, the deposit came back short by the fee');
  const taxed = k.t.store.db.prepare("SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.tax_code IS NOT NULL AND l.tax_code <> ''").get(k.t.workspaceId).n;
  assert.equal(taxed, 0, 'no VAT on the fee');
  // A replay of the booking books nothing twice.
  const again = k.call('book_bank_line', { bankTxnId: line, target: c.target, idempotencyKey: 'bbl' });
  assert.equal(again.entryId ?? again.result?.entryId, booked.entryId ?? booked.result?.entryId);
  assert.equal(k.balance(c.feeAccountNumber), 200);
});

test('a gap above the cap is never a fee; a debit is refused; another workspace\'s line is not_found', () => {
  const k = kasse({ feeMax: 100 });
  const line = k.credit(49_800, 'R1');
  assert.equal(must(k.call('cash_deposit_clearing', { bankTxnId: line })).case, 'partial');
  must(importCamt(k.t.ctx, { bankAccountId: k.t.bankAccountId, xml: camt({ statementId: 'S-D', entries: [{ ref: 'D1', amountMinor: 1_000, cd: 'DBIT', date: '2026-07-15' }] }), idempotencyKey: 'imp-d' }));
  const debit = k.t.store.db.prepare("SELECT id FROM bank_txn WHERE workspace_id = ? AND credit_debit = 'DBIT'").get(k.t.workspaceId).id;
  assert.equal(k.call('cash_deposit_clearing', { bankTxnId: debit }).error, 'wrong_direction');

  const b = secondWorkspace(k.t);
  const foreign = getAction('cash_deposit_clearing').run({ store: k.t.store, clock: k.t.clock, ids: k.t.ids, actor: 'studio' }, { workspaceId: b.workspaceId, bankTxnId: line });
  assert.equal(foreign.error, 'not_found', 'the line of the first book is not the second book\'s');
});
