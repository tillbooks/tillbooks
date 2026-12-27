/** Critic of 3422db47f0. Red on that commit. Copy into test/vat/ to run. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as B from './reductions-line-world.mjs';
import { world, must } from './paid-world.mjs';
import { createDocument, transitionDocument, createCreditNote } from '../../dist/core/sales/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { returnHashOf } from '../../dist/core/checklists/hash.js';

/** 20 pieces at 0.07 (8.1 %) credited one by one, then the 100.00 (2.6 %) line: the last credit carries a pure-tax pair on 0.01. */
for (const [cur, rate, units, want] of [
  ['USD', '0.80', 20, { 303: 7, 313: -208 }],
  ['GBP', '1.12', 30, { 303: 15, 313: -291 }],
]) {
  test(`F1 (green on develop): the closing credit in ${cur} at ${rate} stands as 2200 booked it`, () => {
    const t = B.book();
    let q = 0;
    B.must(recordExchangeRate(t.ctx, { baseCurrency: cur, rate, asOf: '2026-07-01', source: 'manual', method: 'daily', provenance: 'T', idempotencyKey: 'fx' }), 'fx');
    const ctx = t.on('2026-07-02');
    const made = B.must(createDocument(ctx, { type: 'invoice', contactId: t.customerId, currency: cur, lines: [{ description: 'Muster A', quantityMilli: units * 1000, unitPriceMinor: 7, taxCode: 'UST81' }, { description: 'Muster B', unitPriceMinor: 10_000, taxCode: 'UST26' }], idempotencyKey: 'i' }), 'c');
    const inv = B.must(transitionDocument(ctx, { documentId: made.document.id, to: 'issued', idempotencyKey: 'x' }), 'issue').document;
    const credit = (day, position) => {
      const c = t.on(day);
      const d = B.must(createCreditNote(c, { fromInvoiceId: inv.id, mode: 'partial', lines: [{ position, quantityMilli: 1000 }], idempotencyKey: `c${(q += 1)}` }), 'cn');
      B.must(transitionDocument(c, { documentId: d.document.id, to: 'issued', idempotencyKey: `y${q}` }), 'cn issue');
    };
    for (let i = 0; i < units; i += 1) credit('2026-07-10', 1);
    credit('2026-10-05', 2);
    const legs = t.ctx.store.db.prepare("SELECT l.base_credit_minor - l.base_debit_minor AS m FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id WHERE a.number = '2200' AND e.date = '2026-10-05' ORDER BY m").all().map((r) => r.m);
    assert.deepEqual(legs, [want[313], want[303]], 'the two legs on 2200');
    const r = B.must(computeVatReturn(t.ctx, B.Q4), 'return');
    assert.deepEqual(Object.fromEntries(r.lines.filter((l) => ['303', '313'].includes(l.code)).map((l) => [l.code, l.taxMinor])), want);
  });
}

const q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

test('F2 (green on develop): a cost moved to another account inside one Ziffer changes no figure, so the bound hash stays', () => {
  const w = world({ at: '2026-06-20T09:00:00.000Z' });
  w.book('2026-05-10', [['4400', 100_000, 'VST-M'], ['1170', 8_100], ['1020', -108_100]]);
  w.book('2026-05-20', [['6500', 20_000, 'VST-M'], ['4400', -20_000, 'VST-M']]);
  const r = must(w.call('vat_return', q2));
  const z = r.lines.find((l) => l.code === '400');
  assert.deepEqual([z.baseMinor, z.taxMinor], [100_000, 8_100]);
  // What the parent commit 1bc098f79a returned: the same payload with the first booking alone behind 400.
  const parent = { ...r, lines: r.lines.map((l) => (l.code === '400' ? { ...l, entryIds: l.entryIds.slice(0, 1) } : l)) };
  assert.equal(returnHashOf(r), returnHashOf(parent));
});

test('F3 (red on develop too): a small bill in francs moves like a large one', () => {
  const w = world({ at: '2026-06-20T09:00:00.000Z' });
  const vendorId = must(w.call('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', idempotencyKey: 'v' })).contact.id;
  const { vendorBillId } = must(w.call('record_expense', { vendorId, billDate: '2026-05-10', dueDate: '2026-06-09', amountMinor: 14, amountIsGross: true, expenseAccountId: w.acc('4400'), description: 'Schraube', taxCode: 'VST-M', idempotencyKey: 'b' }));
  must(w.call('correct_vendor_bill_vat', { vendorBillId, taxCode: 'VST-I', reason: 'falscher Code', idempotencyKey: 'k' }));
  const on = Object.fromEntries(must(w.call('vat_return', q2)).lines.filter((l) => ['400', '405'].includes(l.code)).map((l) => [l.code, [l.baseMinor, l.taxMinor]]));
  assert.deepEqual(on, { 400: [0, 0], 405: [13, 1] });
});
