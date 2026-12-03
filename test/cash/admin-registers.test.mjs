// @ts-nocheck
// D243 R06: several Kassen, the transfer between them, and the Kasse's own rights. SYNTHETIC DATA ONLY: every
// name, number and amount is invented for this suite ("Beispiel Laden GmbH", "Markt Bärenplatz").

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { listRegisters, moneyLedgerAccountIds } from '../../dist/core/cash/index.js';
import { registerBalance, withCashRight } from '../../dist/core/cash/admin/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const human = (deps) => ({ ...deps, actor: 'studio' });

function world(name = 'Beispiel Laden GmbH', key = 'ws') {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const h = human(deps);
  const call = (verb, input = {}) => getAction(verb).run(h, { workspaceId, ...input });
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, workspaceId, accId, h, call, ctx };
}

function several(t, key = 'set-several') {
  const r = t.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: key });
  assert.equal(r.ok, true, JSON.stringify(r));
}

function sale(t, amount, key, date = '2026-03-02', account = '1000') {
  const r = t.call('post_entry', {
    date,
    description: 'Barverkauf',
    source: 'manual',
    lines: [{ account: t.accId(account), debit: amount }, { account: t.accId('3200'), credit: amount }],
    idempotencyKey: key,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

const count = (t, table) => t.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(t.workspaceId).n;

test('cash.registers=one (k2, default): a second Kasse is refused module_disabled, the book keeps its one Kasse', () => {
  const t = world();
  const r = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 'c-1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'module_disabled');
  assert.equal(r.setting, 'cash.registers');
  assert.equal(count(t, 'cash_register'), 0, 'a refusal writes nothing, not even the default Kasse');
});

test('several Kassen: the default on 1000 is stored first, the new one gets 1001 of its own, idempotent', () => {
  const t = world();
  several(t);
  const r = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 'c-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.register.ledgerAccountNumber, '1001');
  assert.equal(r.register.kind, 'till');
  assert.equal(r.register.isDefault, false);
  assert.equal(r.accountCreated, true);
  const regs = listRegisters(t.ctx);
  assert.equal(regs.length, 2);
  assert.equal(regs[0].isDefault, true);
  assert.equal(regs[0].ledgerAccountNumber, '1000');
  const acc = t.deps.store.db.prepare("SELECT type, name FROM account WHERE workspace_id = ? AND number = '1001'").get(t.workspaceId);
  assert.deepEqual(acc, { type: 'asset', name: 'Markt' }, 'the Kasse IS a chart account, never a sub-ledger');
  assert.equal(moneyLedgerAccountIds(t.ctx).has(r.register.ledgerAccountId), true, 'a new Kasse is a money account at once');

  const again = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 'c-1' });
  assert.deepEqual(again, r, 'a replay answers the first result');
  assert.equal(count(t, 'cash_register'), 2, 'and writes no second row');
  const accounts = t.deps.store.db.prepare("SELECT COUNT(*) AS n FROM account WHERE workspace_id = ? AND number LIKE '100_'").get(t.workspaceId).n;
  assert.equal(accounts, 2);

  const next = t.call('create_cash_register', { name: 'Laden 2', idempotencyKey: 'c-2' });
  assert.equal(next.register.ledgerAccountNumber, '1002');
});

test('an existing account is chosen only when it is a free asset account', () => {
  const t = world();
  several(t);
  const expense = t.call('create_cash_register', { name: 'X', ledgerAccountId: t.accId('6500'), idempotencyKey: 'c-x' });
  assert.equal(expense.error, 'account_type_mismatch');
  const bank = t.call('create_cash_register', { name: 'Y', ledgerAccountId: t.accId('1000'), idempotencyKey: 'c-y' });
  assert.equal(bank.error, 'account_in_use', 'the default Kasse holds 1000');
  assert.equal(count(t, 'cash_register'), 0, 'the refused create rolled the default Kasse back too');
  const byNumber = t.call('create_cash_register', { name: 'Kiosk', accountNumber: '1005', idempotencyKey: 'c-z' });
  assert.equal(byNumber.ok, true, JSON.stringify(byNumber));
  assert.equal(byNumber.register.ledgerAccountNumber, '1005');
});

test('ka-multi-safe and ka-multi-float: a Tresor is a Kasse of kind safe; the float comes from the setting or the call', () => {
  const t = world();
  const refused = t.call('create_cash_register', { name: 'Tresor', kind: 'safe', idempotencyKey: 's-0' });
  assert.equal(refused.error, 'module_disabled');
  several(t);
  assert.equal(t.call('settings_set', { key: 'cash.float_minor', value: 20000, idempotencyKey: 'f-set' }).ok, true);
  const safe = t.call('create_cash_register', { name: 'Tresor', kind: 'safe', floatMinor: 0, idempotencyKey: 's-1' });
  assert.equal(safe.register.kind, 'safe');
  assert.equal(safe.register.floatMinor, 0);
  const till = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 's-2' });
  assert.equal(till.register.floatMinor, 20000, 'a new Kasse takes cash.float_minor');
  const upd = t.call('update_cash_register', { registerId: till.registerId, floatMinor: 15000, name: 'Markt Bärenplatz', idempotencyKey: 'u-1' });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.register.floatMinor, 15000);
  assert.equal(upd.register.name, 'Markt Bärenplatz');
  assert.equal(upd.changed, true);
  const same = t.call('update_cash_register', { registerId: till.registerId, floatMinor: 15000, idempotencyKey: 'u-2' });
  assert.equal(same.changed, false);
  // The default Kasse can be renamed while it is still implicit: it is stored first.
  const def = t.call('update_cash_register', { registerId: 'default', name: 'Laden', idempotencyKey: 'u-3' });
  assert.equal(def.ok, true, JSON.stringify(def));
  assert.equal(def.register.isDefault, true);
  assert.equal(def.register.name, 'Laden');
});

test('ka-multi-location: the cost centre follows cash.register_cost_center and is checked per workspace', () => {
  const t = world();
  several(t);
  const cc = t.call('create_cost_center', { code: 'F1', name: 'Filiale Thun', idempotencyKey: 'cc-1' });
  assert.equal(cc.ok, true, JSON.stringify(cc));
  const ccId = cc.costCenterId ?? cc.id ?? cc.costCenter?.id;
  const off = t.call('create_cash_register', { name: 'Thun', costCenterId: ccId, idempotencyKey: 'l-0' });
  assert.equal(off.error, 'module_disabled');
  assert.equal(off.setting, 'cash.register_cost_center');
  assert.equal(t.call('settings_set', { key: 'cash.register_cost_center', value: 'required', idempotencyKey: 'cc-set' }).ok, true);
  assert.equal(t.call('create_cash_register', { name: 'Thun', idempotencyKey: 'l-1' }).field, 'costCenterId');
  assert.equal(t.call('create_cash_register', { name: 'Thun', costCenterId: 'cc-nope', idempotencyKey: 'l-2' }).error, 'cost_center_not_found');
  const made = t.call('create_cash_register', { name: 'Thun', costCenterId: ccId, idempotencyKey: 'l-3' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.register.costCenterId, ccId);

  // §H-TENANT: another workspace's cost centre is not found here.
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Firma AG', 'ws-2');
  const foreign = getAction('create_cost_center').run(t.h, { workspaceId: other, code: 'F9', name: 'Fremd', idempotencyKey: 'cc-9' });
  const foreignId = foreign.costCenterId ?? foreign.id ?? foreign.costCenter?.id;
  assert.equal(t.call('create_cash_register', { name: 'Fremd', costCenterId: foreignId, idempotencyKey: 'l-4' }).error, 'cost_center_not_found');
});

test('ka-use-fx: a EUR Kasse needs cash.foreign_currency on, and books in EUR under §H-FX', () => {
  const t = world();
  several(t);
  const off = t.call('create_cash_register', { name: 'Euro', currency: 'EUR', idempotencyKey: 'fx-0' });
  assert.equal(off.error, 'module_disabled');
  assert.equal(off.setting, 'cash.foreign_currency');
  assert.equal(t.call('settings_set', { key: 'cash.foreign_currency', value: 'on', idempotencyKey: 'fx-set' }).ok, true);
  const a = t.call('create_cash_register', { name: 'Euro Laden', currency: 'EUR', idempotencyKey: 'fx-1' });
  const b = t.call('create_cash_register', { name: 'Euro Tresor', kind: 'safe', currency: 'EUR', idempotencyKey: 'fx-2' });
  assert.equal(a.register.currency, 'EUR');
  // Fund the EUR Kasse with a EUR entry at a stated rate.
  const fund = t.call('post_entry', {
    date: '2026-03-02',
    description: 'Euro-Verkauf',
    source: 'manual',
    currency: 'EUR',
    fxRate: '0.95',
    lines: [{ account: a.register.ledgerAccountId, debit: 10000 }, { account: t.accId('3200'), credit: 10000 }],
    idempotencyKey: 'fx-fund',
  });
  assert.equal(fund.ok, true, JSON.stringify(fund));
  const mixed = t.call('transfer_cash', { fromRegisterId: a.registerId, toRegisterId: 'default', amountMinor: 1000, date: '2026-03-02', idempotencyKey: 'fx-t0' });
  assert.equal(mixed.error, 'currency_mismatch');
  const moved = t.call('transfer_cash', { fromRegisterId: a.registerId, toRegisterId: b.registerId, amountMinor: 4000, date: '2026-03-02', fxRate: '0.95', idempotencyKey: 'fx-t1' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.currency, 'EUR');
  const lines = t.deps.store.db
    .prepare('SELECT currency, debit_minor, credit_minor, base_debit_minor, base_credit_minor, fx_rate FROM journal_line WHERE entry_id = ? ORDER BY debit_minor DESC')
    .all(moved.entryId);
  assert.deepEqual(lines.map((l) => [l.currency, l.debit_minor, l.credit_minor, l.base_debit_minor, l.base_credit_minor]), [
    ['EUR', 4000, 0, 3800, 0],
    ['EUR', 0, 4000, 0, 3800],
  ]);
  assert.equal(registerBalance(t.ctx, listRegisters(t.ctx).find((r) => r.id === b.registerId)).balanceMinor, 4000);
});

test('ka-multi-transfer: one balanced entry, no VAT, idempotent on rows; refusals and the negative warning', () => {
  const t = world();
  several(t);
  sale(t, 50000, 'fund');
  const safe = t.call('create_cash_register', { name: 'Tresor', kind: 'safe', idempotencyKey: 'safe' });
  const r = t.call('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 30000, date: '2026-03-02', idempotencyKey: 't-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.warnings, []);
  const lines = t.deps.store.db
    .prepare('SELECT account_id, debit_minor, credit_minor, tax_code FROM journal_line WHERE entry_id = ? ORDER BY debit_minor DESC')
    .all(r.entryId);
  assert.deepEqual(lines, [
    { account_id: safe.register.ledgerAccountId, debit_minor: 30000, credit_minor: 0, tax_code: null },
    { account_id: t.accId('1000'), debit_minor: 0, credit_minor: 30000, tax_code: null },
  ]);
  const entries = count(t, 'journal_entry');
  const again = t.call('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 30000, date: '2026-03-02', idempotencyKey: 't-1' });
  assert.deepEqual(again, r);
  assert.equal(count(t, 'journal_entry'), entries, 'a replay posts no second entry');
  assert.equal(count(t, 'cash_transfer'), 1, 'and records no second transfer');

  assert.equal(t.call('transfer_cash', { fromRegisterId: safe.registerId, toRegisterId: safe.registerId, amountMinor: 1, date: '2026-03-02', idempotencyKey: 't-2' }).error, 'same_register');
  assert.equal(t.call('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 0, date: '2026-03-02', idempotencyKey: 't-3' }).field, 'amountMinor');
  const neg = t.call('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 30000, date: '2026-03-02', idempotencyKey: 't-4' });
  assert.equal(neg.ok, true, JSON.stringify(neg));
  assert.deepEqual(neg.warnings, ['source_negative'], 'k4: a Kasse going negative is warned, not refused');

  // The append-only record of the money fact.
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_transfer').run(), /append-only/);
  // The correction is a reversing entry of the transfer's entry.
  const rev = t.call('reverse_entry', { entryId: r.entryId, date: '2026-03-03', idempotencyKey: 't-rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const list = t.call('list_cash_transfers', { registerId: safe.registerId });
  assert.equal(list.transfers.length, 2);
});

test('archive: never the default Kasse, never a Kasse with money; history stays; unarchive brings it back', () => {
  const t = world();
  several(t);
  const markt = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 'm' });
  assert.equal(t.call('archive_cash_register', { registerId: 'default', idempotencyKey: 'a-0' }).error, 'register_is_default');
  sale(t, 12000, 'fund-m', '2026-03-02', '1001');
  const full = t.call('archive_cash_register', { registerId: markt.registerId, idempotencyKey: 'a-1' });
  assert.equal(full.error, 'register_not_empty');
  assert.equal(full.balanceMinor, 12000);
  assert.equal(t.call('transfer_cash', { fromRegisterId: markt.registerId, toRegisterId: 'default', amountMinor: 12000, date: '2026-03-03', idempotencyKey: 'empty' }).ok, true);
  const done = t.call('archive_cash_register', { registerId: markt.registerId, idempotencyKey: 'a-2' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.register.archived, true);
  assert.equal(listRegisters(t.ctx).some((r) => r.id === markt.registerId), false, 'it leaves the live list');
  assert.equal(moneyLedgerAccountIds(t.ctx).has(markt.register.ledgerAccountId), false);
  const lines = t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE account_id = ?').get(markt.register.ledgerAccountId).n;
  assert.equal(lines, 2, 'its history stays');
  assert.equal(t.call('transfer_cash', { fromRegisterId: 'default', toRegisterId: markt.registerId, amountMinor: 1, date: '2026-03-04', idempotencyKey: 'arch-t' }).error, 'register_archived');
  const back = t.call('unarchive_cash_register', { registerId: markt.registerId, idempotencyKey: 'a-3' });
  assert.equal(back.register.archived, false);
});

test('§H-TENANT: another workspace never resolves this Kasse', () => {
  const t = world();
  several(t);
  const markt = t.call('create_cash_register', { name: 'Markt', idempotencyKey: 'm' });
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Firma AG', 'ws-2');
  const there = (verb, input) => getAction(verb).run(t.h, { workspaceId: other, ...input });
  assert.equal(there('update_cash_register', { registerId: markt.registerId, name: 'Fremd', idempotencyKey: 'x-1' }).error, 'register_not_found');
  assert.equal(there('archive_cash_register', { registerId: markt.registerId, idempotencyKey: 'x-2' }).error, 'register_not_found');
  assert.equal(there('transfer_cash', { fromRegisterId: 'default', toRegisterId: markt.registerId, amountMinor: 1, date: '2026-03-02', idempotencyKey: 'x-3' }).error, 'register_not_found');
  assert.equal(there('list_cash_transfers', {}).transfers.length, 0);
});

/** A member seated on a custom role holding exactly `capabilities` (the A24 product verbs). */
function seated(t, capabilities, tag) {
  const role = t.call('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `role-${tag}` });
  assert.equal(role.ok, true, JSON.stringify(role));
  const invited = t.call('invite_member', { email: `${tag}@laden.example`, role: role.roleId, idempotencyKey: `inv-${tag}` });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  const seat = t.call('list_members').members.find((m) => m.actorId === 'agent');
  assert.equal(t.call('set_role', { memberId: seat.memberId, role: role.roleId }).ok, true);
  return (verb, input = {}) => getAction(verb).run({ ...t.deps, actor: 'agent' }, { workspaceId: t.workspaceId, ...input });
}

test('ka-multi-right: a cashier with cash.enter, cash.count and cash.read moves cash and is refused post_entry', () => {
  const t = world();
  several(t);
  sale(t, 50000, 'fund');
  const safe = t.call('create_cash_register', { name: 'Tresor', kind: 'safe', idempotencyKey: 'safe' });
  const cashier = seated(t, ['cash.enter', 'cash.count', 'cash.read'], 'kasse');

  const listed = cashier('list_cash_registers');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.registers.length, 2);
  const moved = cashier('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 20000, date: '2026-03-02', idempotencyKey: 'k-1' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const row = t.deps.store.db.prepare('SELECT created_by FROM cash_transfer WHERE id = ?').get(moved.transferId);
  assert.equal(row.created_by, 'agent', 'the transfer names the person who made it');

  const post = cashier('post_entry', { date: '2026-03-02', description: 'x', source: 'manual', lines: [{ account: t.accId('6500'), debit: 100 }, { account: t.accId('1000'), credit: 100 }], idempotencyKey: 'k-2' });
  assert.equal(post.ok, false);
  assert.equal(post.error, 'permission_denied');
  assert.equal(post.capability, 'post');
  assert.equal(cashier('create_cash_register', { name: 'Neu', idempotencyKey: 'k-3' }).error, 'permission_denied');

  // A role without the cash rights is refused the transfer at the boundary, naming cash.enter.
  const reader = seated(t, ['read_books'], 'leser');
  const refused = reader('transfer_cash', { fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 1, date: '2026-03-02', idempotencyKey: 'k-4' });
  assert.equal(refused.error, 'permission_denied');
  assert.equal(refused.capability, 'cash.enter');
  assert.equal(reader('list_cash_registers').capability, 'cash.read', 'the cash read is its own domain');
});

test('withCashRight answers only the post assert, with post or the cash right; every other right is unchanged', () => {
  const asked = [];
  const port = { assert: (c) => (asked.push(c), c === 'cash.enter' ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) };
  const ctx = withCashRight({ capabilities: port }, 'cash.enter');
  assert.equal(ctx.capabilities.assert('post').ok, true);
  assert.equal(ctx.capabilities.assert('pay').ok, false, 'a cash right never stands in for pay');
  assert.deepEqual(asked, ['post', 'cash.enter', 'pay']);
  const none = withCashRight({ capabilities: { assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } }, 'cash.count');
  assert.equal(none.capabilities.assert('post').capability, 'cash.count', 'the refusal names the cash right the role is missing');
});

test('the built-in bundles: bookkeeper and treuhaender hold the four cash rights, the agent enters and reads only (k14)', async () => {
  const { BUILTIN_ROLE_DEFAULTS, VIEWER_CAPABILITIES } = await import('../../dist/core/access/capabilities.js');
  for (const role of ['bookkeeper', 'treuhaender']) {
    for (const c of ['cash.enter', 'cash.count', 'cash.close', 'cash.read']) assert.ok(BUILTIN_ROLE_DEFAULTS.get(role).includes(c), `${role} ${c}`);
  }
  const agent = BUILTIN_ROLE_DEFAULTS.get('agent');
  assert.ok(agent.includes('cash.enter') && agent.includes('cash.read'));
  assert.ok(!agent.includes('cash.count') && !agent.includes('cash.close'));
  assert.ok(VIEWER_CAPABILITIES.includes('cash.read') && !VIEWER_CAPABILITIES.includes('cash.enter'));
});

test('the REST twin: transfer_cash and list_cash_registers answer through handleRest', () => {
  const t = world();
  several(t);
  sale(t, 10000, 'fund');
  const safe = t.call('create_cash_register', { name: 'Tresor', kind: 'safe', idempotencyKey: 'safe' });
  const res = handleRest('transfer_cash', { workspaceId: t.workspaceId, fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 5000, date: '2026-03-02', idempotencyKey: 'rest-1' }, t.h);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.amountMinor, 5000);
  const list = handleRest('list_cash_registers', { workspaceId: t.workspaceId }, t.h);
  assert.equal(list.status, 200);
  assert.equal(list.body.registers.length, 2);
});
