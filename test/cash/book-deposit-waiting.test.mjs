// @ts-nocheck
// R01 kasse-4: a cash deposit the bank has not shown becomes a Pendenz, as a sum of the transit account. SYNTHETIC DATA ONLY. The test clock stands at 2026-07-16.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { cashDepositWaitingProvider } from '../../dist/core/cash/book/attention.js';
import { saveDraft } from '../../dist/core/ledger/draft.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(deps = { ...freshDeps(), actor: 'studio' }, key = 'w') {
  const { workspaceId, accId } = mintWorkspace(deps, `Beispiel Hofladen ${key}`, key);
  const call = (verb, input = {}) => {
    const r = getAction(verb).run(deps, { workspaceId, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  let k = 0;
  const key2 = () => `k${(k += 1)}`;
  const set = (name, value) => call('settings_set', { key: name, value, idempotencyKey: key2() });
  set('cash.deposit_via_transit', true);
  const reason = call('list_cash_reasons').reasons.find((r) => r.kind === 'transit').code;
  call('book_cash_entry', { direction: 'in', amountMinor: 900000, date: '2026-06-01', reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: key2() });
  const deposit = (amountMinor, date) => call('book_cash_entry', { direction: 'out', amountMinor, date, reasonId: reason, party: 'Beispielbank AG', idempotencyKey: key2() }).entryId;
  const account = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const arrives = (amountMinor, date) => call('post_entry', { date, source: 'manual', description: 'Einzahlung', idempotencyKey: key2(), lines: [{ account: accId('1020'), debit: amountMinor }, { account: account('1090'), credit: amountMinor }] });
  const open = () => cashDepositWaitingProvider.list(ctx, { limit: 50 }).map((i) => i.amountMinor);
  const items = () => cashDepositWaitingProvider.list(ctx, { limit: 50 });
  return { deps, call, set, deposit, arrives, open, items, key2, ctx, accId, account };
}

/** What is named, `overdue` and `standing`, after these movements: a deposit is a plus, a bank line a minus, the day in July. */
const said = (...moves) => {
  const t = world();
  t.deposit(100, '2026-06-01');
  t.arrives(100, '2026-06-01');
  for (const [amount, day] of moves) {
    const date = `2026-07-${String(day).padStart(2, '0')}`;
    if (amount > 0) t.deposit(amount, date);
    else t.arrives(-amount, date);
  }
  const both = ['overdue', 'standing'].map((check) => { t.set('cash.deposit_check', check); return t.open()[0] ?? 0; });
  t.deps.store.close();
  return both;
};

test('cash that has not come off the transit account in five days is a Pendenz with its amount', () => {
  const t = world();
  t.deposit(200000, '2026-07-12');
  assert.deepEqual(t.open(), [], 'four days are normal');
  t.deposit(300000, '2026-07-11');
  assert.deepEqual(t.open(), [300000]);
  const [item] = t.items();
  assert.deepEqual([item.titleParams, item.titleKey, item.currency, item.entityKind], [{ date: '2026-07-11' }, 'attention.item.cashDepositWaiting.title', 'CHF', 'account']);
  assert.equal(cashDepositWaitingProvider.count(t.ctx), 1);
  t.arrives(299000, '2026-07-14');
  assert.deepEqual(t.open(), [1000], 'short by ten francs');
  t.set('cash.deposit_wait_days', 4);
  assert.deepEqual(t.open(), [201000]);
  t.set('cash.deposit_wait_days', 0);
  assert.deepEqual([t.open(), cashDepositWaitingProvider.count(t.ctx)], [[], 0]);
  t.deps.store.close();
});

test('two sums: what is overdue even if every bank line paid the oldest, and what stood there all the time', () => {
  assert.deepEqual(said([50000, 1], [-50000, 2], [60000, 15]), [0, 0], 'in order');
  assert.deepEqual(said([50000, 6], [50000, 7], [-50000, 8], [50000, 8], [-50000, 9], [50000, 9], [-50000, 10], [50000, 14], [-50000, 15]), [0, 50000], 'a lost bag among equal daily ones');
  assert.deepEqual(said([50000, 6], [50000, 7], [-50000, 8]), [50000, 50000], 'once the deposits pause both name it');
  assert.deepEqual(said([10000, 9], [20000, 10], [-10000, 11], [30000, 13], [-20000, 14], [40000, 14], [-30000, 15], [50000, 15]), [0, 20000], 'bags that overlap: standing names cash under way');
  assert.deepEqual(said([300000, 1], [200000, 2], [-490000, 3]), [10000, 10000], 'two deposits in one bank line, a hundred francs short');
  assert.deepEqual(said([50000, 6], [-49950, 7], [60000, 14], [-60000, 15]), [0, 50], 'a counting difference stays its own size, and overdue waits until the bank lines pause');
  assert.deepEqual(said([-40000, 9], [40000, 10]), [0, 0], 'the bank line is dated first');
  assert.deepEqual(said([50000, 11], [-50000, 12], [50000, 12]), [0, 0], 'the bank line of a day counts before its deposit');
  assert.deepEqual(said([-30000, 1], [40000, 6]), [10000, 10000], 'never more than the account holds');
});

test('a reversed deposit does not wait, and hides no other; another company is never read', () => {
  const t = world();
  const wrong = t.deposit(70000, '2026-07-02');
  t.deposit(50000, '2026-07-01');
  t.call('reverse_entry', { entryId: wrong, date: '2026-07-02', idempotencyKey: t.key2() });
  assert.deepEqual(t.open(), [50000]);
  const other = world(t.deps, 'o');
  other.deposit(11100, '2026-07-01');
  assert.deepEqual(t.open(), [50000]);
  t.deps.store.close();
});

test('whose money it was is not guessed: a transfer over the account is in the sum, and hides nothing', () => {
  const t = world();
  const over = (amount, date) => t.call('post_entry', { date, source: 'manual', description: 'Übertrag', idempotencyKey: t.key2(), lines: [{ account: t.account('1090'), debit: amount }, { account: t.accId('1020'), credit: amount }] });
  t.deposit(50000, '2026-07-02');
  over(50000, '2026-07-03');
  t.arrives(50000, '2026-07-03');
  assert.deepEqual(t.open(), [50000], 'one of the two has not arrived');
  over(100000, '2026-07-04');
  t.arrives(99500, '2026-07-05');
  assert.deepEqual(t.open(), [50500], 'a fee left on the account');
  t.arrives(50500, '2026-07-06');
  assert.deepEqual(t.open(), []);
  over(30000, '2026-07-14');
  assert.deepEqual(t.open(), [], 'under way');
  t.deposit(20000, '2026-07-10');
  t.arrives(20000, '2026-07-20');
  assert.deepEqual(t.open(), [20000], 'a bank line dated ahead has not come yet');
  t.set('cash.deposit_via_transit', false);
  assert.deepEqual(t.open(), [], 'deposits do not go through the account');
  t.deps.store.close();
});

test('a draft is no money, a reversed reversal is, and the title names the sum', () => {
  const t = world();
  t.deposit(100, '2026-06-01');
  const line = t.arrives(100, '2026-06-01').entryId;
  assert.equal(saveDraft(t.ctx, { date: '2026-07-01', description: 'Entwurf', idempotencyKey: t.key2(), lines: [{ account: t.account('1090'), debit: 900 }, { account: t.accId('1020'), credit: 900 }] }).ok, true);
  assert.deepEqual(t.open(), []);
  t.call('reverse_entry', { entryId: line, date: '2026-07-01', idempotencyKey: t.key2() });
  assert.deepEqual(t.open(), [100]);
  const back = t.deps.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(line).id;
  t.set('cash.deposit_check', 'standing');
  assert.equal(t.items()[0].titleKey, 'attention.item.cashDepositStanding.title');
  t.call('reverse_entry', { entryId: back, date: '2026-07-01', idempotencyKey: t.key2() });
  assert.deepEqual(t.open(), []);
  t.deps.store.close();
});

test('a reversal counts from its own day', () => {
  const t = world();
  const bag = t.deposit(50000, '2026-07-02');
  const line = t.arrives(50000, '2026-07-03').entryId;
  const both = () => ['overdue', 'standing'].map((check) => { t.set('cash.deposit_check', check); return t.open(); });
  t.call('reverse_entry', { entryId: line, date: '2026-07-25', idempotencyKey: t.key2() });
  assert.deepEqual(both(), [[], []], 'the line stands until its reversal comes');
  t.call('reverse_entry', { entryId: bag, date: '2026-07-25', idempotencyKey: t.key2() });
  t.deposit(20000, '2026-07-04');
  assert.deepEqual(both(), [[20000], [20000]]);
  const back = t.deposit(10000, '2026-07-05');
  t.call('reverse_entry', { entryId: back, date: '2026-07-14', idempotencyKey: t.key2() });
  assert.deepEqual(both(), [[20000], [20000]], 'reversed inside the days');
  const other = t.deposit(30000, '2026-07-05');
  t.call('reverse_entry', { entryId: other, date: '2026-07-25', idempotencyKey: t.key2() });
  assert.deepEqual(both(), [[50000], [50000]], 'the deposit waits until its reversal comes');
  t.deps.store.close();
});

test('the account and the currency are those of the book', () => {
  const t = world();
  t.call('create_account', { number: '1091', name: 'Unterwegs', type: 'asset', idempotencyKey: t.key2() });
  t.deposit(100, '2026-07-01');
  t.set('cash.transit_account', '1091');
  assert.deepEqual(t.open(), []);
  t.deposit(70000, '2026-07-01');
  assert.deepEqual(t.items().map((i) => [i.amountMinor, i.entityId]), [[70000, t.account('1091')]]);
  t.deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(t.ctx.workspaceId);
  assert.equal(t.items()[0].currency, 'EUR');
  t.deps.store.close();
});

test('the figure is one of the books: a role with the cash book alone does not see it', () => {
  assert.equal(cashDepositWaitingProvider.readCapability, 'read_books');
});

test('foreign money counts at its francs, and an account squared to nothing names nothing, however it was squared', () => {
  const euro = () => {
    const t = world();
    t.deposit(100, '2026-06-01');
    t.arrives(100, '2026-06-01');
    const post = (lines, date, extra = {}) => t.call('post_entry', { date, source: 'manual', description: 'Erfunden', idempotencyKey: t.key2(), lines, ...extra });
    const move = (from, to, amount, date, fxRate) => post([{ account: to, debit: amount }, { account: from, credit: amount }], date, fxRate ? { currency: 'EUR', fxRate } : {});
    const transit = t.account('1090');
    move(t.accId('3200'), transit, 100000, '2026-07-01', '0.95');
    assert.deepEqual(t.items().map((i) => [i.amountMinor, i.currency]), [[95000, 'CHF']]);
    return { ...t, move, transit, bank: t.accId('1020'), difference: t.accId('6949') };
  };
  const loss = euro();
  loss.move(loss.transit, loss.bank, 100000, '2026-07-03', '0.94');
  assert.deepEqual(loss.open(), [1000], 'the rate left ten francs open');
  loss.move(loss.transit, loss.difference, 1000, '2026-07-04');
  assert.deepEqual(loss.open(), []);
  loss.deposit(1000, '2026-07-05');
  assert.deepEqual(loss.open(), [1000], 'a lost bag of the same amount');
  loss.deps.store.close();

  const gain = euro();
  gain.move(gain.transit, gain.bank, 100000, '2026-07-03', '0.96');
  assert.deepEqual(gain.open(), []);
  gain.move(gain.difference, gain.transit, 1000, '2026-07-04');
  gain.deposit(1000, '2026-07-05');
  assert.deepEqual(gain.open(), [1000]);
  gain.deps.store.close();

  const byHand = euro();
  byHand.move(byHand.transit, byHand.bank, 96000, '2026-07-03');
  byHand.move(byHand.transit, byHand.difference, 100000, '2026-07-04', '0.95');
  byHand.move(byHand.difference, byHand.transit, 96000, '2026-07-04');
  assert.deepEqual(byHand.open(), [], 'euros paid into a franc account, cleared over 6949');
  byHand.deposit(50000, '2026-07-05');
  assert.deepEqual(byHand.open(), [50000]);
  byHand.deps.store.close();
});

test('a revaluation run that empties several accounts in one entry leaves nothing to name', () => {
  for (const [first, then] of [['0.94', '0.95'], ['0.95', '0.94']]) {
    const t = world();
    t.set('cash.registers', 'several');
    t.set('cash.foreign_currency', 'on');
    const kasse = t.call('create_cash_register', { name: 'Euro', currency: 'EUR', idempotencyKey: t.key2() }).register.ledgerAccountId;
    t.call('create_account', { number: '1090', name: 'Geldtransfer', type: 'asset', idempotencyKey: t.key2() });
    const move = (from, to, date, fxRate) => t.call('post_entry', { date, source: 'manual', description: 'Erfunden', currency: 'EUR', fxRate, idempotencyKey: t.key2(), lines: [{ account: to, debit: 100000 }, { account: from, credit: 100000 }] });
    move(t.accId('3200'), kasse, '2026-06-01', '0.93');
    move(kasse, t.account('1090'), '2026-06-10', first);
    move(t.account('1090'), t.accId('1020'), '2026-06-12', then);
    t.call('update_account', { accountId: t.account('1090'), fxRevaluation: 'always', idempotencyKey: t.key2() });
    t.call('record_exchange_rate', { baseCurrency: 'EUR', rate: then, asOf: '2026-06-30', source: 'manual', method: 'daily', idempotencyKey: t.key2() });
    t.call('post_fx_revaluation', { periodEnd: '2026-06-30', idempotencyKey: t.key2() });
    assert.deepEqual(t.open(), [], `${first} then ${then}`);
    t.deposit(1000, '2026-07-02');
    assert.deepEqual(t.open(), [1000], 'a lost bag afterwards');
    t.deps.store.close();
  }
});

test('a deposit of an archived Kasse still waits', () => {
  const t = world();
  t.deposit(100, '2026-06-01');
  t.arrives(100, '2026-06-01');
  t.set('cash.registers', 'several');
  const kasse = t.call('create_cash_register', { name: 'Markt', idempotencyKey: t.key2() }).register;
  const post = (date, debit, credit) => assert.equal(t.call('post_entry', { date, source: 'manual', description: 'Erfunden', idempotencyKey: t.key2(), lines: [{ account: debit, debit: 30000 }, { account: credit, credit: 30000 }] }).ok, true);
  post('2026-06-30', kasse.ledgerAccountId, t.accId('3200'));
  post('2026-07-01', t.account('1090'), kasse.ledgerAccountId);
  const gone = t.call('archive_cash_register', { registerId: kasse.id, idempotencyKey: t.key2() });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.deepEqual(t.open(), [30000]);
  t.deps.store.close();
});
