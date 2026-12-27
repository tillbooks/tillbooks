// Freight goes on the stock account only (owner, 23.12.2026: refuse a voucher on any other). On a second account it would
// stand beside a stock value that holds it already, and leave the book without a valuation run for good (J06 §12, the gate).
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as procurement from '../../dist/core/procurement/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { END, company, must, oldFreight, oldStockAccount, started } from '../inventory/run-baseline-helpers.mjs';

const create = (b, line, more = {}) =>
  procurement.landedCostVoucherCreate(b.ctx, {
    costLines: [{ componentType: 'freight', amountMinor: 45000 }], targetGrLineIds: [line], effectiveDate: '2026-11-15',
    clearingAccountId: b.acc('2300'), varianceAccountId: b.acc('4000'), idempotencyKey: b.key(), ...more,
  });
const confirm = (b, voucherId, idempotencyKey = b.key()) => procurement.landedCostAllocateConfirm(b.ctx, { voucherId, idempotencyKey });
const names = (b, value) => must(settingsSet(b.ctx, { key: 'inventory.control_account', value, idempotencyKey: b.key() }), 'setting');
/** Every row a voucher could leave behind. */
const rows = (b) => ['landed_cost_voucher', 'landed_cost_target', 'landed_cost_line', 'journal_entry', 'journal_line', 'stock_movement']
  .map((t) => `${t} ${b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n}`).join(', ');

test('a voucher that names another account is refused, writes nothing, and the book keeps its valuation run', () => {
  const b = started();
  const before = rows(b);
  for (const other of ['1300', '1020', '4000']) {
    const r = create(b, b.line, { inventoryAccountId: b.acc(other) });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'not_the_stock_account');
    assert.equal(r.accountNumber, other);
    assert.equal(r.stockAccountNumber, '1200');
    assert.equal(r.setting, 'inventory.control_account');
  }
  assert.equal(rows(b), before);

  must(confirm(b, must(create(b, b.line, { inventoryAccountId: b.acc('1200') })).voucher.id));
  assert.equal(b.run(END).deltaRappen, 0);
  assert.equal(b.ledger(), b.stock());
});

test('a voucher that names none takes the stock account of the setting', () => {
  const b = started();
  const v = must(create(b, b.line)).voucher;
  assert.equal(v.inventoryAccountId, b.acc('1200'));
  must(confirm(b, v.id));
  assert.equal(b.ledger(), 145000);

  const own = company();
  names(own, '1300');
  assert.equal(must(create(own, own.receive(10, 1000, '2026-10-05'))).voucher.inventoryAccountId, own.acc('1300'));
});

test('a draft waits while the setting changes: its confirm is refused and books nothing, and it can be discarded', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  const v = must(create(b, line)).voucher;
  names(b, '1300');
  const before = rows(b);
  const r = confirm(b, v.id);
  assert.equal(r.error, 'not_the_stock_account');
  assert.deepEqual([r.accountNumber, r.stockAccountNumber], ['1200', '1300']);
  assert.equal(rows(b), before);
  must(procurement.landedCostVoucherCancel(b.ctx, { voucherId: v.id, idempotencyKey: b.key() }));
  must(confirm(b, must(create(b, line)).voucher.id));
  assert.equal(b.run(END).deltaRappen, 10000);
  assert.equal(b.ledger(END, '1300'), 55000);
});

test('runs on another account than the setting names: the voucher waits for the setting, because it would make two accounts', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  b.run('2026-10-31', { inventoryAccountId: b.acc('1300') });
  for (const given of [undefined, b.acc('1200'), b.acc('1300')]) {
    const r = create(b, line, given === undefined ? {} : { inventoryAccountId: given });
    assert.equal(r.error, 'setting_names_other_account');
    assert.equal(r.settingShouldName.accountNumber, '1300');
    assert.equal(r.stockAccountNumber, '1200');
  }
  names(b, '1300');
  must(confirm(b, must(create(b, line)).voucher.id));
  assert.equal(b.run(END).deltaRappen, 0);
  assert.equal(b.ledger(END, '1300'), b.stock());
});

test('a run stands on another account while a draft waits: its confirm is refused too, and taking the run back lets it through', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  const v = must(create(b, line)).voucher;
  const run = b.run('2026-10-31', { inventoryAccountId: b.acc('1300') });
  const before = rows(b);
  assert.equal(confirm(b, v.id).error, 'setting_names_other_account');
  assert.equal(rows(b), before);
  b.unrun(run);
  must(confirm(b, v.id));
  assert.equal(b.ledger(), 45000);
});

// Critic of 23.12.2026, F1: the refusal told a person to name the bank as the stock account, and the next run took the bank
// balance for stock.
const NO_RUN_THERE = {
  'an old voucher on the bank, taken back': (b, line) => b.unfreight(oldFreight(b, line, 10000, '2026-04-10', { account: '1020' })),
  'a run on the bank by mistake, taken back': (b) => b.unrun(b.run('2026-10-31', { inventoryAccountId: b.acc('1020') })),
  'an entry by hand on the account the setting named before': (b) => {
    b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
    oldStockAccount(b, '1300');
  },
};
for (const [what, before] of Object.entries(NO_RUN_THERE)) {
  test(`no valuation stands on the other account (${what}): the freight goes on the account the setting names`, () => {
    const b = company();
    const line = b.receive(10, 1000, '2026-03-10');
    b.manual('1020', '2800', 500000, '2026-01-01', 'Einlage');
    before(b, line);
    const on = b.db.prepare("SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = 'inventory.control_account'").get(b.ws) === undefined ? '1200' : '1300';
    const v = must(create(b, line)).voucher;
    assert.equal(v.inventoryAccountId, b.acc(on));
    must(confirm(b, v.id));
    assert.equal(b.ledger(END, on), 45000);
    assert.equal(b.ledger(END, '1020'), 500000, 'the bank is untouched');
  });
}

test('an old estimate still stands on another account, no run yet: taken back first, then the actual costs go on the stock account', () => {
  const b = company();
  must(settingsSet(b.ctx, { key: 'landed_costs.estimates', value: 'on', idempotencyKey: b.key() }), 'estimates');
  const line = b.receive(10, 1000, '2026-10-05');
  const estimate = oldFreight(b, line, 40000, '2026-10-10', { account: '1300', isEstimated: true });
  const before = rows(b);
  assert.equal(create(b, line, { trueUpOfVoucherId: estimate }).error, 'setting_names_other_account');
  assert.equal(rows(b), before);
  b.unfreight(estimate);
  must(confirm(b, must(create(b, line)).voucher.id));
  assert.deepEqual([b.ledger(END, '1300'), b.ledger()], [0, 45000]);
});

test('two accounts that look like the one the setting names: refused, both named, nothing written', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  b.db.prepare("UPDATE account SET number = '1200 ' WHERE workspace_id = ? AND number = '1300'").run(b.ws);
  const before = rows(b);
  const r = create(b, line);
  assert.equal(r.error, 'needs_inventory_accounts');
  assert.equal(r.looksAlike.length, 2);
  assert.equal(rows(b), before);
});

test('a voucher of an older version on another account can still be taken back, and the freight entered again', () => {
  const b = started();
  const v = oldFreight(b, b.line, 45000, '2026-11-15', { account: '1300' });
  assert.equal(b.ledger(END, '1300'), 45000);
  must(procurement.landedCostReverse(b.ctx, { voucherId: v, idempotencyKey: b.key() }));
  assert.equal(b.ledger(END, '1300'), 0);
  must(confirm(b, must(create(b, b.line)).voucher.id));
  assert.equal(b.ledger(), 145000);
});

test('the setting names no account: refused, nothing written', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  b.db.prepare("UPDATE account SET number = '1299' WHERE workspace_id = ? AND number = '1200'").run(b.ws);
  const before = rows(b);
  const r = create(b, line);
  assert.equal(r.error, 'needs_inventory_accounts');
  assert.equal(rows(b), before);
});

test('§H-IDEMPOTENT: a replay answers as the first time, even after the setting changed', () => {
  const b = company();
  const line = b.receive(10, 1000, '2026-10-05');
  const first = create(b, line, { idempotencyKey: 'same' });
  const booked = confirm(b, must(first).voucher.id, 'same-confirm');
  must(booked);
  oldStockAccount(b, '1300');
  const before = rows(b);
  assert.deepEqual(create(b, line, { idempotencyKey: 'same' }), first);
  assert.deepEqual(confirm(b, first.voucher.id, 'same-confirm'), booked);
  assert.equal(rows(b), before);
});

test('§H-TENANT: what another company does with its accounts changes nothing here', () => {
  const a = started();
  const other = company({ shared: a.shared });
  other.receive(10, 1000, '2026-10-05');
  names(other, '1300');
  other.run('2026-10-31');
  must(confirm(a, must(create(a, a.line)).voucher.id));
  const foreign = create(a, a.line, { inventoryAccountId: other.acc('1200') });
  assert.equal(foreign.error, 'invalid_reference');
  assert.equal(a.run(END).deltaRappen, 0);
});
