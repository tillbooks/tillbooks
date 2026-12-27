// @ts-nocheck
/**
 * A47: an Anzahlung in another currency, one nobody delivers against (US-A47.6), and every use taken back (US-A47.7).
 * After each step 1190 equals the open Anzahlungen and 2000 the open bills, for now and for every past day.
 * Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, eurBook, lines, named } from '../support/fx-year-end.mjs';
import { releaseAny } from '../support/prepayment-world.mjs';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { createMigratedVendorBill } from '../../dist/core/purchase/vendorBill.js';
import { prepaymentUsedMinor } from '../../dist/core/purchase/prepaymentFacts.js';
import { supplierPrepaymentsOpenProvider } from '../../dist/core/purchase/prepaymentAttention.js';

function world({ at = '2026-12-01', beside } = {}) {
  const b = eurBook({ at, ...(beside === undefined ? {} : { beside }) });
  b.must('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset' });
  b.prepay = (date, euro, fxRate, more = {}) =>
    b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: c(euro), date, bankAccountId: b.acc(fxRate === undefined ? '1020' : '1025'), ...(fxRate === undefined ? {} : { currency: 'EUR', fxRate }), ...more }).supplierPrepaymentId;
  b.setOff = (id, billId, euro, date) => b.call('apply_supplier_prepayment', { supplierPrepaymentId: id, vendorBillId: billId, amountMinor: c(euro), ...(date === undefined ? {} : { date }) });
  b.refund = (id, euro, date, bank = '1025') => b.call('refund_supplier_prepayment', { supplierPrepaymentId: id, amountMinor: c(euro), date, bankAccountId: b.acc(bank) });
  b.lose = (id, euro, date, more = {}) => b.call('write_off_supplier_prepayment', { supplierPrepaymentId: id, amountMinor: c(euro), ...(date === undefined ? {} : { date }), ...more });
  b.release = (useId, date, more = {}) => releaseAny(b, useId, { ...(date === undefined ? {} : { date }), ...more });
  b.of = (id) => b.must('list_supplier_prepayments').prepayments.find((p) => p.id === id);
  b.chf = (date, francs) => b.bill(date, francs, undefined, '6500', 'CHF');
  return b;
}

/** 1190 against the Anzahlungen and 2000 against the open list, on one day. */
function tiesOn(b, day) {
  const rows = b.db.prepare('SELECT id, prepayment_date AS date, amount_minor AS amount, base_amount_minor AS base, void_date FROM supplier_prepayment WHERE workspace_id = ?').all(b.workspaceId);
  let open = 0;
  for (const r of rows) {
    if (r.date > day || (r.void_date !== null && r.void_date <= day)) continue;
    const face = r.amount - prepaymentUsedMinor(b.context(), r.id, day);
    assert.ok(face >= 0, `${r.id} is used past its amount on ${day}: ${face}`);
    open += (r.base ?? r.amount) - prepaymentUsedMinor(b.context(), r.id, day, 'base');
  }
  assert.equal(b.net('1190', day), open, `1190 on ${day}`);
  const bills = b.must('list_vendor_bills', { openAsOf: day });
  assert.deepEqual([bills.reconciled, bills.reconciliationDifferenceMinor], [true, 0], `2000 on ${day}`);
}

function ties(b, ...days) {
  assert.equal(b.net('1190'), b.must('list_supplier_prepayments').openMinor, '1190 now');
  for (const day of days) tiesOn(b, day);
}

const entryIds = (b) => b.db.prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY rowid").all(b.workspaceId).map((r) => r.id);
const legs = (b, entryId) =>
  b.db
    .prepare('SELECT a.number, l.currency, l.debit_minor - l.credit_minor AS face, l.base_debit_minor - l.base_credit_minor AS base FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(entryId)
    .map((l) => `${l.number} ${l.currency} ${l.face} ${l.base}`);
const DAYS = ['2026-03-15', '2026-05-20', '2026-06-01', '2026-12-31'];

test('EUR 324.30 at 0.95 set off against a bill at 0.93: 2000 at the rate of the bill, the difference on 4906, and the payment of the rest leaves 2000 at 0', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  assert.deepEqual([b.of(pre).fxRate, b.of(pre).baseAmountMinor, b.net('1190')], ['0.95', 30809, 30809]);
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  const done = b.setOff(pre, bill, 324.3, '2026-05-20');
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(legs(b, done.entryId), ['2000 EUR 32430 30160', '1190 EUR -32430 -30160']);
  const use = b.of(pre).applications[0];
  assert.deepEqual(use.differenceEntryIds.map((id) => legs(b, id)), [['1190 CHF -649 -649', '4906 CHF 649 649']]);
  assert.equal(b.net('1190'), 0);
  ties(b, ...DAYS);
  b.payOut('2026-06-01', 756.7, [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: c(756.7) }], { fxRate: '0.9100' });
  assert.equal(b.net('2000'), 0, 'the payment knows the francs the set-off took');
  assert.equal(b.must('get_vendor_bill', { vendorBillId: bill }).vendorBill.openMinor, 0);
  ties(b, ...DAYS);
});

test('the set-off taken back first, the payment of all of it leaves 2000 at 0 as well', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  b.setOff(pre, bill, 324.3, '2026-05-20');
  assert.equal(b.release(b.of(pre).applications[0].id, '2026-05-25', { reason: 'Falsche Rechnung' }).ok, true);
  b.payOut('2026-06-01', 1081, [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: c(1081) }], { fxRate: '0.9100' });
  assert.equal(b.net('2000'), 0);
  assert.equal(b.net('1190'), 30809);
  ties(b, ...DAYS);
});

test('in parts, no Rappen stays on 1190 or on 2000', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 100.01, '0.9513');
  const bill = b.bill('2026-05-20', 100.01, '0.9377');
  for (const part of [33.33, 33.33, 33.35]) {
    assert.equal(b.setOff(pre, bill, part, '2026-05-20').ok, true);
    ties(b, ...DAYS);
  }
  assert.deepEqual([b.net('1190'), b.net('2000')], [0, 0]);
});

test('a refund in EUR books at the rate of the Anzahlung, the difference to the day on the bank against 4906; the EUR bank is worth its francs', () => {
  const b = world();
  b.rate('0.9200', '2026-06-01');
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  const back = b.refund(pre, 324.3, '2026-06-01');
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(legs(b, back.entryId), ['1025 EUR 32430 30809', '1190 EUR -32430 -30809']);
  assert.deepEqual(b.of(pre).refunds[0].differenceEntryIds.map((id) => legs(b, id)), [['1025 CHF -973 -973', '4906 CHF 973 973']]);
  assert.equal(b.net('1025'), -973);
  ties(b, ...DAYS);
});

test('an Anzahlung in EUR moves money of an account kept in EUR only, and the refusal says the way', () => {
  const b = world();
  b.must('create_bank_account', { name: 'Konto CHF', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.acc('1020') });
  const before = b.journal();
  const paid = b.call('create_supplier_prepayment', { vendorId: b.vend, amountMinor: 1000, date: '2026-03-15', bankAccountId: b.acc('1020'), currency: 'EUR', fxRate: '0.9500' });
  assert.deepEqual([paid.error, paid.field, paid.reason], ['invalid_input', 'bankAccountId', 'kept in another currency']);
  assert.match(paid.hint, /bill/);
  const none = b.call('create_supplier_prepayment', { vendorId: b.vend, amountMinor: 1000, date: '2026-03-15', bankAccountId: b.acc('1025'), currency: 'USD' });
  assert.equal(none.ok, false, 'no rate on file is no rate of 1');
  assert.equal(b.journal(), before);
  b.rate('0.9200', '2026-06-01');
  const pre = b.prepay('2026-03-15', 10, '0.9500');
  assert.match(b.refund(pre, 10, '2026-06-01', '1020').hint, /create_vendor_credit/);
  const francs = b.chf('2026-05-20', 50);
  assert.equal(b.setOff(pre, francs, 10, '2026-05-20').reason, 'another currency');
});

test('a lost Anzahlung goes to the loss account, in parts, by setting or by the call, and never past what is open', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  assert.equal(b.lose(pre, 300.01, '2026-06-01').openMinor, 30000);
  assert.equal(b.lose(pre, 100, '2026-03-14').earliestDate, '2026-03-15');
  const one = b.lose(pre, 100, '2026-06-01', { reason: 'Konkurs' });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.deepEqual(legs(b, one.entryId), ['6700 CHF 10000 10000', '1190 CHF -10000 -10000']);
  b.must('settings_set', { key: 'bills.prepayment_loss_account', value: '6500' });
  assert.equal(legs(b, b.lose(pre, 50, '2026-06-01').entryId)[0], '6500 CHF 5000 5000');
  assert.equal(legs(b, b.lose(pre, 50, '2026-06-01', { lossAccountId: b.acc('6700') }).entryId)[0], '6700 CHF 5000 5000');
  assert.equal(b.lose(pre, 50, '2026-06-01', { lossAccountId: b.acc('2000') }).reason, 'not an expense account');
  assert.deepEqual([b.of(pre).writtenOffMinor, b.of(pre).openMinor], [20000, 10000]);
  ties(b, ...DAYS);
  b.must('settings_set', { key: 'bills.prepayment_loss_account', value: '6999' });
  assert.equal(b.lose(pre, 50, '2026-06-01').error, 'needs_account');
});

test('the last part of a loss in EUR takes the last Rappen off 1190 (95.13 against twice 47.57)', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 100.14, '0.9500');
  assert.equal(b.net('1190'), 9513);
  b.lose(pre, 50.07, '2026-06-01');
  assert.equal(b.lose(pre, 50.07, '2026-06-01').ok, true);
  assert.equal(b.net('1190'), 0);
  assert.equal(b.of(pre).writeOffs[1].differenceEntryIds.length, 1);
  ties(b, ...DAYS);
});

test('money comes after all: the write-off is taken back, then the refund books', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  b.lose(pre, 300, '2026-06-01');
  assert.equal(b.refund(pre, 300, '2026-08-01', '1020').openMinor, 0);
  const use = b.of(pre).writeOffs[0].id;
  assert.equal(b.release(use, '2026-05-31').earliestDate, '2026-06-01');
  assert.equal(b.release(use, '2026-08-01').ok, true);
  assert.equal(b.refund(pre, 300, '2026-07-31', '1020').ok, true, 'the money came back while the loss still stood: the bank keeps its day');
  assert.deepEqual([b.net('6700'), b.net('1190')], [0, 0]);
  ties(b, ...DAYS);
});

test('a use with a difference is taken back whole and by its own verb; reverse_entry refuses each of its entries, before and after', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  const main = b.setOff(pre, bill, 324.3, '2026-05-20').entryId;
  const use = b.of(pre).applications[0];
  for (const entryId of [main, ...use.differenceEntryIds]) assert.equal(b.call('reverse_entry', { entryId }).verb, 'release_supplier_prepayment_application');
  const back = b.release(use.id, '2026-06-01');
  const undone = [back.reversalEntryId, ...back.differenceReversalEntryIds];
  assert.equal(new Set(undone).size, 2);
  assert.deepEqual([b.net('4906'), b.net('1190'), b.net('2000')], [0, 30809, -100533]);
  for (const entryId of undone) assert.equal(b.call('reverse_entry', { entryId }).error, 'owned_by');
  assert.equal(b.release(use.id).error, 'already_released');
  ties(b, ...DAYS);
});

test('the default day of a set-off is never one on which something would be used twice; a day asked for is refused with the first that holds', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const bill = b.chf('2026-05-20', 1000);
  assert.equal(b.setOff(pre, bill, 300, '2026-05-19').earliestDate, '2026-05-20', 'the bill does not stand on 2000 yet');
  b.setOff(pre, bill, 300, '2026-05-20');
  b.release(b.of(pre).applications[0].id, '2026-07-10');
  assert.equal(b.setOff(pre, bill, 300, '2026-07-09').earliestDate, '2026-07-10');
  assert.equal(b.setOff(pre, bill, 300, '2026-07-10').ok, true);
  ties(b, '2026-05-20', '2026-07-09', '2026-07-10');
  const ahead = world({ at: '2026-05-01' });
  const early = ahead.prepay('2026-03-15', 300);
  const later = ahead.chf('2026-05-20', 1000);
  ahead.goTo('2026-05-01');
  assert.equal(ahead.setOff(early, later, 300).supplierPrepayment.applications[0].date, '2026-05-20');
});

test('the void waits for every use and is not dated before the last one was taken back', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  b.lose(pre, 100, '2026-06-01');
  const held = b.call('void_supplier_prepayment', { supplierPrepaymentId: pre });
  assert.deepEqual([held.error, held.useIds], ['already_settled', [b.of(pre).writeOffs[0].id]]);
  b.release(b.of(pre).writeOffs[0].id, '2026-08-01');
  assert.equal(b.call('void_supplier_prepayment', { supplierPrepaymentId: pre, date: '2026-07-31' }).earliestDate, '2026-08-01');
  b.must('void_supplier_prepayment', { supplierPrepaymentId: pre, date: '2026-08-01' });
  ties(b, ...DAYS, '2026-08-01');
});

test('taking a use back before its own day is refused also where ledger.reverse_before_entry allows it', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const lost = b.lose(pre, 100, '2026-06-01');
  b.must('settings_set', { key: 'ledger.reverse_before_entry', value: 'allow' });
  assert.equal(b.call('reverse_entry', { entryId: lost.entryId, date: '2026-05-31' }).earliestDate, '2026-06-01');
  const undone = b.must('reverse_entry', { entryId: lost.entryId, date: '2026-06-02' }).reversalId;
  assert.equal(b.of(pre).openMinor, 30000);
  assert.equal(b.call('reverse_entry', { entryId: undone }).verb, 'write_off_supplier_prepayment');
});

test('the same key books once, on the rows, and names one use only', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  const key = (idempotencyKey) => ({ idempotencyKey });
  const twice = (verb, input) => {
    const first = b.must(verb, input);
    const entries = entryIds(b);
    assert.deepEqual(b.must(verb, input), first);
    assert.deepEqual(entryIds(b), entries, `${verb} booked again`);
    return first;
  };
  twice('apply_supplier_prepayment', { supplierPrepaymentId: pre, vendorBillId: bill, amountMinor: 10000, date: '2026-05-20', ...key('a') });
  twice('write_off_supplier_prepayment', { supplierPrepaymentId: pre, amountMinor: 10000, date: '2026-06-01', ...key('w') });
  const [setOff, loss] = [b.of(pre).applications[0].id, b.of(pre).writeOffs[0].id];
  twice('release_supplier_prepayment_application', { applicationId: setOff, date: '2026-06-01', ...key('r') });
  twice('release_supplier_prepayment_use', { useId: loss, date: '2026-06-01', ...key('r') });
  const again = b.must('write_off_supplier_prepayment', { supplierPrepaymentId: pre, amountMinor: 5000, date: '2026-06-01', ...key('w2') }).writeOffId;
  assert.deepEqual([b.release(again, '2026-06-01', key('r')).error, b.of(pre).writtenOffMinor], ['idempotency_key_conflict', 5000]);
  for (const table of ['supplier_prepayment_write_off', 'supplier_prepayment_release']) {
    assert.throws(() => b.db.prepare(`UPDATE ${table} SET reason = 'x'`).run(), /immutable/);
    assert.throws(() => b.db.prepare(`DELETE FROM ${table}`).run(), /immutable/);
  }
});

test('another company\'s Anzahlung, bill and use are not found, with its rows stored first (H-TENANT)', () => {
  const other = world();
  const theirs = other.prepay('2026-03-15', 300);
  const theirBill = other.chf('2026-05-20', 1000);
  other.lose(theirs, 100, '2026-06-01');
  const theirUse = other.of(theirs).writeOffs[0].id;
  const b = world({ beside: other });
  const mine = b.prepay('2026-03-15', 300);
  const before = other.journal();
  assert.equal(b.lose(theirs, 10, '2026-06-01').error, 'not_found');
  assert.equal(b.release(theirUse).error, 'not_found');
  assert.equal(b.setOff(mine, theirBill, 10, '2026-06-01').error, 'not_found');
  assert.equal(b.lose(mine, 10, '2026-06-01', { lossAccountId: other.acc('6700') }).ok, false);
  assert.equal(other.journal(), before);
  assert.equal(b.of(mine).openMinor, 30000);
});

test('taking a set-off back needs the right that made it, a refund or a loss the right to post', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const bill = b.chf('2026-05-20', 1000);
  b.setOff(pre, bill, 100, '2026-05-20');
  b.lose(pre, 100, '2026-06-01');
  const limited = b.context();
  const assertRight = limited.capabilities.assert.bind(limited.capabilities);
  const ctx = { ...limited, capabilities: { ...limited.capabilities, assert: (right) => (right === 'pay' ? { ok: false, error: 'forbidden', capability: 'pay' } : assertRight(right)) } };
  return import('../../dist/core/purchase/index.js').then(({ releaseSupplierPrepaymentUse, releaseSupplierPrepaymentApplication }) => {
    assert.equal(releaseSupplierPrepaymentApplication(ctx, { applicationId: b.of(pre).applications[0].id, date: '2026-06-02', idempotencyKey: 'x' }).error, 'forbidden');
    assert.equal(releaseSupplierPrepaymentUse(ctx, { useId: b.of(pre).writeOffs[0].id, date: '2026-06-02', idempotencyKey: 'y' }).ok, true);
  });
});

test('the year end values 2000 and the EUR bank with an Anzahlung partly set off, and 1190 by its setting', () => {
  for (const mode of ['fixed', 'foreign']) {
    const b = world();
    b.must('settings_set', { key: 'bank.anzahlung_fx_mode', value: mode });
    b.rate('0.9000', '2026-12-31');
    const pre = b.prepay('2026-03-15', 324.3, '0.9500');
    const bill = b.bill('2026-05-20', 1081, '0.9300');
    b.setOff(pre, bill, 100, '2026-05-20');
    const view = b.reval();
    const of = (number) => lines(view).filter((l) => l.startsWith(number));
    assert.deepEqual(of('2000'), ['2000 EUR -98100 -91233 -88290'], mode);
    assert.deepEqual(of('1025'), ['1025 EUR -32430 -30809 -29187'], mode);
    assert.deepEqual(of('1190'), mode === 'foreign' ? ['1190 EUR 22430 21309 20187'] : [], mode);
    assert.deepEqual(named(view).filter((n) => !n.startsWith('1190')), [], mode);
  }
});

/** A small seeded generator, so a red run names the sequence that made it. */
function dice(seed) {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return (s >>> 8) % n;
  };
}

test('any sequence of set-offs, refunds, losses and their undoing keeps 1190 and 2000 equal to their lists on every day', () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const roll = dice(seed);
    const foreign = seed % 3 !== 0;
    const b = world();
    b.rate('0.9241', '2026-01-02');
    const rate = (r) => (foreign ? r : undefined);
    const pres = [b.prepay('2026-02-03', 77.77 + seed, rate('0.9513')), b.prepay('2026-02-20', 50.01, rate('0.9444'))];
    const bills = [b.bill('2026-03-01', 90.05, rate('0.9377'), '6500', foreign ? 'EUR' : 'CHF'), b.bill('2026-04-01', 40.03, rate('0.9001'), '6500', foreign ? 'EUR' : 'CHF')];
    const day = () => `2026-${String(3 + roll(6)).padStart(2, '0')}-${String(1 + roll(27)).padStart(2, '0')}`;
    const said = [];
    for (let step = 0; step < 14; step += 1) {
      const pre = pres[roll(2)];
      const { openMinor, applications, refunds, writeOffs } = b.of(pre);
      const amount = (roll(3) === 0 ? openMinor : 1 + roll(Math.max(1, openMinor))) / 100;
      const standing = [...applications, ...refunds, ...writeOffs].filter((u) => (u.undoneOn ?? null) === null);
      const act = roll(5);
      const res =
        act <= 1 ? b.setOff(pre, bills[roll(2)], amount, day())
        : act === 2 ? b.refund(pre, amount, day(), foreign ? '1025' : '1020')
        : act === 3 ? b.lose(pre, amount, day())
        : standing.length > 0 ? b.release(standing[roll(standing.length)].id, day())
        : { ok: false };
      said.push([act, res.ok, res.reason ?? res.error ?? '']);
    }
    const at = `seed ${seed}: ${JSON.stringify(said)}`;
    assert.ok(said.filter(([, ok]) => ok).length >= 2, at);
    try {
      ties(b);
      for (let month = 2; month <= 9; month += 1) for (let d = 1; d <= 28; d += 3) tiesOn(b, `2026-0${month}-${String(d).padStart(2, '0')}`);
    } catch (e) {
      e.message = `${e.message}\n${at}`;
      throw e;
    }
  }
});

test('US-A47.4: an Anzahlung open longer than the setting is one Pendenz with the number and the francs still open, and leaves when it is used up', () => {
  const b = world();
  const list = () => supplierPrepaymentsOpenProvider.list(b.context(), { limit: 5 }).map((i) => [i.titleKey.split('.').at(-1), i.titleParams, i.amountMinor, i.currency]);
  const euro = b.prepay('2026-03-15', 324.3, '0.9500');
  b.prepay('2026-11-20', 50);
  assert.deepEqual(list(), [['one', { count: 1, since: '2026-03-15', days: 180 }, 30809, 'CHF']], 'the young one is not named');
  const francs = b.prepay('2026-02-10', 500);
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  assert.equal(b.setOff(euro, bill, 100, '2026-05-20').ok, true);
  assert.deepEqual(list(), [['title', { count: 2, since: '2026-02-10', days: 180 }, 50000 + 21309, 'CHF']]);
  assert.equal(b.refund(francs, 500, '2026-11-01', '1020').ok, true);
  assert.equal(b.lose(euro, 224.3, '2026-11-02').ok, true);
  assert.deepEqual([list(), supplierPrepaymentsOpenProvider.count(b.context())], [[], 0]);
  const old = b.prepay('2026-06-04', 10);
  assert.equal(list().length, 0, 'exactly 180 days is not longer');
  b.must('settings_set', { key: 'bills.prepayment_review_days', value: 179 });
  assert.equal(list().length, 1);
  b.must('settings_set', { key: 'bills.prepayment_review_days', value: 0 });
  assert.equal(list().length, 0, '0 names none');
  b.must('settings_set', { key: 'bills.prepayment_review_days', value: 1 });
  b.must('void_supplier_prepayment', { supplierPrepaymentId: old, date: '2026-11-03' });
  assert.deepEqual(list().map(([k, p]) => [k, p.since]), [['one', '2026-11-20']], 'a void one is not open');
});

test('critic 1, 1: an EUR Anzahlung that is used up does not stop the year-end value of an open one in USD on the same account', () => {
  const b = world();
  b.must('settings_set', { key: 'bank.anzahlung_fx_mode', value: 'foreign' });
  b.must('create_account', { number: '1026', name: 'Bank USD', type: 'asset' });
  b.rate('0.9000', '2026-12-31');
  b.must('record_exchange_rate', { baseCurrency: 'USD', rate: '0.8', asOf: '2026-12-31', source: 'manual', method: 'daily' });
  b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: 50000, date: '2026-04-01', bankAccountId: b.acc('1026'), currency: 'USD', fxRate: '0.85' });
  const pre = b.prepay('2026-03-15', 324.3, '0.9500');
  const bill = b.bill('2026-05-20', 1081, '0.9300');
  const on1190 = () => [lines(b.reval()).filter((l) => l.startsWith('1190')).sort(), named(b.reval()).filter((n) => n.startsWith('1190'))];
  assert.equal(b.setOff(pre, bill, 100, '2026-05-20').ok, true);
  assert.deepEqual(on1190(), [['1190 EUR 22430 21309 20187', '1190 USD 50000 42500 40000'], []], 'a part');
  assert.equal(b.setOff(pre, bill, 224.3, '2026-05-21').ok, true);
  assert.deepEqual(on1190(), [['1190 USD 50000 42500 40000'], []], 'all of it');
  const [first] = b.of(pre).applications;
  assert.equal(b.release(first.id, '2026-06-01').ok, true);
  assert.deepEqual(on1190()[0].length, 2, 'taken back');
  assert.deepEqual(on1190()[1], []);
});

test('critic 1, 2: a payment that was taken back later still counted on the days between', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const bill = b.chf('2026-05-20', 1000);
  b.must('create_bank_account', { name: 'CHF', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.acc('1020') });
  const paid = b.call('record_payment', {
    direction: 'outgoing', date: '2026-06-01', currency: 'CHF', amountMinor: 100000, bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vend,
    allocations: [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: 100000 }], intent: 'post_payment',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  b.must('reverse_payment', { paymentId: paid.paymentId, date: '2026-07-10', intent: 'reverse_payment' });
  const refused = b.setOff(pre, bill, 300, '2026-06-15');
  assert.deepEqual([refused.ok, refused.earliestDate], [false, '2026-07-10']);
  assert.equal(b.setOff(pre, bill, 300, '2026-07-10').ok, true);
  ties(b, '2026-06-20', '2026-07-10');
});

test('critic 1, 5: a carried-over bill in EUR that names its francs takes an Anzahlung in EUR', () => {
  const b = world();
  const carried = createMigratedVendorBill(b.context(), {
    vendorId: b.vend, vendorReference: 'ALT-1', billDate: '2026-01-01', currency: 'EUR', taxCode: 'none', expenseAccountId: b.acc('6500'),
    netMinor: 6575, taxAmountMinor: 0, grossMinor: 6575, payableMinor: 6575, baseNetMinor: 6188, baseTaxMinor: 0, baseGrossMinor: 6188, basePayableMinor: 6188,
  });
  assert.equal(carried.ok, true, JSON.stringify(carried));
  b.post('2026-01-01', '6500', '2000', 61.88);
  const pre = b.prepay('2026-03-15', 65.75, '0.9500');
  assert.equal(b.setOff(pre, carried.vendorBillId, 33.33, '2026-04-01').ok, true);
  ties(b, '2026-01-01', '2026-04-01');
  assert.equal(b.net('2000'), -(6188 - Math.round((6188 * 3333) / 6575)));
  assert.equal(b.setOff(pre, carried.vendorBillId, 32.42, '2026-05-01').ok, true);
  assert.deepEqual([b.net('2000'), b.net('1190')], [0, 0]);
});

test('critic 1, 7: francs are not booked off an account that is kept in euros', () => {
  const b = world();
  const refused = b.call('create_supplier_prepayment', { vendorId: b.vend, amountMinor: 30000, date: '2026-03-15', bankAccountId: b.acc('1025') });
  assert.deepEqual([refused.ok, refused.field, refused.currencies], [false, 'currency', ['EUR']]);
});

test('critic 1, 3: a write-off an agent proposed without an account goes stale when the loss account of the setting changes', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const agent = () => ({ ...b.context(), actor: 'agent' });
  const propose = (more) => {
    const payload = { workspaceId: b.workspaceId, supplierPrepaymentId: pre, amountMinor: 10000, date: '2026-06-01', ...more, idempotencyKey: `propose-${JSON.stringify(more)}` };
    const card = enqueueDraftedAction(agent(), { actionTool: 'write_off_supplier_prepayment', payload });
    assert.equal(card.ok, true, JSON.stringify(card));
    return () => b.call('approve_drafted_action', { actionId: card.actionId });
  };
  const byTheSetting = propose({});
  const named = propose({ lossAccountId: b.acc('6500') });
  b.must('settings_set', { key: 'bills.prepayment_loss_account', value: '6500' });
  assert.equal(byTheSetting().ok, false);
  assert.equal(b.of(pre).openMinor, 30000);
  const done = named();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(b.of(pre).openMinor, 20000);
});

test('each door takes only its own kind, and a refund is never dated before the Anzahlung', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  const bill = b.chf('2026-05-20', 1000);
  assert.equal(b.refund(pre, 50, '2026-03-14', '1020').earliestDate, '2026-03-15');
  b.setOff(pre, bill, 100, '2026-05-20');
  assert.equal(b.refund(pre, 50, '2026-06-01', '1020').ok, true);
  const own = b.of(pre);
  const before = b.journal();
  const crossed = b.call('release_supplier_prepayment_use', { useId: own.applications[0].id, date: '2026-06-02' });
  assert.deepEqual([crossed.ok, crossed.error], [false, 'invalid_input']);
  assert.match(JSON.stringify(crossed), /release_supplier_prepayment_application/);
  assert.equal(b.call('release_supplier_prepayment_application', { applicationId: own.refunds[0].id, date: '2026-06-02' }).error, 'not_found');
  assert.equal(b.journal(), before);
});

test('a loss dated ahead is taken back on its own day, never before it', () => {
  const b = world();
  const pre = b.prepay('2026-03-15', 300);
  b.goTo('2026-05-01');
  assert.equal(b.lose(pre, 100, '2026-05-20').ok, true);
  const back = b.release(b.of(pre).writeOffs[0].id);
  assert.deepEqual([back.ok, b.of(pre).writeOffs[0].undoneOn], [true, '2026-05-20']);
});
