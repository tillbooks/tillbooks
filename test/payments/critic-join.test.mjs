// @ts-nocheck
/**
 * Critic of the join 480e74e170: a payment taken off an invoice (US-A14.28) beside the bank charge and the reads of 1100 and
 * 2000 for a target that is no item yet (D342, D330). THE ORACLE is a twin book in which the assignment was never made: after
 * the release both must say the same on every day, in every currency, in the revaluation too. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { c, eurBook } from '../support/fx-year-end.mjs';

const SEEDS = Number(process.env.CRITIC_SEEDS ?? 40);
const FROM = Number(process.env.CRITIC_FROM ?? 1);
const DAYS = ['2026-12-05', '2026-12-10', '2026-12-20', '2026-12-31', '2027-01-04', '2027-01-10', '2027-01-20'];
const RATES = { '2026-12-01': '0.9500', '2026-12-10': '0.9500', '2026-12-31': '0.9000', '2027-01-04': '0.9300' };
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** The acts of one seed: items, receipts with set-offs, payments to suppliers with our bank's charge, releases, uses again. */
function script(seed) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const items = Array.from({ length: 4 }, () => ({ day: pick(['2026-12-01', '2026-12-10', '2027-01-04']), currency: pick(['CHF', 'EUR']), net: pick([100, 1000, 333.33]) }));
  const bills = Array.from({ length: 2 }, () => ({ day: pick(['2026-12-01', '2027-01-04']), currency: pick(['CHF', 'EUR']), net: pick([1000, 250]), charge: pick([0, 5, 12.35]), paid: pick(DAYS), again: r() < 0.3 }));
  const receipts = Array.from({ length: 3 }, () => ({
    day: pick(['2026-12-01', '2026-12-10', '2026-12-20', '2027-01-10']), currency: pick(['CHF', 'EUR']), rate: pick(['0.9500', '0.9700']), extra: pick([0, 50, 1000]),
    first: Math.floor(r() * 4), second: Math.floor(r() * 4), part: pick([1, 0.5]), atOnce: r() < 0.5, release: r() < 0.7, again: r() < 0.6, reversed: r() < 0.15,
  }));
  return { items, bills, receipts };
}

/** Play it. `without`: the receipts whose first set-off is never made (the twin). Answers what the releases did. */
function play(acts, without) {
  const b = eurBook();
  for (const [day, rate] of Object.entries(RATES)) b.rate(rate, day);
  b.must('settings_set', { key: 'payments.supplier_bank_charge', value: 'book' });
  b.goTo('2027-01-20');
  const db = b.db;
  const invoices = acts.items.map((i) => ({ ...i, id: b.invoice(i.day, i.net, i.currency) }));
  b.goTo('2027-01-20');
  const total = (i) => db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(i.id).n;
  const open = (i) => total(i) - db.prepare("SELECT COALESCE(SUM(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.target_id = ? AND p.status = 'posted'").get(i.id).n;
  for (const x of acts.bills) {
    const id = b.bill(x.day, x.net, x.currency === 'EUR' ? '0.9500' : undefined, '6500', x.currency);
    b.payOut(x.paid, x.net + x.charge, [{ vendorBillId: id, amountMinor: c(x.net), ...(x.charge > 0 ? { bankChargeMinor: c(x.charge) } : {}) }], x.currency === 'EUR' ? { fxRate: '0.9700' } : { currency: 'CHF', bankAccountId: b.acc('1000') });
  }
  const released = [];
  const said = {};
  const count = (k) => (said[k] = (said[k] ?? 0) + 1);
  const set = (i, minor, currency) => ({ documentId: i.id, amountMinor: minor, ...(i.currency === currency ? {} : { paymentAmountMinor: i.currency === 'EUR' ? Math.round(minor * 0.95) : Math.round(minor / 0.95) }) });
  const cashOf = (a) => a.paymentAmountMinor ?? a.amountMinor;
  for (const [n, p] of acts.receipts.entries()) {
    const target = invoices[p.first];
    // Both books plan with the same open amount: the twin only leaves the set-off out.
    const minor = Math.floor(total(target) * p.part * 0.3);
    const skip = without?.has(n) === true;
    const chf = p.currency === 'CHF';
    const beside = chf ? { currency: 'CHF', bankAccountId: b.acc('1000') } : { fxRate: p.rate };
    const wish = set(target, minor, p.currency);
    const cash = (cashOf(wish) + c(p.extra)) / 100;
    const now = p.atOnce && !skip;
    const id = b.payIn(p.day, cash, now ? [wish] : undefined, beside);
    if (!p.atOnce && !skip) b.allocate(id, [wish]);
    if (p.release && without === undefined) {
      const a = db.prepare('SELECT id FROM payment_allocation WHERE payment_id = ?').get(id).id;
      const res = b.call('release_payment_allocation', { allocationId: a, intent: 'release_allocation' });
      count(res.ok ? `release ${target.currency}/${p.currency}` : `kept ${res.why}`);
      if (res.ok) released.push(n);
    }
    const off = without === undefined ? released.includes(n) : skip;
    if (off && p.again) {
      const to = invoices[p.second];
      const free = db.prepare('SELECT p.amount_minor AS n FROM payment p WHERE p.id = ?').get(id).n;
      const use = Math.min(free, Math.floor(total(to) * 0.25));
      if (to.currency === p.currency && use > 0) {
        b.allocate(id, [{ documentId: to.id, amountMinor: use }]);
        count('used again');
      }
    }
    if (p.reversed) {
      b.must('reverse_payment', { paymentId: id, date: '2027-01-10', intent: 'reverse_payment' });
      count('reversed');
    }
  }
  return { b, released, said, open: () => invoices.map(open) };
}

function reading({ b, open }) {
  const out = {};
  for (const day of DAYS) {
    const list = b.must('list_open_items', { asOf: day });
    const bills = b.must('list_vendor_bills', { openAsOf: day });
    assert.deepEqual([list.reconciled, list.reconciliationDifferenceMinor], [true, 0], `1100 on ${day}`);
    assert.deepEqual([bills.reconciled, bills.reconciliationDifferenceMinor], [true, 0], `2000 on ${day}`);
    out[day] = {
      items: list.items.map((i) => [i.kind, i.number ?? '', i.currency, i.openMinor, i.baseOpenMinor].join(' ')).sort(),
      settlement: [list.receivablesBalanceMinor, list.settlementDifferenceMinor], bills: [bills.onAccountMinor, bills.settlementDifferenceMinor],
    };
  }
  const { positions, netUnrealisedMinor, residuals } = b.must('fx_revaluation', { periodEnd: '2026-12-31' });
  return { ...out, open: open(), reval: JSON.stringify([positions, netUnrealisedMinor, residuals]).replace(/"(\w+_)[^"]*"/g, '"$1"') };
}

test('taken off an invoice, the book reads as if it had never been set off, on 1100 and 2000 on every day', (t) => {
  const all = {};
  for (let seed = FROM; seed < FROM + SEEDS; seed += 1) {
    const acts = script(seed);
    const real = play(acts, undefined);
    for (const [k, n] of Object.entries(real.said)) all[k] = (all[k] ?? 0) + n;
    try {
      assert.deepEqual(reading(real), reading(play(acts, new Set(real.released))));
    } catch (e) {
      e.message = `seed ${seed} ${JSON.stringify(acts)}\n${e.message}`;
      throw e;
    }
  }
  t.diagnostic(JSON.stringify(all));
});

// --- one call of record_payment that carries what both sides brought -------------------------------

import { getAction } from '../../dist/api/registry.js';
import { world } from './refund-world.mjs';

const codes = (r) => (r.warnings ?? []).map((x) => x.code);

test('preview equals record beside a bank charge and a Skonto over two VAT codes, the duplicate check and the head office', () => {
  const w = world('join-verbs');
  const { db } = w;
  w.setNow('2026-12-10');
  for (const [key, value] of [['payments.skonto_check_percent', 5], ['payments.supplier_bank_charge', 'book'], ['payments.duplicate_check', 'ask_reason']]) w.c('settings_set', { key, value, reason: 'Prüfung' });
  const vendorId = w.c('create_contact', { partyRole: 'vendor', name: 'Muster Seile AG' }).contact.id;
  const bill = w.c('create_vendor_bill', { vendorId, billDate: '2026-12-01', dueDate: '2026-12-31', vendorReference: 'R-1', currency: 'CHF', lines: [
    { text: 'Ware', amountMinor: 54050, taxCode: 'VST-M', accountId: w.acc('6500') }, { text: 'Lebensmittel', amountMinor: 51300, taxCode: 'VST-I26', accountId: w.acc('6500') },
  ] });
  const billId = bill.vendorBillId;
  w.c('post_vendor_bill', { vendorBillId: billId });
  const same = (call, intent = 'post_payment') => {
    const p = getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...call });
    const before = db.prepare('SELECT COUNT(*) AS n FROM payment').get().n;
    const key = `k-${JSON.stringify(call).length}-${before}`;
    const r = w.raw('record_payment', { ...call, intent, idempotencyKey: key });
    assert.equal(r.ok, p.ok && p.error === null, JSON.stringify([p.error, r]).slice(0, 500));
    if (!r.ok) {
      assert.equal(p.error?.code ?? p.error, r.error);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, before);
      return { p, r };
    }
    assert.deepEqual(codes(p), codes(r));
    const legs = db.prepare('SELECT a.id AS id, l.base_debit_minor AS d, l.base_credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id JOIN payment p ON p.journal_entry_id = l.entry_id WHERE p.id = ? ORDER BY l.rowid').all(r.paymentId);
    const sum = (rows) => { const o = {}; for (const [id, n] of rows) o[id] = (o[id] ?? 0) + n; return Object.fromEntries(Object.entries(o).filter(([, n]) => n !== 0).sort()); };
    assert.deepEqual(sum(p.legs.map((l) => [l.accountId, (l.debitMinor ?? l.debit ?? 0) - (l.creditMinor ?? l.credit ?? 0)])), sum(legs.map((l) => [l.id, l.d - l.c])));
    // The very same request again answers the first result and books nothing, though the money now looks typed twice.
    assert.deepEqual(w.raw('record_payment', { ...call, intent, idempotencyKey: key }), r);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, before + 1);
    return { p, r };
  };
  const pay = (minor, allocation) => ({ direction: 'outgoing', date: '2026-12-10', amountMinor: minor, currency: 'CHF', bankAccountId: w.acc('1020'), counterpartyKind: 'supplier', counterpartyId: vendorId, allocations: [{ vendorBillId: billId, ...allocation }] });
  // Net 200.00 of 1'000.00 as Skonto: 8.10 and 2.60 of Vorsteuer; 5.00 of our bank on top.
  const cash = 105350 - 20000 - 1070;
  const supplier = same(pay(cash + 500, { amountMinor: cash, skontoMinor: 20000, bankChargeMinor: 500 }));
  assert.deepEqual(codes(supplier.r), ['skonto_high_without_terms']);
  assert.deepEqual([w.read('list_vendor_bills', { openAsOf: '2026-12-31' }).reconciled, w.read('get_vendor_bill', { vendorBillId: billId }).vendorBill.openMinor], [true, 0]);

  // Customer: the branch's invoice paid by the head office with a high Skonto, twice the same amount.
  const branch = w.customer('Filiale Nord AG');
  const ids = [w.invoice(branch, 100000), w.invoice(branch, 100000)];
  const total = db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(ids[0]).n;
  const call = (id, more = {}) => ({ direction: 'incoming', date: '2026-12-10', amountMinor: total - 20000, currency: 'CHF', bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.kunde, allocations: [{ documentId: id, amountMinor: total - 20000, writeOffMinor: 0, skontoMinor: 20000 }], ...more });
  assert.equal(w.raw('record_payment', { ...call(ids[0]), intent: 'post_payment' }).error, 'allocation_counterparty_mismatch');
  w.c('contacts_set_head_office', { contactId: branch, headOfficeId: w.kunde, headOfficePays: true });
  const first = same(call(ids[0]));
  assert.deepEqual(codes(first.r), ['skonto_above_check']);
  const again = same(call(ids[1]));
  assert.equal(again.r.error, 'duplicate_reason_required');
  const twice = same(call(ids[1], { duplicateReason: 'Zwei Rechnungen, zwei Zahlungen', duplicateReasonFor: again.r.paymentIds }));
  assert.deepEqual(codes(twice.r).sort(), ['payment_maybe_duplicate', 'skonto_above_check']);
  // A bank charge on money received, and one while the setting is off: refused as develop does, before any other question.
  assert.equal(w.raw('record_payment', { ...call(ids[1]), allocations: [{ documentId: ids[1], amountMinor: 1, bankChargeMinor: 1 }], amountMinor: 2, intent: 'post_payment' }).ok, false);
  assert.equal(w.read('list_open_items', { asOf: '2026-12-31' }).reconciliationDifferenceMinor, 0);
});

test('one key for both sides: only a person sets it, and there is one entry of it', async () => {
  const { SETTINGS } = await import('../../dist/core/settings/registry.js');
  assert.deepEqual(SETTINGS.filter((s) => s.key === 'payments.skonto_check_percent').map((s) => [s.humanOnly, s.default]), [[true, 0]]);
  assert.equal(new Set(SETTINGS.map((s) => s.key)).size, SETTINGS.length);
});
