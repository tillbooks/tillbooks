// A22 US-A22.10 and US-A22.11: the accounts of exchange differences, and a valuation that books losses only. Invented figures.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { readDifferenceAccounts, DIFFERENCE_ACCOUNT_SETTINGS } from '../../dist/core/settings/differenceAccountSettings.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { c, eurBook } from '../support/fx-year-end.mjs';

const ok = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
let n = 0;
const key = () => `da-${(n += 1)}`;

function world() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  const id = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  const account = (number, type, name) => ok(run('create_account', { number, type, name, idempotencyKey: key() }));
  const set = (k, value) => run('settings_set', { key: k, value, idempotencyKey: key() });
  const rate = (currency, asOf, value) => ok(run('record_exchange_rate', { baseCurrency: currency, asOf, rate: value, method: 'daily', idempotencyKey: key() }));
  const post = (currency, fxRate, minor, debit, credit, date = '2026-03-10') => ok(run('post_entry', { date, source: 'manual', currency, fxRate, idempotencyKey: key(), lines: [{ account: id(debit), debit: minor }, { account: id(credit), credit: minor }] }));
  /** Francs per account in one entry: positive is a debit. */
  const entry = (entryId) =>
    Object.fromEntries(deps.store.db.prepare('SELECT a.number, SUM(l.base_debit_minor - l.base_credit_minor) AS net FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? GROUP BY a.number ORDER BY a.number').all(entryId).map((r) => [r.number, r.net]));
  const settle = (date = '2026-06-30') => run('post_fx_revaluation', { periodEnd: date, idempotencyKey: key() });
  return { deps, workspaceId, run, id, account, set, rate, post, entry, settle };
}

/** A euro account that lost 100 francs and a dollar one that gained 60, as of 30 June. */
function twoPositions() {
  const w = world();
  w.account('1021', 'asset', 'Bank Euro');
  w.account('1022', 'asset', 'Bank Dollar');
  w.post('EUR', '0.9500', 1_000_000, '1021', '3200');
  w.post('USD', '0.8000', 600_000, '1022', '3200');
  w.rate('EUR', '2026-06-30', '0.9400');
  w.rate('USD', '2026-06-30', '0.8100');
  return w;
}

test('how a value reads', () => {
  const read = (raw) => {
    const r = readDifferenceAccounts(raw);
    return 'unreadable' in r ? r : [r.other, Object.fromEntries(r.byCurrency)];
  };
  assert.deepEqual(read(''), [null, {}]);
  assert.deepEqual(read(' 6950 '), ['6950', {}]);
  assert.deepEqual(read('6950, eur 6951; USD: 6952'), ['6950', { EUR: '6951', USD: '6952' }]);
  assert.deepEqual(read('EUR=6951'), [null, { EUR: '6951' }]);
  for (const bad of ['6950, 6951', 'EUR 6951, EUR 6952', 'EURO 6951', 'EUR', 'konto']) assert.ok('unreadable' in readDifferenceAccounts(bad), bad);
});

test('by default everything is booked as before, on one account for both sides', () => {
  for (const k of DIFFERENCE_ACCOUNT_SETTINGS) assert.equal(settingDef(k).default, '', k);
  assert.equal(settingDef('closing.fx_unrealised_gains').default, 'book');
  const w = twoPositions();
  const done = ok(w.settle());
  assert.equal(done.totalUnrealisedMinor, -4_000);
  assert.deepEqual(w.entry(done.entryId), { 1021: -10_000, 1022: 6_000, 6949: 4_000 });
});

test('own accounts for the valuation: gains and losses apart, one per currency, and the way back mirrors them', () => {
  const w = twoPositions();
  for (const [no, type] of [['6950', 'expense'], ['6951', 'expense'], ['6995', 'income']]) w.account(no, type, `Kurs ${no}`);
  ok(w.set('fx.valuation_loss_account', '6950, EUR 6951'));
  ok(w.set('fx.valuation_gain_account', '6995'));
  const done = ok(w.settle());
  assert.deepEqual(w.entry(done.entryId), { 1021: -10_000, 1022: 6_000, 6951: 10_000, 6995: -6_000 });
  assert.deepEqual(w.entry(done.reversalId), { 1021: 10_000, 1022: -6_000, 6951: -10_000, 6995: 6_000 });
  // The setting moves on; the reversal of the run still takes back what stands.
  ok(w.run('settings_reset', { key: 'fx.valuation_loss_account', idempotencyKey: key() }));
  const back = ok(w.run('fx_revaluation_reverse', { runId: done.runId, idempotencyKey: key() }));
  assert.deepEqual(w.entry(back.stornoEntryId), { 1021: 10_000, 1022: -6_000, 6951: -10_000, 6995: 6_000 });
  assert.deepEqual(w.entry(ok(w.settle()).entryId), { 1021: -10_000, 1022: 6_000, 6949: 10_000, 6995: -6_000 });
});

test('a number nobody can book on is refused when it is saved, and by the booking if it is archived later', () => {
  const w = twoPositions();
  w.account('6950', 'expense', 'Kursverluste');
  w.account('6951', 'expense', 'Weg');
  ok(w.run('archive_account', { accountId: w.id('6951') }));
  const cases = [['6999', 'missing'], ['6951', 'archived'], ['1021', 'not_a_result_account'], ['EUR 6999', 'missing']];
  for (const [value, reason] of cases) {
    const res = w.set('fx.valuation_loss_account', value);
    assert.deepEqual([res.error, res.reason], ['invalid_setting_value', reason], value);
  }
  assert.equal(w.set('fx.valuation_loss_account', '6950, 6949').unreadable, '6949');
  ok(w.set('fx.valuation_loss_account', '6950'));
  assert.equal(w.run('delete_account', { accountId: w.id('6950'), idempotencyKey: key() }).error, 'account_in_use');
  ok(w.run('archive_account', { accountId: w.id('6950') }));
  const entries = () => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  const refused = w.settle();
  assert.deepEqual([refused.error, refused.number, refused.reason, refused.setting], ['needs_account', '6950', 'archived', 'fx.valuation_loss_account']);
  assert.equal(entries(), before);
});

test('losses only: a gain is named, in no total and not booked, position by position', () => {
  const w = twoPositions();
  const all = ok(w.run('fx_revaluation', { periodEnd: '2026-06-30' }));
  assert.equal('gainsLeftOutMinor' in all, false);
  ok(w.set('closing.fx_unrealised_gains', 'leave_out'));
  const seen = ok(w.run('fx_revaluation', { periodEnd: '2026-06-30' }));
  assert.deepEqual([seen.totalUnrealisedMinor, seen.gainsLeftOutMinor], [-10_000, 6_000]);
  assert.deepEqual(seen.positions.map((p) => [p.accountNumber, p.diffChfMinor, p.gainLeftOut ?? false]), [['1021', -10_000, false], ['1022', 6_000, true]]);
  // The figures a person saw under the other setting are other figures.
  assert.equal(w.run('post_fx_revaluation', { periodEnd: '2026-06-30', seen: all.fingerprint, idempotencyKey: key() }).error, 'figures_changed');
  const done = ok(w.settle());
  assert.equal(done.totalUnrealisedMinor, -10_000);
  assert.deepEqual(w.entry(done.entryId), { 1021: -10_000, 6949: 10_000 });
});

test('losses only: a debt that shrinks is a gain too, and only gains book nothing and close the month-end line', () => {
  const w = world();
  w.account('2451', 'liability', 'Darlehen Euro');
  w.account('1021', 'asset', 'Bank Euro');
  w.post('EUR', '0.9500', 1_000_000, '6500', '2451');
  w.rate('EUR', '2026-06-30', '0.9400');
  ok(w.run('update_account', { accountId: w.id('2451'), fxRevaluation: 'always' }));
  const item = () => ok(w.run('month_end_checklist', { period: '2026-06' })).items.find((i) => i.kind === 'fx_revaluation');
  assert.equal(item().status, 'attention');
  ok(w.set('closing.fx_unrealised_gains', 'leave_out'));
  assert.deepEqual([item().status, item().count], ['ok', 0]);
  const step = ok(w.run('closing_get', { period: '2026-06' })).steps.find((s) => /fx/.test(s.stepId));
  assert.deepEqual([step.state, step.code], ['not_needed', 'no_difference']);
  const done = ok(w.settle());
  assert.deepEqual([done.posted, done.entryId, done.totalUnrealisedMinor], [false, null, 0]);
  // The debt grows instead: a loss, and it is booked.
  w.rate('EUR', '2026-09-30', '0.9700');
  assert.equal(ok(w.settle('2026-09-30')).totalUnrealisedMinor, -20_000);
});

test('losses only: only gains leave the guided month and year close nothing to post', () => {
  const b = eurBook();
  b.rate('0.9700', '2026-12-31');
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9500' });
  const rows = (templateId, period) => {
    const { runId } = b.must('checklist_start', { templateId, period });
    return () => b.must('checklist_get', { runId }).items.filter((i) => /^fx_/.test(i.itemId)).map((i) => i.status);
  };
  const both = [rows('month_close', '2026-12'), rows('year_close', '2026')];
  for (const read of both) assert.deepEqual(read(), ['open', 'open']);
  b.must('settings_set', { key: 'closing.fx_unrealised_gains', value: 'leave_out', reason: 'Test' });
  for (const read of both) assert.deepEqual(read(), ['excluded', 'excluded']);
});

test('§H-TENANT: the accounts and the choice of one company are not those of another', () => {
  const a = twoPositions();
  const other = mintWorkspace(a.deps, 'Beispiel Zwei GmbH', key()).workspaceId;
  a.account('6950', 'expense', 'Kursverluste');
  assert.equal(getAction('settings_set').run(a.deps, { workspaceId: other, key: 'fx.valuation_loss_account', value: '6950', idempotencyKey: key() }).reason, 'missing');
  ok(getAction('settings_set').run(a.deps, { workspaceId: other, key: 'closing.fx_unrealised_gains', value: 'leave_out', idempotencyKey: key() }));
  assert.equal(ok(a.settle()).totalUnrealisedMinor, -4_000);
});

/** A book with own accounts on every side: customers 3807 and 3808, suppliers 4907 and 4908 (losses). */
function ownAccountsBook() {
  const b = eurBook();
  for (const [number, type] of [['3807', 'income'], ['3808', 'income'], ['4907', 'expense'], ['4908', 'expense']]) b.must('create_account', { number, type, name: `Kursdifferenz ${number}` });
  for (const [k, value] of [['sales_gain', '3807'], ['sales_loss', 'EUR 3808'], ['purchase_gain', '4907'], ['purchase_loss', '4908']]) b.must('settings_set', { key: `fx.${k}_account`, value, reason: 'Test' });
  return b;
}
const nets = (b) => ['3806', '3807', '3808', '4906', '4907', '4908'].map((no) => b.net(no));

test('what customers and suppliers paid at another rate goes to the named account of its side, whichever way the money ran', () => {
  const b = ownAccountsBook();
  b.rate('0.9500', '2026-03-01');
  // EUR 1'081 at 0.95, paid at 0.97 (gain 21.62) and at 0.94 (loss 10.81).
  b.payIn('2026-04-01', 1081, [{ documentId: b.invoice('2026-03-01', 1000), amountMinor: c(1081) }], { fxRate: '0.9700' });
  assert.deepEqual(nets(b), [0, c(-21.62), 0, 0, 0, 0]);
  b.payIn('2026-04-01', 1081, [{ documentId: b.invoice('2026-03-01', 1000), amountMinor: c(1081) }], { fxRate: '0.9400' });
  assert.deepEqual(nets(b), [0, c(-21.62), c(10.81), 0, 0, 0]);
  // A bill of EUR 1'000 at 0.95: cheaper at 0.93 is a gain of 20, dearer at 0.96 a loss of 10.
  b.payOut('2026-04-01', 1000, [{ vendorBillId: b.bill('2026-03-01', 1000, '0.9500'), amountMinor: c(1000) }], { fxRate: '0.9300' });
  b.payOut('2026-04-01', 1000, [{ vendorBillId: b.bill('2026-03-01', 1000, '0.9500'), amountMinor: c(1000) }], { fxRate: '0.9600' });
  assert.deepEqual(nets(b), [0, c(-21.62), c(10.81), 0, c(-20), c(10)]);
});

test('a supplier credit set off and one paid back use the supplier accounts', () => {
  const b = ownAccountsBook();
  const credit = (fxRate) => {
    const id = b.must('create_vendor_credit', { vendorId: b.vend, creditDate: '2026-04-01', amountMinor: c(500), taxCode: 'none', expenseAccountId: b.acc('6500'), currency: 'EUR', fxRate }).vendorCreditId;
    b.must('post_vendor_credit', { vendorCreditId: id });
    return id;
  };
  // The debt of 465 falls away for a credit of 480: a loss of 15. Then 450 for 465: a gain of 15.
  const apply = (id, bill) => b.must('apply_vendor_credit', { vendorCreditId: id, applications: [{ vendorBillId: bill, amountMinor: c(500) }], date: '2026-05-01' });
  apply(credit('0.9600'), b.bill('2026-04-01', 500, '0.9300'));
  assert.deepEqual(nets(b).slice(3), [0, 0, c(15)]);
  apply(credit('0.9000'), b.bill('2026-04-01', 500, '0.9300'));
  assert.deepEqual(nets(b).slice(3), [0, c(-15), c(15)]);
});

test('a hand entry against a named account is an exchange difference, also after the setting moved on; against another it is not', () => {
  const b = eurBook();
  b.must('create_account', { number: '6950', type: 'expense', name: 'Kursverluste' });
  b.rate('0.9000', '2026-12-31');
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-04-01', '6950', '1025', 10);
  const unvalued = () => b.reval().unvaluedPositions.map((p) => p.reason);
  assert.deepEqual(unvalued(), ['foreign_balance_unknown']);
  b.must('settings_set', { key: 'fx.valuation_loss_account', value: '6950', reason: 'Test' });
  assert.deepEqual(unvalued(), []);
  b.must('settings_reset', { key: 'fx.valuation_loss_account' });
  assert.deepEqual(unvalued(), []);
});

test('losses only: francs left on an emptied account are booked either way', () => {
  const b = eurBook();
  b.rate('0.9000', '2026-12-31');
  b.must('settings_set', { key: 'closing.fx_unrealised_gains', value: 'leave_out', reason: 'Test' });
  // EUR 1'000 in at 0.95, out at 0.97: the account is short of CHF 20 it never lost.
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9500' });
  b.post('2026-04-01', '2800', '1025', 1000, { currency: 'EUR', fxRate: '0.9700' });
  const view = b.reval();
  assert.deepEqual([view.positions, view.totalResidualMinor, view.gainsLeftOutMinor], [[], c(20), 0]);
  const done = b.book();
  assert.deepEqual([done.posted, done.entryId, b.net('6949')], [true, null, c(-20)]);
});
