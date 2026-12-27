// J06 §12: which account a number names is the chart's answer. An older version stored the number of an account as it was
// typed; the setting was read without its white space and the account was not found, so the run booked the goods a second
// time and the check said balanced (critic of 23.12.2026, round 5). No account can be made so any more, and none can be
// renumbered, so the older number is written into the row here. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as inventory from '../../dist/core/inventory/index.js';
import { archiveAccount, createAccount } from '../../dist/core/accounts/index.js';
import { accountsNamed } from '../../dist/core/accounts/number.js';
import { inventoryValuationStatus } from '../../dist/core/inventory/agent.js';
import { landedCostAllocateConfirm, landedCostVoucherCreate } from '../../dist/core/procurement/index.js';
import { purchaseAccountProblem } from '../../dist/core/purchase/purchaseAccounts.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { END, company, moveStockAccount, must } from './run-baseline-helpers.mjs';

const KEY = 'inventory.control_account';
const set = (b, value, key = KEY) => key === KEY ? moveStockAccount(b, value) : must(settingsSet(b.ctx, { key, value, idempotencyKey: b.key() }));
const status = (b) => must(inventoryValuationStatus(b.ctx, { as_of: END }));

/** An account whose number stands in the chart as an older version stored it. */
function olderAccount(b, stored, name = 'Vorräte Filiale', type = 'asset') {
  const id = b.shared.ids.next('acc');
  b.db.prepare('INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, ?, ?, ?)').run(id, b.ws, stored, name, type);
  return id;
}
const refused = (r) => (assert.equal(r.error, 'several_stock_accounts', JSON.stringify(r).slice(0, 300)), r);
const named = (r) => refused(r).accounts.map((a) => a.accountNumber);

for (const stored of ['1210 ', ' 1210', '12 10', '1210\t', '\u00a01210', '12\u00a010', '1210\u200b']) {
  test(`the account stands in the chart as ${JSON.stringify(stored)}: its opening balance is seen after the setting moved on`, () => {
    const b = company();
    const id = olderAccount(b, stored);
    b.manual(stored, '2800', 100000, '2026-01-01', 'Eröffnung');
    b.receive(100, 1000, '2026-01-05');
    set(b, '1210');
    const draft = b.draft('2026-01-31');
    assert.equal(draft.deltaRappen, 0, 'the run finds the account and what stands on it');
    set(b, '1200');
    assert.deepEqual(named(b.tryDraft('2026-01-31')), ['1200', stored].sort());
    assert.deepEqual(named(b.check('2026-01')), ['1200', stored].sort());
    assert.equal(status(b).status, 'several_stock_accounts');
    assert.equal(b.ledger(), 0, 'nothing is booked on 1200');
    assert.equal(refused(b.tryDraft('2026-01-31')).accounts.find((a) => a.accountId === id).accountName, 'Vorräte Filiale');
  });

  test(`one account all the way, stored as ${JSON.stringify(stored)}`, () => {
    const b = company();
    const id = olderAccount(b, stored);
    set(b, '1210');
    b.receive(100, 1000, '2026-01-05');
    assert.equal(b.run('2026-01-31').deltaRappen, 100000);
    assert.equal(b.run(END).deltaRappen, 0);
    assert.equal(b.ledger(END, stored), 100000);
    assert.equal(b.check('2026-12').status, 'balanced');
    assert.equal(purchaseAccountProblem(b.ctx, id, true)?.reason, 'purchase_account_is_inventory');
  });
}

test('two accounts that look alike: none is picked, both are named, and nothing is booked', () => {
  const b = company();
  olderAccount(b, '1210', 'Filiale');
  olderAccount(b, '1210 ', 'Filiale alt');
  set(b, '1210');
  b.receive(100, 1000, '2026-01-05');
  const entries = () => b.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.ws).n;
  const before = entries();
  const opening = inventory.inventoryValuationOpening(b.ctx, { asOf: '2026-01-31', lines: [{ itemId: b.itemIds[0], qty: 100, valueRappen: 100000 }], idempotencyKey: b.key() });
  const report = inventory.inventoryReconciliationReport(b.ctx, { asOf: '2026-01-31' });
  for (const r of [b.tryDraft('2026-01-31'), opening, report, b.check('2026-01')]) assert.deepEqual(named(r), ['1210', '1210 ']);
  const s = status(b);
  assert.deepEqual([s.status, s.drift_rappen, s.next_run_rappen, s.several_stock_accounts.length], ['several_stock_accounts', null, null, 2]);
  assert.equal(entries(), before);
  const { reason, wayOut } = b.tryDraft('2026-01-31');
  for (const text of [reason['de-CH'], reason.en]) assert.match(text, /«1210» \(Filiale\), «1210 » \(Filiale alt\)/, 'told apart by the name');
  assert.match(wayOut['de-CH'], /archiviere es/);
});

test('the setting once named two that look alike: whichever of them holds the goods is seen after the setting moved on', () => {
  for (const [full, first] of [['1210 ', '1210'], ['1210 ', '1210 '], ['1210', '1210'], ['1210', '1210 ']]) {
    const b = company();
    for (const number of [first, first === '1210' ? '1210 ' : '1210']) olderAccount(b, number);
    set(b, '1210');
    b.manual(full, '2800', 100000, '2026-01-01', 'Eröffnung');
    b.receive(100, 1000, '2026-01-05');
    set(b, '1200');
    assert.deepEqual(named(b.tryDraft('2026-01-31')), ['1200', full]);
    assert.deepEqual(named(b.check('2026-01')), ['1200', full]);
    assert.equal(b.ledger(), 0);
  }
});

test('two that look alike, the empty one archived: the other one is the stock account, until somebody books on the archived one', () => {
  const b = company();
  olderAccount(b, '1210', 'Filiale');
  const empty = olderAccount(b, '1210 ', 'Filiale alt');
  set(b, '1210');
  b.receive(100, 1000, '2026-01-05');
  must(archiveAccount(b.ctx, { accountId: empty }));
  assert.equal(b.run('2026-01-31').deltaRappen, 100000);
  assert.equal(b.check('2026-01').status, 'balanced');
  b.db.prepare('UPDATE account SET archived = 0 WHERE id = ?').run(empty);
  b.manual('1210 ', '2800', 5000, '2026-02-01', 'Etwas');
  must(archiveAccount(b.ctx, { accountId: empty }));
  assert.deepEqual(named(b.tryDraft('2026-02-28')), ['1210', '1210 '], 'archived does not count once it carries an entry');
});

test('a waiting draft of an older version that kept no account is not posted on one of two that look alike', () => {
  const b = company();
  olderAccount(b, '1210', 'Filiale');
  set(b, '1210');
  const draft = b.draft('2026-01-31');
  b.db.prepare('UPDATE inventory_valuation_run SET control_account_id = NULL WHERE id = ?').run(draft.id);
  olderAccount(b, '1210 ', 'Filiale alt');
  assert.equal(b.get(draft).deltaRappen, null);
  assert.deepEqual(named(inventory.inventoryValuationPost(b.ctx, { runId: draft.id, idempotencyKey: b.key() })), ['1210', '1210 ']);
});

test('the change account 4200 is found the same way, and two that look alike are named', () => {
  const b = company();
  b.db.prepare("UPDATE account SET number = '4200 ' WHERE workspace_id = ? AND number = '4200'").run(b.ws);
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31');
  assert.equal(b.ledger(END, '4200 '), -100000);
  olderAccount(b, '42 00', 'Nochmals', 'expense');
  const r = b.tryDraft(END);
  assert.deepEqual([r.error, r.looksAlike.map((a) => a.number)], ['needs_inventory_accounts', ['42 00', '4200 ']]);
});

test('freight: the variance account of the setting is found as the chart finds it, and two that look alike are named', () => {
  const b = company();
  const id = olderAccount(b, '4019 ', 'Abweichung', 'expense');
  set(b, '4019', 'landed_costs.variance_account');
  const voucher = () => {
    const line = b.receive(10, 1000, '2026-01-05');
    b.sell(5, '2026-01-06');
    return must(landedCostVoucherCreate(b.ctx, {
      costLines: [{ componentType: 'freight', amountMinor: 1000 }], targetGrLineIds: [line], effectiveDate: '2026-01-10', allocationMethod: 'by_value',
      inventoryAccountId: b.acc('1200'), clearingAccountId: b.acc('2300'), idempotencyKey: b.key(),
    })).voucher;
  };
  assert.equal(voucher().varianceAccountId, id);
  olderAccount(b, '4019', 'Abweichung neu', 'expense');
  const second = voucher();
  assert.equal(second.varianceAccountId, null);
  const r = landedCostAllocateConfirm(b.ctx, { voucherId: second.id, idempotencyKey: b.key() });
  assert.deepEqual([r.error, r.looksAlike.map((a) => a.number)], ['variance_account_required', ['4019', '4019 ']]);
});

test('a setting nothing can be read from names no account, not even one without a readable number', () => {
  const b = company();
  olderAccount(b, '-');
  assert.deepEqual(accountsNamed(b.ctx, '...'), []);
  assert.deepEqual(accountsNamed(b.ctx, '-').map((a) => a.number), ['-']);
});

test('the setting is stored the way the chart stores a number', () => {
  const b = company();
  for (const value of ['12 10', '12\u00a010', '1210\u200b', '\uff11210']) assert.equal(settingsSet(b.ctx, { key: KEY, value, idempotencyKey: b.key() }).error, 'invalid_setting_value', JSON.stringify(value));
  must(createAccount(b.ctx, { number: '1210.A', name: 'Filiale', type: 'asset', idempotencyKey: b.key() }));
  set(b, '1210.A');
  b.receive(1, 1000, '2026-01-05');
  assert.equal(b.run(END).deltaRappen, 1000);
});

test('§H-TENANT: an account of another company that looks alike is no answer', () => {
  const b = company();
  olderAccount(b, '1210 ');
  const other = company({ shared: b.shared });
  olderAccount(other, '1210');
  set(b, '1210');
  b.receive(1, 1000, '2026-01-05');
  assert.equal(b.run(END).deltaRappen, 1000);
  assert.deepEqual(accountsNamed(b.ctx, '1210').map((a) => a.number), ['1210 ']);
});

test('§H-TENANT: an entry of another company does not keep an archived account in the answer', () => {
  const b = company();
  olderAccount(b, '1210');
  must(archiveAccount(b.ctx, { accountId: olderAccount(b, '1210 ') }));
  const other = company({ shared: b.shared });
  olderAccount(other, '1210 ');
  other.manual('1210 ', '2800', 100, '2026-01-02', 'Etwas');
  assert.deepEqual(accountsNamed(b.ctx, '1210').map((a) => a.number), ['1210']);
});

// --- the way out -----------------------------------------------------------------------------------

test('the way out names freight on a wrong account, and the account the book really ran on', () => {
  const b = company();
  olderAccount(b, '1210');
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31', { inventoryAccountId: b.acc('1210') });
  const { wayOut, settingShouldName } = refused(b.tryDraft(END));
  assert.equal(settingShouldName.accountNumber, '1210');
  assert.match(wayOut['de-CH'], /^Führt 1210 deine ganze Ware, nenne 1210 in der Einstellung «Konto für den Lagerbestand»/);
  assert.match(wayOut['de-CH'], /auf einem Konto, das wirklich Ware führt.*Fracht aus einem Landkostenbeleg/s);
  assert.match(wayOut.en, /on an account that really holds goods.*freight from a landed cost voucher/s);
  set(b, '1210');
  assert.equal(b.run(END).deltaRappen, 0, 'the way out works');
  assert.equal(b.check('2026-12').status, 'balanced');
});

test('the way out never promises an account the gate would refuse too', () => {
  const b = company();
  olderAccount(b, '1210');
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31', { inventoryAccountId: b.acc('1210') });
  b.manual('1200', '2800', 5000, '2026-02-01', 'Etwas');
  assert.match(refused(b.tryDraft(END)).wayOut['de-CH'], /^Buche die Bestandesänderung von Hand/, '1200 was the setting and carries an entry');
  assert.equal(b.tryDraft(END).settingShouldName, undefined);
  set(b, '1210');
  refused(b.tryDraft(END));
});

test('a run for an account of its own is told that the setting names the right one already', () => {
  const b = company();
  olderAccount(b, '1210');
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31');
  const r = refused(b.tryDraft(END, { inventoryAccountId: b.acc('1210') }));
  assert.match(r.wayOut['de-CH'], /^Führt 1200 deine ganze Ware, bewerte ohne eigenes Konto/);
  assert.equal(r.settingShouldName, undefined);
});

test('the question about an entry does not tell an agent who paid', () => {
  const b = company();
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31');
  const entryId = b.manual('1200', '2800', 5000, '2026-02-01', 'Kauf - Erika Beispiel');
  b.db.prepare(`INSERT INTO settlement_event (id, workspace_id, source_system, source_processor, event_id, kind, day, currency, amount_minor, net_minor, entry_id, created_by, created_at)
                VALUES ('se_1', ?, 'shop', 'karte', 'e1', 'sale', '2026-02-01', 'CHF', 5000, 5000, ?, 'user_1', '2026-02-01T00:00:00.000Z')`).run(b.ws, entryId);
  const asked = (actor) => {
    const r = inventory.inventoryValuationCreate({ ...b.ctx, actor }, { asOf: '2026-02-28', idempotencyKey: b.key() });
    assert.equal(r.error, 'stock_entries_open');
    return r.entries.map((e) => [e.entryId, e.amountRappen, e.description]);
  };
  assert.deepEqual(asked('user_1'), [[entryId, 5000, 'Kauf - Erika Beispiel']]);
  assert.deepEqual(asked('agent'), [[entryId, 5000, null]]);
});

// --- the guard: nobody here reads an account number on their own -----------------------------------

test('guard: the valuation, its status, the reconciliation, the freight and the run ask the chart which account a number names', () => {
  const area = ['inventory/stockAccount.ts', 'inventory/valuationChange.ts', 'inventory/reconciliation.ts', 'inventory/agent.ts', 'inventory/valuationPolicy.ts', 'stock/valuation.ts', 'procurement/landed_cost.ts'];
  const own = [
    /FROM account\b[^`'"]*\bnumber\s*(?:=|IN|LIKE)/i,
    /(?:accountNumber|stockAccountNumber\([^)]*\)|DEFAULT_CHANGE_ACCOUNT)\s*(?:===|!==|==|!=)(?!=|\s*accountNumberKey)/,
    /(?:===|!==)\s*(?:stockAccountNumber|DEFAULT_CHANGE_ACCOUNT)/,
    /(?:control_account|variance_account)'\)\s*\.(?:trim|replace|normalize)/,
  ];
  for (const file of area) {
    const text = readFileSync(new URL(`../../src/core/${file}`, import.meta.url), 'utf8');
    for (const rule of own) assert.equal(rule.exec(text)?.[0], undefined, `${file} reads an account number itself: ask accountsNamed`);
  }
});
