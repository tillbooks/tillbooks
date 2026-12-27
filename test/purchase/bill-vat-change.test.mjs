// D340 point 3 (bills-vat, A17 US-A17.32): the VAT printed on a supplier's bill is taken over when it is a few Rappen off.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billCounts, billRow, payablesBalance, seedRate } from './support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createVendorBill, getVendorBill, listVendorBills, postVendorBill, recordExpense, updateVendorBillDraft, voidVendorBill } from '../../dist/core/purchase/index.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { STATED_TAX } from '../../dist/core/vat/applyVat.js';
import { correctVendorBill, correctVendorBillVat, reclassifyVendorBill } from '../../dist/core/purchase/index.js';
import { createBankAccount, createPaymentBatch, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { createCostCenter } from '../../dist/core/accounts/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createVendorCredit, postVendorCredit, voidVendorCredit } from '../../dist/core/purchase/index.js';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
function world(max = 5) {
  const t = setup();
  if (max > 0) must(settingsSet(t.ctx, { key: 'bills.vat_change_max_rappen', value: max, idempotencyKey: 'max' }));
  return { ...t, vendorId: addVendor(t.ctx, 'Seilerei Morgentau GmbH') };
}
const input = (t, extra = {}) => billInput(t, t.vendorId, { vendorReference: 'SM-201', ...extra });
const view = (t, id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill;

test('0 by default: a printed VAT that differs is refused with the setting, the computed one is accepted', () => {
  const t = world(0);
  const before = billCounts(t.store, t.workspaceId);
  const r = createVendorBill(t.ctx, input(t, { taxAmountMinor: 8101 }));
  assert.equal(r.error, 'vat_change_too_large');
  assert.deepEqual([r.computedMinor, r.statedMinor, r.maxMinor, r.setting], [8100, 8101, 0, 'bills.vat_change_max_rappen']);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  must(createVendorBill(t.ctx, input(t, { taxAmountMinor: 8100 })));
});

test('gross entered: 2000 owes the total, 1170 the printed VAT, the cost the rest, and the return files the printed VAT', () => {
  const t = world();
  const r = must(recordExpense(t.ctx, input(t, { taxAmountMinor: 8103 })));
  const bill = view(t, r.vendorBillId);
  assert.deepEqual([bill.netMinor, bill.taxAmountMinor, bill.grossMinor, bill.taxStated], [99997, 8103, 108100, true]);
  assert.equal(payablesBalance(t.store, t.workspaceId), 108100);
  const line = t.store.db.prepare('SELECT debit_minor, tax_base_minor, tax_amount_minor FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').get(bill.entryId);
  assert.deepEqual(line, { debit_minor: 99997, tax_base_minor: 99997, tax_amount_minor: 8103 });
  assert.equal(listVendorBills(t.ctx).reconciled, true);
  const ret = must(computeVatReturn(t.ctx, { periodStart: '2026-07-01', periodEnd: '2026-09-30' }));
  assert.ok(JSON.stringify(ret).includes('8103'));
  // The storno takes back exactly what was booked.
  must(voidVendorBill(t.ctx, { vendorBillId: r.vendorBillId, reason: 'doppelt', idempotencyKey: 'v' }));
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(t.store.db.prepare('SELECT SUM(l.tax_amount_minor) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(t.workspaceId).n, 0);
});

test('net entered: the net stays and the total follows; the limit is exact on both sides', () => {
  const t = world();
  const net = (tax, key) => createVendorBill(t.ctx, input(t, { amountMinor: 100000, amountIsGross: false, taxAmountMinor: tax, vendorReference: key, idempotencyKey: key }));
  assert.deepEqual([view(t, must(net(8095, 'a')).vendorBillId).grossMinor, view(t, must(net(8105, 'b')).vendorBillId).grossMinor], [108095, 108105]);
  assert.equal(net(8106, 'c').error, 'vat_change_too_large');
  assert.equal(net(8094, 'd').error, 'vat_change_too_large');
  for (const bad of [-1, 0, 80.5, '8101', Number.MAX_SAFE_INTEGER]) assert.equal(net(bad, `x${bad}`).ok, false, String(bad));
});

test('only a deductible input code with a rate can carry it: not none, not Bezugsteuer, not the import tax, not Saldo', () => {
  const t = world();
  for (const code of ['none', 'BEZUG', 'IMPORT']) {
    assert.equal(createVendorBill(t.ctx, input(t, { taxCode: code, taxAmountMinor: 8101, idempotencyKey: code })).error, 'vat_change_not_possible', code);
  }
});

test('two lines with their own printed VAT, one of them split and one a discount, in euro', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-07-01' });
  const r = must(createVendorBill(t.ctx, input(t, {
    amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, currency: 'EUR',
    lines: [
      { text: 'Seil', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500'), taxAmountMinor: 8101 },
      { text: 'Haken', amountMinor: 54050, taxCode: 'VST-M', accountId: t.acc('4000') },
      { text: 'Rabatt', kind: 'discount', amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('6500'), taxAmountMinor: 809 },
    ],
  })));
  const post = must(postVendorBill(t.ctx, { vendorBillId: r.vendorBillId, idempotencyKey: 'p' }));
  assert.equal(post.ok, true);
  const row = billRow(t.store, t.workspaceId, r.vendorBillId);
  assert.deepEqual([row.tax_amount_minor, row.gross_minor], [8101 + 4050 - 809, 151340]);
  const legs = t.store.db.prepare("SELECT SUM(l.debit_minor - l.credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '1170'").get(row.entry_id);
  assert.equal(legs.n, 8101 + 4050 - 809);
  assert.equal(listVendorBills(t.ctx).reconciled, true);
  assert.equal(createVendorBill(t.ctx, input(t, { taxAmountMinor: 1, lines: [{ amountMinor: 100, taxCode: 'none', accountId: t.acc('6500') }], idempotencyKey: 'h' })).reason, 'bill_has_lines');
});

test('a draft keeps it through an edit of the words, drops it when the amount or the code moves, and null takes it off', () => {
  const t = world();
  const id = must(createVendorBill(t.ctx, input(t, { taxAmountMinor: 8101 }))).vendorBillId;
  const edit = (patch, key) => must(updateVendorBillDraft(t.ctx, { vendorBillId: id, ...patch, idempotencyKey: key })).vendorBill.taxAmountMinor;
  assert.equal(edit({ note: 'geprüft' }, 'a'), 8101);
  assert.equal(edit({ amountMinor: 108100, taxCode: 'VST-M', note: 'x' }, 'b'), 8101);
  assert.equal(edit({ amountMinor: 216200 }, 'c'), 16200);
  assert.equal(edit({ taxAmountMinor: 16201 }, 'd'), 16201);
  assert.equal(edit({ taxAmountMinor: null }, 'e'), 16200);
  assert.equal(view(t, id).taxStated, undefined);
});

test('the limit is asked again at posting', () => {
  const t = world();
  const id = must(createVendorBill(t.ctx, input(t, { taxAmountMinor: 8103 }))).vendorBillId;
  must(settingsSet(t.ctx, { key: 'bills.vat_change_max_rappen', value: 2, idempotencyKey: 'less' }));
  const before = billCounts(t.store, t.workspaceId);
  assert.equal(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'p' }).error, 'vat_change_too_large');
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
});

test('no journal entry of a caller can state a tax: the mark is no field a payload can carry', () => {
  const t = world(100);
  const lines = [
    { account: t.acc('6500'), debit: 99997, taxCode: 'VST-M', taxBase: 99997, taxAmount: 8103, statedTax: true, 'till.statedTax': true },
    { account: t.acc('1170'), debit: 8103 },
    { account: t.acc('1020'), credit: 108100 },
  ];
  const r = postEntry(t.ctx, { date: '2026-07-01', source: 'manual', description: 'x', lines, idempotencyKey: 'j' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'vat_trace_unreconciled', JSON.stringify(r));
});

// --- the critic of 23.12.2026 on fd3b336f1 ---------------------------------------------------------------------------

test('critic B2: a draft with or without lines drops the printed VAT when the reading, the code, the currency or the rate of its day moves, and keeps it otherwise', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2020-01-01' });
  const figures = (id) => { const b = view(t, id); return [b.netMinor, b.taxAmountMinor, b.grossMinor]; };
  for (const lined of [false, true]) {
    const draft = (key) => must(createVendorBill(t.ctx, input(t, {
      idempotencyKey: key, vendorReference: key, confirmDuplicate: true,
      ...(lined ? { amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [{ amountMinor: 500, taxCode: 'VST-M', accountId: t.acc('6500'), taxAmountMinor: 38 }] } : { amountMinor: 500, taxAmountMinor: 38 }),
    }))).vendorBillId;
    const after = (key, patch) => { const id = draft(`${lined}-${key}`); must(updateVendorBillDraft(t.ctx, { vendorBillId: id, confirmDuplicate: true, ...patch, idempotencyKey: `${lined}-${key}-u` })); return figures(id); };
    assert.deepEqual(after('note', { note: 'geprüft' }), [462, 38, 500]);
    assert.deepEqual(after('net', { amountIsGross: false }), [500, 41, 541], 'read as net, nothing of the old figure is left');
    assert.deepEqual(after('eur', { currency: 'EUR' }), [463, 37, 500]);
    assert.deepEqual(after('2023', { supplyDate: '2023-06-30' }), [464, 36, 500], '7.7 % then');
    assert.deepEqual(after('b2023', { billDate: '2023-06-30', dueDate: '2023-07-30' }), [462, 38, 500], 'the draft keeps its supply date, so its rate');
    assert.deepEqual(after('june', { supplyDate: '2026-06-30' }), [462, 38, 500], 'the same rate keeps it');
    if (!lined) assert.deepEqual(after('code', { taxCode: 'VST-I' }), [463, 37, 500]);
    const id = draft(`${lined}-post`);
    must(updateVendorBillDraft(t.ctx, { vendorBillId: id, amountIsGross: false, idempotencyKey: `${lined}-post-u` }));
    const before = payablesBalance(t.store, t.workspaceId);
    must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `${lined}-p` }));
    assert.equal(payablesBalance(t.store, t.workspaceId) - before, 541);
  }
});

test('critic B3: the code of a booked bill with a printed VAT can be corrected, gross and net, up and down', () => {
  const t = world();
  const tax = () => t.store.db.prepare("SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number IN ('1170', '1171')").get(t.workspaceId).n;
  let k = 0;
  for (const stated of [8101, 8099, 8103]) {
    for (const gross of [true, false]) {
      for (const [code, left] of [['VST-I', null], ['none', 0]]) {
        const key = `c${(k += 1)}`;
        const before = tax();
        const id = must(recordExpense(t.ctx, input(t, { amountMinor: gross ? 108100 : 100000, amountIsGross: gross, taxAmountMinor: stated, vendorReference: key, idempotencyKey: key }))).vendorBillId;
        assert.equal(tax() - before, stated);
        const owed = payablesBalance(t.store, t.workspaceId);
        must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: code, idempotencyKey: `${key}-v` }));
        const total = view(t, id).grossMinor;
        assert.equal(tax() - before, left ?? Math.round((total * 81) / 1081), `${key} ${code}`);
        assert.equal(payablesBalance(t.store, t.workspaceId), owed, 'the supplier is owed the same');
        must(voidVendorBill(t.ctx, { vendorBillId: id, reason: 'x', idempotencyKey: `${key}-x` }));
        assert.equal(tax(), before, 'and a void leaves nothing');
      }
    }
  }
});

test('critic B1: a moved account keeps the printed VAT in the corrected copy, a corrected code drops it, the total stays', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: 'fix' }));
  const figures = (id) => { const b = view(t, id); return [b.netMinor, b.taxAmountMinor, b.grossMinor]; };
  let k = 0;
  for (const lined of [false, true]) {
    for (const gross of [true, false]) {
      const make = () => {
        const key = `d${(k += 1)}`;
        const amount = gross ? 108100 : 100000;
        return must(recordExpense(t.ctx, input(t, { amountIsGross: gross, vendorReference: key, idempotencyKey: key,
          ...(lined ? { amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [{ amountMinor: amount, taxCode: 'VST-M', accountId: t.acc('6500'), taxAmountMinor: 8103 }] } : { amountMinor: amount, taxAmountMinor: 8103 }) }))).vendorBillId;
      };
      const booked = gross ? [99997, 8103, 108100] : [100000, 8103, 108103];
      const copyOf = (id) => must(correctVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `${id}-c` }));
      const plain = copyOf(make());
      assert.deepEqual(figures(plain.vendorBillId), booked);
      const moved = make();
      must(reclassifyVendorBill(t.ctx, { vendorBillId: moved, expenseAccountId: t.acc('6000'), idempotencyKey: `${moved}-r` }));
      const copy = copyOf(moved);
      assert.deepEqual(figures(copy.vendorBillId), booked, `lined ${lined}, gross ${gross}`);
      assert.equal(copy.notCarried, undefined);
      const recoded = make();
      must(correctVendorBillVat(t.ctx, { vendorBillId: recoded, taxCode: 'none', idempotencyKey: `${recoded}-v` }));
      assert.deepEqual(figures(copyOf(recoded).vendorBillId), [booked[2], 0, booked[2]]);
    }
  }
});

test('critic L2: at the engine\'s own limit an accepted draft posts, on both sides; a mark beyond it is refused at the gate', () => {
  const t = world(100);
  for (const [i, tax] of [8200, 8000].entries()) {
    for (const gross of [true, false]) must(recordExpense(t.ctx, input(t, { amountMinor: gross ? 108100 : 100000, amountIsGross: gross, taxAmountMinor: tax, vendorReference: `l${i}${gross}`, idempotencyKey: `l${i}${gross}` })));
  }
  const entry = (tax) => postEntry(t.ctx, { date: '2026-07-01', source: 'manual', description: 'x', idempotencyKey: `g${tax}`, lines: [
    { account: t.acc('6500'), debit: 108100 - tax, taxCode: 'VST-M', taxBase: 108100 - tax, taxAmount: tax, [STATED_TAX]: true },
    { account: t.acc('1170'), debit: tax },
    { account: t.acc('1020'), credit: 108100 },
  ] });
  assert.equal(entry(8200).ok, true);
  assert.equal(entry(8300).error, 'vat_trace_unreconciled');
});

test('critic, mutations: nothing left of the net, zero, and the Saldo method refuse a printed VAT', () => {
  const t = world(100);
  assert.equal(createVendorBill(t.ctx, input(t, { amountMinor: 60, taxAmountMinor: 60, idempotencyKey: 'n' })).error, 'vat_change_too_large');
  assert.equal(createVendorBill(t.ctx, input(t, { amountMinor: 60, taxAmountMinor: 0, idempotencyKey: 'z' })).ok, false);
  must(configureVat(t.ctx, { method: 'saldo', timing: 'ist', registered: true, saldoRates: [{ rateBp: 620 }], idempotencyKey: 'saldo' }));
  assert.equal(createVendorBill(t.ctx, input(t, { taxAmountMinor: 8101, idempotencyKey: 's' })).error, 'vat_change_not_possible');
});

test('ERP error 18: a bill of several lines on one VAT code takes another code, every account and cost centre keeps its share', () => {
  const t = world();
  const cc = must(createCostCenter(t.ctx, { code: 'WERK', name: 'Werkstatt', idempotencyKey: 'cc' })).costCenterId;
  const id = must(recordExpense(t.ctx, input(t, { amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [
    { text: 'Seil', amountMinor: 60007, taxCode: 'VST-M', accountId: t.acc('6500'), costCenterId: cc },
    { text: 'Haken', amountMinor: 30003, taxCode: 'VST-M', accountId: t.acc('4000') },
    { text: 'Öse', amountMinor: 333, taxCode: 'VST-M', accountId: t.acc('4000') },
    { text: 'Rabatt', kind: 'discount', amountMinor: 5001, taxCode: 'VST-M', accountId: t.acc('6500') },
  ] }))).vendorBillId;
  const total = 60007 + 30003 + 333 - 5001;
  const cost = () => t.store.db.prepare("SELECT a.number AS n, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS m FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number IN ('1170', '1171', '4000', '6500') GROUP BY a.number, l.cost_center_id HAVING m <> 0 ORDER BY a.number, cc").all(t.workspaceId);
  const taxNew = Math.round((total * 26) / 1026);
  must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'VST-M26', idempotencyKey: 'v1' }));
  const after = cost();
  assert.deepEqual(after.map((r) => [r.n, r.cc !== null]), [['1170', false], ['4000', false], ['6500', false], ['6500', true]]);
  assert.equal(after[0].m, taxNew);
  assert.equal(after.slice(1).reduce((n, r) => n + r.m, 0), total - taxNew);
  for (const [i, gross] of [30336, -5001, 60007].entries()) assert.ok(Math.abs(after[i + 1].m - gross / 1.026) <= 2, JSON.stringify(after[i + 1]));
  assert.equal(payablesBalance(t.store, t.workspaceId), total);
  // Twice, back to the first code, and then a copy with that code on every line.
  must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'none', idempotencyKey: 'v2' }));
  assert.equal(cost().reduce((n, r) => n + r.m, 0), total);
  must(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: 'fix' }));
  const copy = must(correctVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'c' }));
  assert.deepEqual(cost(), [], 'the storno leaves nothing');
  const b = view(t, copy.vendorBillId);
  assert.deepEqual([b.netMinor, b.taxAmountMinor, b.grossMinor, copy.notCarried], [total, 0, total, undefined]);
  // Two codes: which line is meant is not said.
  const mixed = must(recordExpense(t.ctx, input(t, { vendorReference: 'MX', idempotencyKey: 'mx', amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [
    { amountMinor: 1000, taxCode: 'VST-M', accountId: t.acc('6500') }, { amountMinor: 1000, taxCode: 'none', accountId: t.acc('6500') }] }))).vendorBillId;
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: mixed, taxCode: 'none', idempotencyKey: 'v3' }).reason, 'bill_with_lines');
});

const several = (t, code, ref, extra = {}) => must(recordExpense(t.ctx, input(t, { vendorReference: ref, idempotencyKey: ref, amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, lines: [
  { text: 'Seil', amountMinor: 108100, taxCode: code, accountId: t.acc('6500') }, { text: 'Haken', amountMinor: 108100, taxCode: code, accountId: t.acc('4000') }], ...extra }))).vendorBillId;
const ziffern = (t, from = '2026-07-01', to = '2026-09-30') => {
  const r = must(computeVatReturn(t.ctx, { periodStart: from, periodEnd: to }));
  return Object.fromEntries(['400', '405'].map((z) => [z, r.lines.find((l) => l.code === z)?.taxMinor ?? 0]));
};
const on = (t, number) => t.store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS m FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted'").get(t.workspaceId, number).m;

test('between Ziffer 400 and 405 a bill of several lines is refused, also on one account, and nothing is written', () => {
  const t = world();
  const id = several(t, 'VST-M', 'Z-1');
  const asset = several(t, 'VST-I', 'Z-2');
  const together = must(recordExpense(t.ctx, input(t, { vendorReference: 'Z-3', idempotencyKey: 'Z-3', amountMinor: undefined, taxCode: undefined, expenseAccountId: undefined, lines: [
    { amountMinor: 5405, taxCode: 'VST-M', accountId: t.acc('6500') }, { amountMinor: 5405, taxCode: 'VST-M', accountId: t.acc('6500') }] }))).vendorBillId;
  const before = billCounts(t.store, t.workspaceId);
  for (const [bill, code] of [[id, 'VST-I'], [asset, 'VST-M'], [together, 'VST-I']]) {
    const r = correctVendorBillVat(t.ctx, { vendorBillId: bill, taxCode: code, idempotencyKey: `${bill}-${code}` });
    assert.deepEqual([r.error, r.reason], ['unsupported', 'between_400_and_405'], JSON.stringify(r));
  }
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  // Another rate of the same Ziffer, and none at all, stay possible.
  must(correctVendorBillVat(t.ctx, { vendorBillId: asset, taxCode: 'none', idempotencyKey: 'z-none' }));
  assert.equal(on(t, '1171'), 0);
});

test('one line shared by two cost centres still changes between Ziffer 400 and 405, and each keeps its half', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'split' }));
  const [a, b] = ['WERK', 'BURO'].map((code) => must(createCostCenter(t.ctx, { code, name: code, idempotencyKey: code })).costCenterId);
  const id = must(recordExpense(t.ctx, input(t, { vendorReference: 'S-1', idempotencyKey: 'S-1', amountMinor: undefined, taxCode: undefined, expenseAccountId: undefined, lines: [
    { amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500'), splits: [{ costCenterId: a, percent: 50 }, { costCenterId: b, percent: 50 }] }] }))).vendorBillId;
  must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'VST-I', idempotencyKey: 's-i' }));
  assert.deepEqual([on(t, '1170'), on(t, '1171'), on(t, '6500')], [0, 8100, 100000]);
});

test('an Einfuhrsteuer code carries no cost: a bill of several lines takes none and leaves none, and nothing is written', () => {
  const t = world();
  const id = several(t, 'VST-M', 'I-1');
  const customs = several(t, 'IMPORT', 'I-2');
  const before = billCounts(t.store, t.workspaceId);
  for (const [bill, code] of [[id, 'IMPORT'], [customs, 'VST-M'], [customs, 'none']]) {
    const r = correctVendorBillVat(t.ctx, { vendorBillId: bill, taxCode: code, idempotencyKey: `${bill}-${code}` });
    assert.deepEqual([r.error, r.reason], ['unsupported', 'bill_with_lines'], JSON.stringify(r));
  }
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
});

test('a Skonto or a credit note at the old code goes first: refused by its id, free again once it is taken back', () => {
  const t = world();
  const id = several(t, 'VST-M', 'S-1');
  const cash = 216200 - 4324;
  const pay = must(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-10', amountMinor: cash, bankAccountId: t.bankId, allocations: [{ vendorBillId: id, amountMinor: cash, skontoMinor: 4000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 's-p' }));
  const go = (key) => correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'none', idempotencyKey: key });
  assert.deepEqual([go('s-1').error, go('s-1').paymentId], ['old_code_in_use', pay.paymentId]);
  must(reversePayment(t.ctx, { paymentId: pay.paymentId, date: '2026-07-11', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 's-r' }));
  must(go('s-2'));
  assert.deepEqual([on(t, '1170'), ziffern(t)], [0, { 400: 0, 405: 0 }]);
  const other = several(t, 'VST-M', 'S-2');
  const credit = must(createVendorCredit(t.ctx, { correctsBillId: other, creditDate: '2026-07-12', lines: [{ amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('4000') }], idempotencyKey: 's-c' }));
  must(postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 's-cp' }));
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: other, taxCode: 'none', idempotencyKey: 's-3' }).vendorCreditId, credit.vendorCreditId);
  // A draft is posted at its own code later, so it stands in the way too; another company's credit does not.
  const third = several(t, 'VST-M', 'S-3');
  const draft = must(createVendorCredit(t.ctx, { correctsBillId: third, creditDate: '2026-07-12', lines: [{ amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('4000') }], idempotencyKey: 's-d' }));
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: third, taxCode: 'none', idempotencyKey: 's-4' }).vendorCreditId, draft.vendorCreditId);
  must(voidVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 's-v' }));
  must(correctVendorBillVat(t.ctx, { vendorBillId: third, taxCode: 'none', idempotencyKey: 's-5' }));
});

test('one key corrects each bill once: a replay answers and writes nothing, a second bill under it is its own act', () => {
  const t = world();
  const [a, b] = ['K-1', 'K-2'].map((ref) => several(t, 'VST-M', ref));
  const go = (id) => must(correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'VST-M26', idempotencyKey: 'same' }));
  const first = go(a);
  const counts = billCounts(t.store, t.workspaceId);
  assert.deepEqual(go(a), first);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts);
  assert.notEqual(go(b).entryId, first.entryId);
  assert.equal(view(t, b).taxCode, 'VST-M26');
  // The same for the storno with its copy.
  must(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: 'fix' }));
  const undo = (id) => must(correctVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'same' }));
  const copy = undo(a);
  const after = billCounts(t.store, t.workspaceId);
  assert.deepEqual([undo(a), billCounts(t.store, t.workspaceId)], [copy, after]);
  assert.notEqual(undo(b).vendorBillId, copy.vendorBillId);
});

test('a payment run that already plans a Skonto goes first: refused by the id of the run, and nothing is written', () => {
  const t = world();
  const id = must(recordExpense(t.ctx, input(t))).vendorBillId;
  must(setCreditorBankProfile(t.ctx, { vendorId: t.vendorId, iban: 'CH5604835012345678009', idempotencyKey: 'run-profile' }));
  const bank = must(createBankAccount(t.ctx, { name: 'Geschäftskonto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'run-bank' }));
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: bank.bankAccountId, items: [{ vendorBillId: id, skontoMinor: 2000 }], executionDate: '2026-07-20', idempotencyKey: 'run' }));
  const before = billCounts(t.store, t.workspaceId);
  const r = correctVendorBillVat(t.ctx, { vendorBillId: id, taxCode: 'VST-I', idempotencyKey: 'run-code' });
  assert.deepEqual([r.error, r.batchId], ['old_code_in_use', run.batchId], JSON.stringify(r));
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
});
