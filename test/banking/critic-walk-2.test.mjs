// @ts-nocheck
// Critic probes for A18 US-A18.22 (walk 2, «Geld 3»), authored by a non-author. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setup, PLAIN_IBAN, QR_IBAN } from './support.mjs';
import {
  createVendorBill, postVendorBill, voidVendorBill, rejectVendorBill, listVendorBills, getVendorBill, setVendorBillHold, createMigratedVendorBill, updateVendorBillDraft,
  createVendorCredit, postVendorCredit, applyVendorCredit,
} from '../../dist/core/purchase/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { createContact, mergeContacts, archiveContact } from '../../dist/core/sales/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import {
  createBankAccount, setCreditorBankProfile, setCreditorPaymentOptions, listPayableOpenItems, createPaymentBatch, discardPaymentBatch,
} from '../../dist/core/banking/index.js';

const OTHER_IBAN = 'CH1204835123456789012';
const RUN_DAY = '2026-07-20';

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
/** A seeded generator, so a failure names its seed. */
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function world(baseCurrency) {
  const t = setup(baseCurrency === undefined ? {} : { baseCurrency });
  let n = 0;
  const key = (p) => `${p}-${(n += 1)}`;
  for (const [quote, rate] of [['CHF', '1.05'], ['EUR', '0.95'], ['USD', '0.90'], ['GBP', '1.10']]) {
    if (quote === (baseCurrency ?? 'CHF')) continue;
    for (const asOf of ['2026-03-01', '2026-07-01']) must(recordExchangeRate(t.ctx, { baseCurrency: quote, rate, asOf, source: 'manual', method: 'daily', provenance: 'invented', idempotencyKey: key('fx') }), 'rate');
  }
  const set = (k, value) => must(settingsSet(t.ctx, { key: k, value, idempotencyKey: key('set') }), k);
  const vendor = (name, iban = PLAIN_IBAN) => {
    const id = must(createContact(t.ctx, { partyRole: 'vendor', name, idempotencyKey: key('v') }), 'vendor').contact.id;
    if (iban !== null) must(setCreditorBankProfile(t.ctx, { vendorId: id, iban, idempotencyKey: key('p') }), 'profile');
    return id;
  };
  const draft = (vendorId, amountMinor, over = {}) =>
    must(createVendorBill(t.ctx, {
      taxCode: 'none', vendorId, billDate: '2026-03-01', dueDate: '2026-05-01', amountMinor, vendorReference: key('MU'),
      expenseAccountId: t.acc('6500'), confirmDuplicate: true, idempotencyKey: key('b'), ...over,
    }), 'bill').vendorBillId;
  const post = (id) => { must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: key('post') }), 'post'); return id; };
  const pay = (id, amountMinor, currency) =>
    must(recordPayment(t.ctx, {
      direction: 'outgoing', date: '2026-07-01', amountMinor, currency, bankAccountId: t.acc('1020'), counterpartyKind: 'supplier',
      allocations: [{ vendorBillId: id, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key('pay'),
    }), 'pay');
  const bank = () => must(createBankAccount(t.ctx, { name: 'Kontokorrent', iban: PLAIN_IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: key('bank') }), 'bank').bankAccountId;
  const read = (input = {}) => must(listPayableOpenItems(t.ctx, input), 'list_payable');
  return { ...t, key, set, vendor, draft, post, pay, bank, read };
}
const of = (due, currency) => due.currencies.find((c) => c.currency === currency);

function randomBook(seed, count, baseCurrency) {
  const w = world(baseCurrency);
  const base = baseCurrency ?? 'CHF';
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const bankAccountId = w.bank();
  if (r() < 0.5) w.set('creditor_payments.vendor_hold', 'honor');
  if (r() < 0.3) w.set('creditor_payments.text_outside_charset', 'refuse');
  for (let i = 0; i < count; i += 1) {
    const iban = pick([PLAIN_IBAN, PLAIN_IBAN, PLAIN_IBAN, QR_IBAN, null]);
    const name = pick([`Muster ${i}`, `Muster ${i}`, `Muster ${i}`, `Übergrösse Łódź ${i}`, `Lang ${i} ${'x'.repeat(50)}`]);
    const vendorId = w.vendor(name, iban);
    const currency = pick(['CHF', 'CHF', 'EUR', 'EUR', 'USD', 'GBP']);
    const amountMinor = 1000 + Math.floor(r() * 500000);
    const vendorReference = pick([`R-${i}`, `R-${i}`, '210000000003139471430009017', 'RF18539007547034', 'RF00539007547034']);
    const dueDate = pick(['2026-04-01', '2026-06-30', '2026-07-18', '2026-07-19', '2026-07-20', '2026-09-30']);
    if (r() < 0.08) {
      must(createMigratedVendorBill(w.ctx, {
        vendorId, vendorReference: `MIG-${i}`, billDate: '2025-12-01', dueDate: pick([null, '2026-01-31']), currency: base, netMinor: amountMinor, taxAmountMinor: 0,
        grossMinor: amountMinor, payableMinor: amountMinor, expenseAccountId: w.acc('6500'), baseNetMinor: amountMinor, baseTaxMinor: 0, baseGrossMinor: amountMinor, basePayableMinor: amountMinor,
      }), 'migrated');
      continue;
    }
    const id = w.draft(vendorId, amountMinor, { currency, vendorReference, dueDate });
    if (r() < 0.1) continue; // stays a draft
    w.post(id);
    const fate = r();
    if (fate < 0.12) w.pay(id, Math.floor(amountMinor / 3), currency);
    else if (fate < 0.16) w.pay(id, amountMinor, currency);
    else if (fate < 0.22) must(setVendorBillHold(w.ctx, { vendorBillId: id, hold: true, reason: 'Mangel', idempotencyKey: w.key('h') }));
    else if (fate < 0.28 && iban !== null) must(setCreditorPaymentOptions(w.ctx, { vendorId, directDebit: true, idempotencyKey: w.key('dd') }));
    else if (fate < 0.34 && iban !== null) must(setCreditorPaymentOptions(w.ctx, { vendorId, paymentHold: 'Streit', idempotencyKey: w.key('vh') }));
    else if (fate < 0.40 && iban !== null) must(setCreditorBankProfile(w.ctx, { vendorId, iban: OTHER_IBAN, idempotencyKey: w.key('p2') }));
    else if (fate < 0.45) must(mergeContacts(w.ctx, { sourceId: vendorId, targetId: w.vendor(`Nachfolger ${i}`, pick([PLAIN_IBAN, null])), idempotencyKey: w.key('m') }), 'merge');
    else if (fate < 0.49) must(archiveContact(w.ctx, { contactId: vendorId }));
    else if (fate < 0.53) must(voidVendorBill(w.ctx, { vendorBillId: id, reason: 'falsch', idempotencyKey: w.key('void') }), 'void');
    else if (fate < 0.60 && currency === base) {
      const c = must(createVendorCredit(w.ctx, { correctsBillId: id, creditDate: '2026-06-01', amountMinor: Math.floor(amountMinor / 4), taxCode: 'none', idempotencyKey: w.key('c') }), 'credit').vendorCreditId;
      must(postVendorCredit(w.ctx, { vendorCreditId: c, idempotencyKey: w.key('cp') }), 'credit post');
      must(applyVendorCredit(w.ctx, { vendorCreditId: c, applications: [{ vendorBillId: id, amountMinor: Math.floor(amountMinor / 4) }], idempotencyKey: w.key('ca') }), 'credit apply');
    } else if (fate < 0.68) {
      const run = createPaymentBatch(w.ctx, { bankAccountId, itemIds: [id], executionDate: RUN_DAY, confirmConversion: true, idempotencyKey: w.key('run') });
      if (run.ok && r() < 0.5) must(discardPaymentBatch(w.ctx, { batchId: run.batchId, reason: 'neu', idempotencyKey: w.key('disc') }), 'discard');
    }
  }
  return { ...w, bankAccountId };
}

for (const [seed, count, base] of [[1, 90], [2, 90], [3, 90], [4, 60, 'EUR']]) {
  test(`random book ${seed} (${base ?? 'CHF'}): ready is what the run takes, left is what it refuses with that code, and the overdue figure is the same`, () => {
    const w = randomBook(seed, count, base);
    const { due, items } = w.read({ dueBy: '2026-07-20' });
    const reasons = new Set();
    for (const c of due.currencies) {
      const own = items.filter((i) => i.currency === c.currency);
      assert.equal(c.totalMinor, own.reduce((n, i) => n + i.openMinor, 0));
      assert.equal(c.totalMinor, c.ready.totalMinor + c.left.reduce((n, l) => n + l.totalMinor, 0));
      assert.equal(c.count, c.ready.count + c.left.reduce((n, l) => n + l.count, 0));
      for (const l of c.left) {
        reasons.add(l.reason);
        for (const billId of l.billIds) {
          const res = createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [billId], executionDate: RUN_DAY, confirmConversion: true, idempotencyKey: w.key('try') });
          assert.equal(res.ok, false, `${billId} was named ${l.reason} and the run took it`);
          if (l.reason !== 'text_too_long' && l.reason !== 'invalid_creditor_address') assert.equal(res.error, l.reason);
        }
      }
      for (const billId of c.ready.billIds) {
        const res = must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [billId], executionDate: RUN_DAY, confirmConversion: true, idempotencyKey: w.key('one') }), `ready ${billId}`);
        must(discardPaymentBatch(w.ctx, { batchId: res.batchId, reason: 'x', idempotencyKey: w.key('d') }), 'discard');
      }
    }
    for (const c of due.currencies.filter((g) => g.ready.count > 0)) {
      const res = must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: c.ready.billIds, executionDate: RUN_DAY, confirmConversion: true, idempotencyKey: w.key('all') }), `all ${c.currency}`);
      const items = w.store.db.prepare('SELECT COUNT(*) AS n, SUM(amount_minor) AS s FROM payment_batch_item WHERE batch_id = ?').get(res.batchId);
      assert.deepEqual([items.n, items.s], [c.ready.count, c.ready.totalMinor]);
    }
    const list = must(listVendorBills(w.ctx, {}));
    const overdue = w.read({ dueBy: '2026-07-18' });
    const ids = overdue.due.currencies.flatMap((c) => [...c.ready.billIds, ...c.left.flatMap((l) => l.billIds)]);
    assert.deepEqual([...ids].sort(), list.bills.filter((b) => b.overdue).map((b) => b.id).sort());
    assert.equal(list.bills.filter((b) => ids.includes(b.id)).reduce((n, b) => n + b.baseOpenMinor, 0), list.baseOverdueMinor);
    // every open bill without a date is named, whether dueBy is sent or not
    const undated = list.bills.filter((b) => b.status === 'posted' && b.openMinor > 0 && b.dueDate === null).map((b) => b.id).sort();
    for (const a of [due, w.read().due]) assert.deepEqual(a.currencies.flatMap((c) => c.undated.billIds).sort(), undated);
  });
}

test('a due draft is named with the amount it owes once booked: a Rückbehalt is not part of it', () => {
  const w = world();
  must(createAccount(w.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'ret' }));
  w.set('bills.retention_account', '2980');
  const id = w.draft(w.vendor('Baumeister Muster AG'), 1000000, { retentionRateBp: 1000 });
  const named = of(w.read().due, 'CHF').notBooked[0].totalMinor;
  w.post(id);
  assert.equal(named, of(w.read().due, 'CHF').ready.totalMinor);
});

test('a draft that cannot post: less the Rückbehalt, never below zero, and never off the sum of the others', () => {
  const w = world();
  must(createAccount(w.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'ret' }));
  w.set('bills.retention_account', '2980');
  const v = w.vendor('Muster Bau AG');
  const amount = (id) => w.read().drafts.find((d) => d.billId === id).amountMinor;
  w.draft(v, 30000);
  const b = w.draft(v, 1000000, { retentionMinor: 100000 });
  must(updateVendorBillDraft(w.ctx, { vendorBillId: b, amountMinor: 80000, idempotencyKey: w.key('up') }), 'update');
  assert.equal(postVendorBill(w.ctx, { vendorBillId: b, idempotencyKey: w.key('no') }).ok, false);
  assert.equal(amount(b), 80000);
  assert.equal(of(w.read().due, 'CHF').notBooked.reduce((n, g) => n + g.totalMinor, 0), 110000);
  // With the Rückbehalt switched off the draft has no posting plan, and what it withholds is still not due.
  const p = w.draft(v, 200000, { retentionMinor: 20000 });
  w.set('bills.retention_account', '');
  assert.equal(postVendorBill(w.ctx, { vendorBillId: p, idempotencyKey: w.key('no') }).ok, false);
  assert.equal(amount(p), 180000);
});

test('a draft is named with what its posting would book, not with a stored figure that went stale', () => {
  const w = world();
  const id = w.draft(w.vendor('Muster AG'), 100000);
  w.store.db.prepare('UPDATE vendor_bill SET payable_minor = 99000 WHERE id = ?').run(id);
  const named = w.read().drafts[0].amountMinor;
  w.post(id);
  assert.deepEqual([named, of(w.read().due, 'CHF').ready.totalMinor], [100000, 100000]);
});

test('the reason of a draft follows the threshold rule the posting applies, foreign currency and Rückbehalt included', () => {
  const w = world();
  must(createAccount(w.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'ret' }));
  w.set('bills.retention_account', '2980');
  w.set('bills.approval_threshold_minor', 100000);
  const v = w.vendor('Muster Bau AG');
  const ids = [
    w.draft(v, 100000), w.draft(v, 99999), w.draft(v, 105000, { currency: 'EUR' }), w.draft(v, 106000, { currency: 'EUR' }),
    w.draft(v, 110000, { retentionMinor: 10001 }), w.draft(v, 110000, { retentionMinor: 10000 }),
  ];
  const reason = new Map(w.read().drafts.map((d) => [d.billId, d.notBooked]));
  for (const id of ids) {
    const res = postVendorBill(w.ctx, { vendorBillId: id, idempotencyKey: w.key('try') });
    assert.equal(reason.get(id), res.ok ? 'draft' : 'not_approved', `${id} ${JSON.stringify(res).slice(0, 120)}`);
  }
});

test('list_payable writes nothing', () => {
  const w = randomBook(9, 40);
  w.read();
  const before = w.store.db.prepare('SELECT total_changes() AS n').get().n;
  w.read(); w.read({ dueBy: '2026-07-20' });
  assert.equal(w.store.db.prepare('SELECT total_changes() AS n').get().n, before);
});
