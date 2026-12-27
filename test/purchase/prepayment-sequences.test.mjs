// @ts-nocheck
/**
 * A47 (paper §13, 1, 4, 5 and 9): any sequence of invoices, transfers, final bills, set-offs, payments, credit notes, refunds,
 * losses, voids and their undoing, on the engine itself. After each sequence the books equal their lists on EVERY day
 * something was booked: 1190 the open Anzahlungen in francs, 2000 the open bills, and the input VAT accounts what the
 * tax lines declare, day by day. In francs and in euros, with one and with two codes. Every figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, ties } from '../support/prepayment-world.mjs';

const dice = (seed) => {
  let x = seed * 48271 + 11;
  return (n) => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return Math.floor((x / 2147483648) * n);
  };
};

/** Per day: what the tax lines declare as input VAT, and what 1170 and 1171 hold, in the money of the entry. */
function vatTies(b) {
  const rows = b.db
    .prepare(
      `SELECT e.date, SUM(COALESCE(l.tax_amount_minor, 0)) AS declared, SUM(CASE WHEN a.number IN ('1170', '1171') THEN l.debit_minor - l.credit_minor ELSE 0 END) AS held
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' GROUP BY e.date ORDER BY e.date`,
    )
    .all(b.workspaceId);
  for (const r of rows) assert.equal(r.declared, r.held, `input VAT on ${r.date}`);
  // The return of each quarter names the francs the two accounts moved by.
  let before = 0;
  for (const [from, to] of [['01-01', '03-31'], ['04-01', '06-30'], ['07-01', '09-30'], ['10-01', '12-31']]) {
    const claimed = b.must('vat_return', { periodStart: `2026-${from}`, periodEnd: `2026-${to}` }).totalInputTaxMinor;
    const held = b.vat(`2026-${to}`);
    assert.equal(claimed, held - before, `the return to 2026-${to}`);
    before = held;
  }
}

/** Nothing is left of an Anzahlung that is used up, and no part of it is below zero. */
function partsHold(b) {
  for (const p of b.must('list_supplier_prepayments').prepayments) {
    assert.ok(p.openMinor >= 0 && (p.openInputVatMinor ?? 0) >= 0, JSON.stringify(p));
    if (p.openMinor === 0) assert.equal(p.openInputVatMinor ?? 0, 0, JSON.stringify(p));
  }
}

function play(seed) {
  const roll = dice(seed);
  const foreign = seed % 3 === 0;
  const b = invoiceWorld({ vat: seed % 4 === 1 ? 'on_final_bill' : 'on_prepayment_invoice' });
  if (seed % 5 === 0) b.must('settings_set', { key: 'bills.prepayment_fx_difference', value: 'cost' });
  if (foreign) b.rate('0.9300', '2026-01-02');
  const money = (rate) => (foreign ? { currency: 'EUR', fxRate: rate } : {});
  const bank = foreign ? '1025' : '1020';
  const day = () => `2026-${String(3 + roll(7)).padStart(2, '0')}-${String(1 + roll(28)).padStart(2, '0')}`;
  const pres = [
    b.invoiced('2026-02-03', 100.05 + seed, money('0.9513')),
    b.invoiced('2026-02-20', 0, { amountIsGross: false, lines: [{ amountMinor: 5001 + seed, taxCode: 'VST-M' }, { amountMinor: 3333, taxCode: 'VST-M26' }], ...money('0.9444') }),
  ];
  const paid = b.must('create_supplier_prepayment', { vendorId: b.vend, amountMinor: c(70.07), date: '2026-02-10', bankAccountId: b.acc(bank), ...money('0.9480') }).supplierPrepaymentId;
  const all = [...pres.map((p) => p.id), paid];
  const finals = [b.final('2026-03-01', 180.05, money('0.9377')).bill, b.final('2026-04-01', 60.03, { ...money('0.9001'), ...(seed % 2 === 0 ? { taxCode: 'VST-M26' } : {}) }).bill];
  const bills = [...finals, ...pres.map((p) => p.bill)];
  const payments = [];
  const notes = [];
  const said = [];
  const part = (minor) => (roll(3) === 0 ? minor : 1 + roll(Math.max(1, minor)));
  const choice = () => [{}, { inputVat: 'keep' }, { inputVat: 'give_back' }][roll(3)];
  for (let step = 0; step < 22; step += 1) {
    const pre = all[roll(all.length)];
    const own = b.of(pre);
    const uses = own === undefined ? [] : [...own.applications, ...own.refunds, ...own.writeOffs].filter((u) => (u.undoneOn ?? null) === null);
    const bill = bills[roll(bills.length)];
    const open = b.billOf(bill).openMinor ?? 0;
    const act = roll(10);
    let res = { ok: false, error: 'nothing' };
    if (act <= 2 && own !== undefined) res = b.setOff(pre, bill, part(Math.min(own.openMinor, open || 1)) / 100, { date: day(), ...choice(), ...(roll(5) === 0 ? { billShows: 'rest' } : {}) });
    else if (act === 3 && open > 0) {
      const amount = part(open);
      res = b.call('record_payment', {
        direction: 'outgoing', date: day(), currency: foreign ? 'EUR' : 'CHF', amountMinor: amount, bankAccountId: b.acc(bank), counterpartyKind: 'supplier', counterpartyId: b.vend,
        allocations: [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: amount }], intent: 'post_payment', ...(foreign ? { fxRate: '0.9200' } : {}),
      });
      if (res.ok) payments.push(res.paymentId);
    } else if (act === 4 && own !== undefined) res = b.call('refund_supplier_prepayment', { supplierPrepaymentId: pre, amountMinor: part(own.freeMinor ?? own.openMinor), date: day(), bankAccountId: b.acc(bank), ...(foreign ? { fxRate: '0.9300' } : {}) });
    else if (act === 5 && own !== undefined) res = b.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre, amountMinor: part(own.freeMinor ?? own.openMinor), date: day(), ...choice() });
    else if (act === 6) {
      const draft = b.call('create_vendor_credit', { correctsBillId: bill, creditDate: day(), amountMinor: 1 + roll(9000), ...(bill === pres[1].bill ? { taxCode: 'VST-M' } : {}) });
      res = draft.ok ? b.call('post_vendor_credit', { vendorCreditId: draft.vendorCreditId }) : draft;
      if (res.ok) {
        notes.push(draft.vendorCreditId);
        if (open > 0) b.call('apply_vendor_credit', { vendorCreditId: draft.vendorCreditId, applications: [{ vendorBillId: bill, amountMinor: 1 + roll(open) }], date: day() });
      }
    } else if (act === 7 && uses.length > 0) {
      const use = uses[roll(uses.length)];
      res = roll(2) === 0 ? b.release(use.id, day()) : b.call('reverse_entry', { entryId: use.entryId, date: day() });
    } else if (act === 8 && notes.length > 0) res = b.call('void_vendor_credit', { vendorCreditId: notes[roll(notes.length)], date: day() });
    else if (act === 9) res = payments.length > 0 && roll(2) === 0 ? b.call('reverse_payment', { paymentId: payments[roll(payments.length)], intent: 'reverse_payment', date: day() }) : b.call('void_vendor_bill', { vendorBillId: bill, reason: 'Probe', date: day() });
    said.push([act, res.ok, res.error ?? '', res.field ?? '', res.reason ?? '']);
  }
  return { b, said };
}

const seen = new Map();
for (let block = 0; block < 6; block += 1) {
  test(`random sequences ${block * 8 + 1} to ${block * 8 + 8}: 1190, 2000 and the input VAT equal their lists on every day`, () => {
    for (let seed = block * 8 + 1; seed <= block * 8 + 8; seed += 1) {
      const { b, said } = play(seed);
      for (const [act, done] of said) if (done) seen.set(act, (seen.get(act) ?? 0) + 1);
      try {
        ties(b);
        vatTies(b);
        partsHold(b);
      } catch (e) {
        e.message = `${e.message}\nseed ${seed}: ${said.map((s) => s.join(' ')).join(' | ')}`;
        throw e;
      }
      if (process.env.SHOW) console.log(seed, said.map((s) => s.join(' ')).join(' | '));
    }
  });
}

test('the sequences did every kind of step at least three times', () => {
  const missing = [...Array(10).keys()].filter((act) => (seen.get(act) ?? 0) < 3);
  assert.deepEqual(missing, [], JSON.stringify([...seen]));
});
