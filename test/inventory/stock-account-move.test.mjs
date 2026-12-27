// The stock account stays while something of TILL stands on it (owner, 23.12.2026). The setting used to move at any time; the next
// freight then went on the new account, and neither account could be valued again, not even with everything taken back
// (critic of 23.12.2026, G1). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { configApply, configDiff } from '../../dist/core/customization/package/package.js';
import { configRevert } from '../../dist/core/customization/package/revert.js';
import { lockPeriodSealed, softCloseMonth } from '../../dist/core/ledger/periods.js';
import * as procurement from '../../dist/core/procurement/index.js';
import { severalStockAccounts } from '../../dist/core/inventory/stockAccount.js';
import { settingRuleProblem, settingsGet, settingsHistory, settingsReset, settingsSet } from '../../dist/core/settings/index.js';
import { END, company, generator, must, oldFreight, oldStockAccount, started } from './run-baseline-helpers.mjs';

const KEY = 'inventory.control_account';
const move = (b, value, more = {}) => settingsSet(b.ctx, { key: KEY, value, idempotencyKey: b.key(), ...more });
const named = (b) => must(settingsGet(b.ctx, { key: KEY })).setting.value;
const valuable = (b, number) => severalStockAccounts(b.ctx, b.acc(number)) === null;
const rows = (b) => ['workspace_setting', 'workspace_setting_change', 'landed_cost_voucher', 'journal_entry', 'journal_line']
  .map((t) => `${t} ${b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n}`).join(', ');
const create = (b, line, more = {}) => procurement.landedCostVoucherCreate(b.ctx, {
  costLines: [{ componentType: 'freight', amountMinor: 10000 }], targetGrLineIds: [line], effectiveDate: '2026-11-15',
  clearingAccountId: b.acc('2300'), varianceAccountId: b.acc('4000'), idempotencyKey: b.key(), ...more,
});
const bookFreight = (b, line) => {
  const v = must(create(b, line)).voucher.id;
  must(procurement.landedCostAllocateConfirm(b.ctx, { voucherId: v, idempotencyKey: b.key() }));
  return v;
};

test('G1: freight stands on 1200, the setting stays, the second freight goes on 1200 and the book is valued', () => {
  const b = company();
  const [one, two] = [b.receive(10, 1000, '2026-10-05'), b.receive(10, 1000, '2026-10-06')];
  bookFreight(b, one);
  const before = rows(b);
  const r = move(b, '1300');
  assert.equal(r.error, 'stock_account_in_use');
  assert.deepEqual([r.key, r.stockAccountNumber, r.runs, r.vouchers], [KEY, '1200', 0, 1]);
  assert.equal(rows(b), before);
  assert.equal(move(b, '1300', { reason: 'Neuer Kontenplan' }).error, 'stock_account_in_use', 'a reason does not open it');
  bookFreight(b, two);
  assert.equal(b.run(END).deltaRappen, 20000);
  assert.equal(b.ledger(), b.stock());
});

test('a posted run stands on it: set and reset are refused, the same account in other words is not a move', () => {
  const b = company();
  must(move(b, '1300'));
  b.receive(10, 1000, '2026-10-05');
  b.run('2026-10-31');
  assert.equal(move(b, '1200').error, 'stock_account_in_use');
  const reset = settingsReset(b.ctx, { key: KEY, idempotencyKey: b.key() });
  assert.deepEqual([reset.error, reset.stockAccountNumber, reset.runs, reset.vouchers], ['stock_account_in_use', '1300', 1, 0]);
  assert.equal(move(b, '9999').error, 'stock_account_in_use', 'a number the chart does not have');
  assert.equal(named(b), '1300');
  must(move(b, '1300'));

  const c = started();
  must(move(c, '1200'));
  must(settingsReset(c.ctx, { key: KEY, idempotencyKey: c.key() }));
});

test('nothing booked yet: the setting moves freely', () => {
  const b = company();
  b.receive(10, 1000, '2026-10-05');
  must(move(b, '1300'));
  must(move(b, '1200'));
  b.run(END);
  assert.equal(b.ledger(), 10000);
});

test('everything of TILL taken back: moving takes a reason, because the book gets no valuation afterwards', () => {
  const b = company();
  const v = bookFreight(b, b.receive(10, 1000, '2026-10-05'));
  b.unfreight(v);
  const r = move(b, '1300');
  assert.deepEqual([r.error, r.key, r.stockAccountNumber], ['reason_required', KEY, '1200']);
  assert.equal(named(b), '1200');
  must(move(b, '1300', { reason: 'Falsches Konto' }));
  assert.equal(named(b), '1300');
  assert.match(JSON.stringify(must(settingsHistory(b.ctx, { key: KEY }))), /Falsches Konto/);
});

test('only entries by hand on it: a reason too, and a mistyped bank account is put right with one', () => {
  const b = company();
  b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  assert.equal(move(b, '1300').error, 'reason_required');

  const c = company();
  c.manual('1020', '2800', 500000, '2026-01-01', 'Einlage');
  must(move(c, '1020'));
  assert.equal(move(c, '1200').error, 'reason_required');
  must(move(c, '1200', { reason: 'Vertippt' }));
  assert.equal(must(create(c, c.receive(10, 1000, '2026-10-05'))).voucher.inventoryAccountId, c.acc('1200'));
});

test('a run stands on another account than the setting names: the setting may be put right', () => {
  const b = company();
  b.receive(10, 1000, '2026-10-05');
  b.run('2026-10-31', { inventoryAccountId: b.acc('1300') });
  must(move(b, '1300'));
  assert.equal(b.run(END).deltaRappen, 0);
});

test('a run stands on its account by its own row or by its lines: one without lines, and an older one that kept no account', () => {
  const empty = company();
  const line = empty.receive(10, 1000, '2026-10-05');
  empty.run('2026-10-31', { inventoryAccountId: empty.acc('1300') });
  empty.sell(10, '2026-11-02');
  const last = empty.run('2026-11-30', { inventoryAccountId: empty.acc('1300') });
  assert.equal(last.lineCount, 0);
  empty.db.prepare("UPDATE inventory_valuation_run SET status = 'reversed' WHERE id <> ?").run(last.id);
  assert.equal(create(empty, line).error, 'setting_names_other_account');

  const older = company();
  const other = older.receive(10, 1000, '2026-10-05');
  older.oldRun('2026-10-31', '1300');
  assert.equal(create(older, other).settingShouldName.accountNumber, '1300');
  must(move(older, '1300'));
  assert.equal(move(older, '1200').error, 'stock_account_in_use');
});

test('a book that cannot be valued already loses nothing: the setting moves', () => {
  const b = started();
  oldFreight(b, b.line, 1000, '2026-11-15', { account: '1300' });
  must(move(b, '1300'));
});

// Critic of 23.12.2026, H1: the rule looked at today's account only, and the run or freight stood on a third one.
for (const what of ['run', 'freight']) {
  test(`H1: a ${what} stands on 1300, the setting names 1200: it may move to 1300 and nowhere else`, () => {
    const b = company();
    b.manual('1020', '2800', 500000, '2026-01-01', 'Einlage');
    const line = b.receive(10, 1000, '2026-10-05');
    if (what === 'run') b.run('2026-10-31', { inventoryAccountId: b.acc('1300') });
    else oldFreight(b, line, 1000, '2026-10-10', { account: '1300' });
    const r = move(b, '1020', { reason: 'Probe' });
    assert.deepEqual([r.error, r.stockAccountNumber], ['stock_account_in_use', '1300']);
    assert.equal(settingRuleProblem(b.ctx, KEY, '1020').error, 'stock_account_person_only', 'a configuration package too');
    must(move(b, '1300'));
    b.run(END);
    assert.equal(b.ledger(END, '1300'), b.stock());
  });
}

test('H3: a number the chart does not have asks for the reason like any other', () => {
  const b = company();
  b.manual('1200', '2800', 100000, '2026-01-01', 'Eröffnung');
  assert.equal(move(b, '1299').error, 'reason_required');
});

// Critic of 23.12.2026, H2: "take them back first" cannot be followed in a closed year, and the next freight went on the bank.
for (const what of ['run', 'freight']) {
  test(`H2: a ${what} stands on the mistyped bank in a closed year: the setting moves with a reason, and freight goes on`, () => {
    const b = company();
    b.manual('1020', '2800', 500000, '2025-01-01', 'Einlage');
    must(move(b, '1020'));
    const [one, two] = [b.receive(10, 1000, '2025-03-10'), b.receive(10, 1000, '2025-03-12')];
    let undo;
    if (what === 'run') { const run = b.run('2025-04-30'); undo = () => b.unrun(run); }
    else { const v = must(create(b, one, { effectiveDate: '2025-04-10' })).voucher.id; must(procurement.landedCostAllocateConfirm(b.ctx, { voucherId: v, idempotencyKey: b.key() })); undo = () => b.unfreight(v); }
    assert.equal(move(b, '1200', { reason: 'Vertippt' }).error, 'stock_account_in_use', 'the year is open: it can be taken back');
    must(lockPeriodSealed(b.ctx, { period: '2025', reason: 'year_close', idempotencyKey: b.key() }));
    assert.throws(undo, /period_locked/);
    assert.equal(move(b, '1200').error, 'reason_required');
    must(move(b, '1200', { reason: 'Vertippt' }));
    const v = must(create(b, two, { effectiveDate: '2026-05-10' })).voucher;
    assert.equal(v.inventoryAccountId, b.acc('1200'));
    must(procurement.landedCostAllocateConfirm(b.ctx, { voucherId: v.id, idempotencyKey: b.key() }));
  });
}

test('H2 in a book where nobody decided: the freight waits, says so, and the setting there and back with a reason lets it through', () => {
  const b = company();
  const [one, two] = [b.receive(10, 1000, '2025-03-10'), b.receive(10, 1000, '2025-03-12')];
  oldFreight(b, one, 1000, '2025-04-10', { account: '1300' });
  must(lockPeriodSealed(b.ctx, { period: '2025', reason: 'year_close', idempotencyKey: b.key() }));
  const r = create(b, two, { effectiveDate: '2026-05-10' });
  assert.deepEqual([r.error, r.settingShouldName.accountNumber, r.closed], ['setting_names_other_account', '1300', 1]);
  must(move(b, '1300'));
  assert.equal(move(b, '1200').error, 'reason_required');
  must(move(b, '1200', { reason: 'Die Ware liegt auf 1200' }));
  must(create(b, two, { effectiveDate: '2026-05-10' }));
});

test('a run after the move is not covered by its reason', () => {
  const b = company();
  b.manual('1300', '2800', 100000, '2025-01-01', 'Eröffnung');
  must(move(b, '1300'));
  must(move(b, '1200', { reason: 'Vertippt' }));
  const line = b.receive(10, 1000, '2025-03-10');
  b.run('2025-04-30', { inventoryAccountId: b.acc('1300') });
  must(lockPeriodSealed(b.ctx, { period: '2025', reason: 'year_close', idempotencyKey: b.key() }));
  assert.equal(create(b, line, { effectiveDate: '2026-05-10' }).error, 'setting_names_other_account');
});

// Critic of 23.12.2026, K1: any text in the history of the setting counted as a person's reason. All five books: an older version's
// freight stands on 1300 in the closed year 2025, the setting names 1200.
const closedYear = () => {
  const b = company();
  const [one, two] = [b.receive(10, 1000, '2025-03-10'), b.receive(10, 1000, '2025-03-12')];
  oldFreight(b, one, 1000, '2025-04-10', { account: '1300' });
  must(lockPeriodSealed(b.ctx, { period: '2025', reason: 'year_close', idempotencyKey: b.key() }));
  return { b, next: () => create(b, two, { effectiveDate: '2026-05-10' }) };
};

test('K1: a package that pins the account in force lets no freight through', () => {
  const { b, next } = closedYear();
  const pack = { format: 'till.config', formatVersion: 1, layers: { settings: { [KEY]: '1200' } } };
  const { previewSha256 } = must(configDiff(b.ctx, { package: pack }));
  must(configApply(b.ctx, { package: pack, expectPreviewSha256: previewSha256, idempotencyKey: b.key() }));
  assert.equal(next().error, 'setting_names_other_account');
});

test('K1: a revert never makes the move, whatever reason it carries; the person makes it by hand', () => {
  const { b, next } = closedYear();
  must(move(b, '1300'));
  const changeSet = b.db.prepare('SELECT change_set AS id FROM config_change ORDER BY rowid DESC').get().id;
  for (const reason of [undefined, 'Die Ware liegt auf 1200']) {
    assert.match(JSON.stringify(configRevert(b.ctx, { changeSet, reason, idempotencyKey: b.key() })), /stock_account_person_only/);
    assert.equal(named(b), '1300');
  }
  must(move(b, '1200', { reason: 'Die Ware liegt auf 1200' }));
  must(next());
});

test('K1: a reason on a change that moves nothing lets no freight through', () => {
  const { b, next } = closedYear();
  must(move(b, '1200', { reason: 'Standard' }));
  assert.equal(next().error, 'setting_names_other_account', 'set again');
  oldStockAccount(b, '1200');
  must(settingsReset(b.ctx, { key: KEY, reason: 'Aufräumen', idempotencyKey: b.key() }));
  assert.equal(next().error, 'setting_names_other_account', 'reset');
});

// An older version let every way move the setting. Its configuration ledger says which one it was, and only one of them counts.
for (const [way, row, counts] of [
  ['a person by hand, with a reason', {}, true],
  ['a person by hand, without a reason', { reason: ' ' }, false],
  ['a revert', { source: 'revert', reason: 'revert cs_1: Ware auf 1200' }, false],
  ['a package', { source: 'package', reason: 'package 38c2' }, false],
  ['an automation', { source: 'automation' }, false],
  ['an agent', { seat: 'agent' }, false],
  ['an approved Vorschlag', { vorschlag: 'act_1' }, false],
]) {
  test(`an older version moved it afterwards, ${way}: the next freight ${counts ? 'goes on' : 'waits'}`, () => {
    const { b, next } = closedYear();
    must(move(b, '1300'));
    const { reason, seat, source, vorschlag } = { reason: 'Ware auf 1200', seat: 'person', source: 'direct', vorschlag: null, ...row };
    const [id, at] = [b.shared.ids.next('wsc'), b.shared.clock.now()];
    b.db.prepare('UPDATE workspace_setting SET value_json = ? WHERE workspace_id = ? AND key = ?').run('"1200"', b.ws, KEY);
    b.db.prepare(`INSERT INTO workspace_setting_change (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at)
                  VALUES (?, ?, ?, 'set', '"1300"', '"1200"', ?, 'user_1', ?)`).run(id, b.ws, KEY, reason, at);
    b.db.prepare(`INSERT INTO config_change (id, workspace_id, change_set, seq, area, object, op, before_json, after_json, actor, seat, source, vorschlag, area_row_id, reason, at)
                  VALUES (?, ?, ?, 1, 'settings', ?, 'set', '"1300"', '"1200"', 'user_1', ?, ?, ?, ?, ?, ?)`).run(`cfc_${id}`, b.ws, `cs_${id}`, KEY, seat, source, vorschlag, id, reason, at);
    assert.equal(next().error, counts ? undefined : 'setting_names_other_account');
  });
}

test('K1: a move without a reason lets no freight through', () => {
  const { b, next } = closedYear();
  must(move(b, '1300'));
  oldStockAccount(b, '1200');
  assert.equal(next().error, 'setting_names_other_account');
});

test('what can still be taken back is asked for first, also beside a closed year', () => {
  const { b, next } = closedYear();
  const v = oldFreight(b, b.receive(10, 1000, '2026-02-01'), 500, '2026-02-10', { account: '1300' });
  must(move(b, '1300'));
  const r = move(b, '1200', { reason: 'Die Ware liegt auf 1200' });
  assert.deepEqual([r.error, r.vouchers], ['stock_account_in_use', 1]);
  oldStockAccount(b, '1200');
  assert.equal(next().error, 'setting_names_other_account', 'an older version moved it all the same');
  b.unfreight(v);
  assert.equal(next().error, 'setting_names_other_account', 'the closed year still asks for a reason');
  must(move(b, '1300'));
  must(move(b, '1200', { reason: 'Die Ware liegt auf 1200' }));
  must(next());
});

test('a reason given for the closed year does not cover what an older version booked afterwards', () => {
  const { b, next } = closedYear();
  must(move(b, '1300'));
  must(move(b, '1200', { reason: 'Die Ware liegt auf 1200' }));
  oldFreight(b, b.receive(10, 1000, '2026-02-01'), 500, '2026-02-10', { account: '1300' });
  assert.equal(next().error, 'setting_names_other_account', 'it can still be taken back');
  must(lockPeriodSealed(b.ctx, { period: '2026-02', reason: 'year_close', idempotencyKey: b.key() }));
  const r = next();
  assert.deepEqual([r.error, r.closed], ['setting_names_other_account', 2], 'closed too, and later than the reason');
});

test('a month a person closed is no closed year: it can be opened again', () => {
  const b = company();
  bookFreight(b, b.receive(10, 1000, '2026-10-05'));
  must(softCloseMonth(b.ctx, { period: '2026-11', idempotencyKey: b.key() }));
  assert.equal(move(b, '1300', { reason: 'Neuer Kontenplan' }).error, 'stock_account_in_use');
});

// Critic of 23.12.2026, K2: a filed VAT return keeps a voucher that touches VAT for good, like a closed year.
test('K2: freight that touches VAT in a filed month cannot be taken back, so a reason moves the setting', () => {
  const book = (clearing) => {
    const b = company();
    b.manual('1020', '2800', 500000, '2026-01-01', 'Einlage');
    must(move(b, '1020'));
    const v = must(create(b, b.receive(10, 1000, '2026-10-05'), { clearingAccountId: b.acc(clearing) })).voucher.id;
    must(procurement.landedCostAllocateConfirm(b.ctx, { voucherId: v, idempotencyKey: b.key() }));
    must(lockPeriodSealed(b.ctx, { period: '2026-11', reason: 'vat_filed', idempotencyKey: b.key() }));
    return { b, v };
  };
  const { b, v } = book('1170');
  assert.throws(() => b.unfreight(v), /period_locked/);
  assert.equal(move(b, '1200').error, 'reason_required');
  must(move(b, '1200', { reason: 'Vertippt' }));

  const free = book('2300');
  assert.equal(move(free.b, '1200', { reason: 'Vertippt' }).error, 'stock_account_in_use', 'this one can be taken back');
  free.b.unfreight(free.v);
  must(move(free.b, '1200', { reason: 'Vertippt' }));
});

test('a configuration package and a revert meet the same rule', () => {
  const b = started();
  assert.equal(settingRuleProblem(b.ctx, KEY, '1300').error, 'stock_account_person_only');
  assert.equal(settingRuleProblem(b.ctx, KEY, '1200'), null);
});

test('§H-IDEMPOTENT and §H-TENANT: a replay answers as the first time, another company moves its own setting', () => {
  const b = company();
  const first = move(b, '1300', { idempotencyKey: 'same' });
  must(first);
  b.receive(10, 1000, '2026-10-05');
  b.run('2026-10-31');
  assert.deepEqual(move(b, '1300', { idempotencyKey: 'same' }), first);
  const other = company({ shared: b.shared });
  must(move(other, '1300'));
  assert.equal(move(b, '1200').error, 'stock_account_in_use');
});

test('G1 in a book of an older version: freight stands on the account the setting named before', () => {
  const b = company();
  const [one, two] = [b.receive(10, 1000, '2026-10-05'), b.receive(10, 1000, '2026-10-06')];
  bookFreight(b, one);
  oldStockAccount(b, '1300');
  const before = rows(b);
  const r = create(b, two);
  assert.equal(r.error, 'setting_names_other_account');
  assert.equal(r.settingShouldName.accountNumber, '1200');
  assert.equal(rows(b), before);
  must(move(b, '1200'));
  bookFreight(b, two);
  assert.equal(b.run(END).deltaRappen, 20000);
});

// The promise in one sentence, over random books: while something of TILL stands on an account that can be valued, no
// voucher and no change of the setting takes that away.
test('90 random books: no freight and no move of the setting takes the valuation from an account TILL stands on', () => {
  const accounts = ['1200', '1300', '1020'];
  let [moved, refused, booked] = [0, 0, 0];
  for (let seed = 1; seed <= 90; seed += 1) {
    const pick = generator(seed);
    const b = company();
    const open = Array.from({ length: 6 }, (_, i) => b.receive(10, 1000, `2026-01-0${i + 1}`));
    const vouchers = [];
    const runs = [];
    const stands = (n) => b.db.prepare(`SELECT (SELECT COUNT(*) FROM landed_cost_voucher WHERE workspace_id = :ws AND inventory_account_id = :a AND status = 'allocated')
      + (SELECT COUNT(*) FROM inventory_valuation_run WHERE workspace_id = :ws AND control_account_id = :a AND status = 'posted') AS n`).get({ ws: b.ws, a: b.acc(n) }).n > 0;
    for (let step = 1; step <= 12; step += 1) {
      const kept = accounts.filter((n) => valuable(b, n) && stands(n));
      const act = pick(0, 7);
      let may = false;
      if (act <= 1) {
        may = true;
        const r = move(b, accounts[pick(0, 2)], pick(0, 1) === 1 ? { reason: 'Probe' } : {});
        r.ok ? (moved += 1) : (refused += 1);
      } else if (act <= 3 && open.length > 0) {
        may = true;
        const r = create(b, open[0]);
        if (r.ok) { must(procurement.landedCostAllocateConfirm(b.ctx, { voucherId: r.voucher.id, idempotencyKey: b.key() })); vouchers.push(r.voucher.id); open.shift(); booked += 1; }
      } else if (act === 4) {
        const d = b.tryDraft(`2026-02-${String(step).padStart(2, '0')}`, pick(0, 1) === 1 ? { inventoryAccountId: b.acc(accounts[pick(0, 2)]) } : {});
        if (d.ok) runs.push(b.post(d.run.id));
      } else if (act === 5 && vouchers.length > 0) b.unfreight(vouchers.pop());
      else if (act === 6 && runs.length > 0) b.unrun(runs.pop());
      else if (act === 7) b.manual(accounts[pick(0, 2)], '2800', pick(1, 500) * 100, '2026-01-15');
      if (may) for (const n of kept) assert.ok(valuable(b, n), `seed ${seed} step ${step}: ${n} can no longer be valued`);
    }
  }
  assert.ok(moved > 20 && refused > 20 && booked > 20, `${moved} moved, ${refused} refused, ${booked} booked`);
});
