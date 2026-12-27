// @ts-nocheck
/**
 * A47 (§5, N10): the figures beside the ledger that a set-off of an Anzahlung moves: project cost, budget and spend under
 * a kept input VAT and an exchange difference, the input VAT per supplier, the threshold of the acquisition tax, an
 * asset taken from a bill, an order's quantity, a freight voucher. Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { c, invoiceWorld, legs, ties } from '../support/prepayment-world.mjs';

const YEAR = { from: '2026-01-01', to: '2026-12-31' };
const worked = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const projectOf = (b) => b.must('project_create', { name: 'Werkstatt', contactId: b.cust }).project.id;
const costs = (b, projectId) => ({
  project: b.must('costing_project_pl', { projectId }).costMinor,
  budget: b.must('project_budget_actual', { projectId }).actualCostMinor,
  spend: b.must('vendor_spend', YEAR).netMinor,
});
const allAre = (net) => ({ project: net, budget: net, spend: net });

test('a kept input VAT lowers the cost by what it was, in every reader and in the books: 9 757.00', () => {
  const b = invoiceWorld();
  const project = projectOf(b);
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10000, { projectId: project, taxCode: 'none' });
  const used = worked(b.setOff(pre.id, final.bill, 3243, { inputVat: 'keep' }));
  assert.equal(b.net('6500'), c(9757));
  assert.deepEqual(costs(b, project), allAre(c(9757)));
  assert.deepEqual(b.must('dashboard_series', YEAR).topVendors.map((v) => v.amountMinor), [c(9757)]);
  assert.equal(b.must('vendor_spend', { ...YEAR, vendorId: b.vend }).vendors[0].grossMinor, c(10000), 'billed is what the supplier billed');
  worked(b.release(used.useId ?? used.applicationId));
  assert.deepEqual([b.net('6500'), costs(b, project)], [c(10000), allAre(c(10000))]);
  ties(b);
});

for (const [setting, cost] of [['cost', 9360], ['result', 9300]]) {
  test(`EUR 3 000 net at 0.95, the final bill at 0.93, the difference under ${setting}: the cost is ${cost}.00 everywhere`, () => {
    const b = invoiceWorld();
    b.must('settings_set', { key: 'bills.prepayment_fx_difference', value: setting });
    const project = projectOf(b);
    const pre = b.invoiced('2026-03-15', 3243, { currency: 'EUR', fxRate: '0.9500' });
    const final = b.final('2026-05-20', 10810, { projectId: project, currency: 'EUR', fxRate: '0.9300' });
    worked(b.setOff(pre.id, final.bill, 3243));
    assert.equal(b.net('6500'), c(cost));
    assert.deepEqual(costs(b, project), allAre(c(cost)));
    assert.deepEqual(b.must('dashboard_series', YEAR).topVendors.map((v) => v.amountMinor), [c(cost)]);
    ties(b);
  });
}

test('the input VAT per supplier is what stands on 1170 and 1171, after every use and after it was taken back', () => {
  const b = invoiceWorld();
  const agrees = (expected) => {
    const report = b.must('vendor_vorsteuer', YEAR);
    assert.deepEqual([report.vorsteuerMinor ?? report.totalMinor ?? report.taxMinor, b.vat()], [c(expected), c(expected)], JSON.stringify(report).slice(0, 600));
  };
  const pre = b.invoiced('2026-03-15', 3243);
  agrees(243);
  const final = b.final('2026-05-20', 10810);
  agrees(1053);
  const used = worked(b.setOff(pre.id, final.bill, 3243));
  agrees(810);
  worked(b.release(used.useId ?? used.applicationId, '2026-05-25'));
  agrees(1053);
  worked(b.setOff(pre.id, final.bill, 3243));
  const back = b.invoiced('2026-06-01', 1081);
  b.payBill('2026-06-02', back.bill, 1081);
  worked(b.call('refund_supplier_prepayment', { supplierPrepaymentId: back.id, amountMinor: c(1081), date: '2026-06-10', bankAccountId: b.acc('1020') }));
  agrees(810);
  const lost = b.invoiced('2026-07-01', 1081);
  b.payBill('2026-07-02', lost.bill, 1081);
  worked(b.call('write_off_supplier_prepayment', { supplierPrepaymentId: lost.id, amountMinor: c(1081), date: '2026-07-10', inputVat: 'give_back', reason: 'Lieferant erloschen' }));
  agrees(810);
});

test('the input VAT per supplier is in francs, and nothing under Saldo, with or without an Anzahlung', () => {
  const total = (b) => b.must('vendor_vorsteuer', YEAR).taxMinor;
  const euro = invoiceWorld();
  const pre = euro.invoiced('2026-03-15', 3243, { currency: 'EUR', fxRate: '0.9500' });
  assert.deepEqual([total(euro), euro.vat()], [23085, 23085]);
  const final = euro.final('2026-05-20', 10810, { currency: 'EUR', fxRate: '0.9300' });
  worked(euro.setOff(pre.id, final.bill, 3243));
  assert.equal(total(euro), euro.vat());
  const [code] = euro.must('vendor_vorsteuer', YEAR).vendors[0].codes;
  assert.deepEqual([code.taxCode, code.taxMinor], ['VST-M', euro.vat()]);
  assert.equal(code.baseMinor, 285000 + 930000 - 279000);
  const saldo = invoiceWorld();
  saldo.must('vat_configure', { registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' } });
  const first = saldo.invoiced('2026-03-15', 3243);
  const second = saldo.final('2026-05-20', 10810);
  worked(saldo.setOff(first.id, second.bill, 1081));
  const credit = saldo.must('create_vendor_credit', { correctsBillId: first.bill, creditDate: '2026-06-01', amountMinor: c(2162) });
  saldo.must('post_vendor_credit', { vendorCreditId: credit.vendorCreditId });
  assert.deepEqual([total(saldo), saldo.vat()], [0, 0]);
});

test('one payment with Skonto over two suppliers gives each its own, and two that were joined get it once', () => {
  const b = invoiceWorld();
  const second = b.must('create_contact', { partyRole: 'vendor', name: 'Zweitlieferant Muster AG', address: { country: 'CH' } }).contact.id;
  const one = b.final('2026-05-20', 1081);
  const two = b.final('2026-05-21', 2162, { vendorId: second, taxCode: 'VST-I' });
  const three = b.final('2026-05-22', 0, { vendorId: second, lines: [{ amountMinor: c(1081), taxCode: 'VST-M', accountId: b.acc('6500') }, { amountMinor: c(1026), taxCode: 'VST-M26', accountId: b.acc('6500') }] });
  const settle = (bill, open, skonto, vat) => ({ targetKind: 'vendor_bill', targetId: bill, amountMinor: c(open) - c(skonto) - vat, skontoMinor: c(skonto) });
  b.must('record_payment', {
    direction: 'outgoing', date: '2026-07-02', currency: 'CHF', bankAccountId: b.acc('1020'), intent: 'post_payment',
    amountMinor: c(1081 + 2162 + 2107) - c(20 + 60 + 40) - 162 - 486 - 214,
    allocations: [settle(one.bill, 1081, 20, 162), settle(two.bill, 2162, 60, 486), settle(three.bill, 2107, 40, 214)],
  });
  const report = (from) => Object.fromEntries(b.must('vendor_vorsteuer', { from, to: '2026-12-31' }).vendors.map((v) => [v.vendorId, Object.fromEntries(v.codes.map((x) => [x.taxCode, [x.baseMinor, x.taxMinor]]))]));
  assert.deepEqual(report('2026-07-01'), { [b.vend]: { 'VST-M': [-2000, -162] }, [second]: { 'VST-I': [-6000, -486], 'VST-M': [-2000, -162], 'VST-M26': [-2000, -52] } });
  assert.equal(b.must('vendor_vorsteuer', YEAR).taxMinor, b.vat());
  b.must('contacts_merge', { sourceId: second, targetId: b.vend });
  assert.deepEqual(report('2026-07-01'), { [b.vend]: { 'VST-I': [-6000, -486], 'VST-M': [-4000, -324], 'VST-M26': [-2000, -52] } });
  assert.equal(b.must('vendor_vorsteuer', YEAR).taxMinor, b.vat());
});

for (const [currency, bill, day] of [['CHF', {}, {}], ['EUR', { currency: 'EUR', fxRate: '0.9417' }, { fxRate: '0.9633' }]]) test(`one payment in ${currency} over suppliers says per supplier and code what one payment each says, and so does its reversal`, () => {
  const book = (together) => {
    const b = invoiceWorld();
    const other = b.must('create_contact', { partyRole: 'vendor', name: 'Zweitlieferant Muster AG', address: { country: 'CH' } }).contact.id;
    const line = (francs, taxCode) => ({ amountMinor: c(francs), taxCode, accountId: b.acc('6500') });
    // Net 1'000.00 taxed beside 10'000.00 without VAT; a bill dated after the payment; one whose code was corrected before the payment, dated after it.
    const mixed = b.final('2026-05-20', 0, { ...bill, lines: [line(1081, 'VST-M'), line(10000, 'none')] });
    const late = b.final('2026-08-20', 5405, { ...bill, vendorId: other });
    const moved = b.final('2026-05-22', 2162, { ...bill, vendorId: other, taxCode: 'VST-I' });
    b.must('correct_vendor_bill_vat', { vendorBillId: moved.bill, taxCode: 'VST-M', date: '2026-08-01', reason: 'falscher Code' });
    const allocations = [[mixed, 11081, 220, 162], [late, 5405, 100, 810], [moved, 2162, 60, 486]].map(([of, open, skonto, vat]) => ({ targetKind: 'vendor_bill', targetId: of.bill, amountMinor: c(open) - c(skonto) - vat, skontoMinor: c(skonto) }));
    const paid = [];
    for (const part of together ? [allocations] : allocations.map((a) => [a])) {
      const posted = b.must('record_payment', { direction: 'outgoing', date: '2026-07-02', currency, ...day, bankAccountId: b.acc('1020'), intent: 'post_payment', amountMinor: part.reduce((n, a) => n + a.amountMinor, 0), allocations: part });
      paid.push(posted.paymentId);
    }
    for (const paymentId of paid) b.must('reverse_payment', { paymentId, date: '2026-10-05', intent: 'reverse_payment' });
    // Corrected once the payment is reversed: both entries keep the code they booked.
    b.must('correct_vendor_bill_vat', { vendorBillId: late.bill, taxCode: 'VST-I', date: '2026-10-06', reason: 'Anlage' });
    const report = (from, to) => Object.fromEntries(b.must('vendor_vorsteuer', { from, to }).vendors.map((v) => [v.vendorId, Object.fromEntries(v.codes.map((x) => [x.taxCode, [x.baseMinor, x.taxMinor]]))]));
    assert.equal(b.must('vendor_vorsteuer', YEAR).taxMinor, b.vat());
    const said = () => ({ taken: report('2026-07-01', '2026-07-31'), back: report('2026-10-01', '2026-10-05'), year: report(YEAR.from, YEAR.to) });
    return { b, other, said };
  };
  const { b, other, said } = book(true);
  const joint = said();
  if (currency === 'CHF') {
    assert.deepEqual(joint.taken, { [b.vend]: { 'VST-M': [-2000, -162] }, [other]: { 'VST-M': [-16000, -1296] } });
    assert.deepEqual(joint.back, { [b.vend]: { 'VST-M': [2000, 162] }, [other]: { 'VST-M': [16000, 1296] } });
  }
  assert.deepEqual(joint, book(false).said());
  // The method recorded later for that year changes nothing about what was booked.
  b.must('vat_configure', { registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' } });
  assert.deepEqual(said(), joint);
  assert.equal(b.must('list_vendor_bills', { openAsOf: '2026-12-01' }).reconciliationDifferenceMinor, 0);
});

test('a set-off counts from its own day, and on the account the bill was moved to before', () => {
  const b = invoiceWorld();
  const project = projectOf(b);
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 7567, { projectId: project });
  b.must('reclassify_vendor_bill', { vendorBillId: final.bill, expenseAccountId: b.acc('6700'), reason: 'falsches Konto' });
  worked(b.setOff(pre.id, final.bill, 3243, { billShows: 'rest', date: '2026-06-10' }));
  assert.deepEqual([b.net('6500'), b.net('6700')], [0, c(10000)]);
  assert.deepEqual(costs(b, project), allAre(c(10000)));
  const on = (asOf) => b.must('costing_project_pl', { projectId: project, asOf }).costMinor;
  assert.deepEqual([on('2026-06-09'), on('2026-06-10')], [c(7000), c(10000)]);
});

test('input VAT claimed on 1171 is given back on 1171', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243, { taxCode: 'VST-I' });
  assert.deepEqual([b.net('1170'), b.net('1171')], [0, 24300]);
  const final = b.final('2026-05-20', 10810);
  const used = worked(b.setOff(pre.id, final.bill, 1081));
  assert.deepEqual(legs(b, used.entryId), ['2000 108100', '1190 -100000 VST-I -8100', '1171 -8100']);
  worked(b.setOff(pre.id, final.bill, 2162));
  assert.deepEqual([b.net('1170'), b.net('1171')], [81000, 0]);
  ties(b);
});

for (const [shows, billed] of [['full', 8000], ['rest', 2000]]) {
  test(`the threshold of the acquisition tax counts 8 000.00 once, the final bill showing ${shows}`, () => {
    const b = invoiceWorld();
    const abroad = b.must('create_contact', { partyRole: 'vendor', name: 'Studio Beispiel GmbH', country: 'DE', address: { country: 'DE' } }).contact.id;
    const pre = b.invoiced('2026-03-15', 6000, { vendorId: abroad, taxCode: 'none' });
    const total = () => {
      const r = b.must('bezug_threshold_status', { year: 2026 });
      return [r.totalRappen, r.openAdvancesRappen, r.exceeded];
    };
    assert.deepEqual(total(), [0, c(6000), false], 'named, not counted: no service yet');
    const final = b.final('2026-05-20', billed, { vendorId: abroad, taxCode: 'none' });
    worked(b.setOff(pre.id, final.bill, 6000, { billShows: shows }));
    assert.deepEqual(total(), [c(8000), 0, false]);
  });
}

test('a past year of the threshold stays as it was when its Anzahlung is set off a year later, and a goods order is named, never counted', () => {
  const b = invoiceWorld({ at: '2027-12-01' });
  const abroad = b.must('create_contact', { partyRole: 'vendor', name: 'Studio Beispiel GmbH', country: 'DE', address: { country: 'DE' } }).contact.id;
  const year = (y) => {
    const r = b.must('bezug_threshold_status', { year: y });
    return [r.totalRappen, r.exceeded, r.openAdvances.map((a) => [a.amountRappen, a.purchaseOrderId])];
  };
  const other = b.final('2026-02-01', 6000, { vendorId: abroad, taxCode: 'none' });
  assert.ok(other.bill);
  const pre = b.invoiced('2026-03-15', 6000, { vendorId: abroad, taxCode: 'none' });
  assert.deepEqual(year(2026), [c(6000), false, [[c(6000), null]]]);
  const final = b.final('2027-02-20', 3000, { vendorId: abroad, taxCode: 'none' });
  const used = worked(b.setOff(pre.id, final.bill, 6000, { billShows: 'rest' }));
  assert.deepEqual([year(2026), year(2027)], [[c(6000), false, []], [c(9000), false, []]]);
  worked(b.release(used.useId ?? used.applicationId));
  assert.deepEqual([year(2026), year(2027)], [[c(6000), false, [[c(6000), null]]], [c(3000), false, []]]);
  const { poId } = b.must('po_upsert', { supplierContactId: abroad, lines: [{ description: 'Maschine', qty: 1, unitPriceRappen: c(12000) }] });
  b.must('po_send', { poId });
  b.invoiced('2027-03-15', 12000, { vendorId: abroad, taxCode: 'none', purchaseOrderId: poId });
  assert.deepEqual(year(2027), [c(3000), false, [[c(12000), poId]]]);
});

for (const [currency, base, tax] of [['CHF', 100000, 8100], ['EUR', 94170, 7628]]) {
  test(`a bill in ${currency} corrected from VST-M to VST-I: the input VAT per supplier follows it, code by code`, () => {
    const b = invoiceWorld();
    const bill = b.final('2026-05-20', 1081, currency === 'EUR' ? { currency, fxRate: '0.9417' } : {});
    b.must('correct_vendor_bill_vat', { vendorBillId: bill.bill, taxCode: 'VST-I', date: '2026-07-05', reason: 'Investition' });
    const codes = (from, to) => Object.fromEntries((b.must('vendor_vorsteuer', { from, to }).vendors[0]?.codes ?? []).map((x) => [x.taxCode, [x.baseMinor, x.taxMinor]]));
    assert.deepEqual([b.net('1170'), b.net('1171')], [0, tax]);
    assert.deepEqual(codes('2026-01-01', '2026-12-31'), { 'VST-M': [0, 0], 'VST-I': [base, tax] });
    assert.deepEqual(codes('2026-07-01', '2026-09-30'), { 'VST-M': [-base, -tax], 'VST-I': [base, tax] });
  });
}

for (const [shows, billed, more, cost] of [['full', 10810, {}, 10000], ['rest', 7567, {}, 10000], ['full', 10000, { taxCode: 'none' }, 9757]]) {
  test(`an asset from a final bill of ${billed}.00 that shows ${shows}${more.taxCode === undefined ? '' : ', the input VAT kept'}: ${cost}.00, as on its account`, () => {
    const b = invoiceWorld();
    for (const [number, name, type] of [['1500', 'Maschinen', 'asset'], ['1510', 'Wertberichtigung Maschinen', 'asset'], ['6800', 'Abschreibungen', 'expense']]) b.call('create_account', { number, name, type });
    const categoryId = b.must('asset_category_create', { code: 'M', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: b.acc('1500'), glAccumDeprAccountId: b.acc('1510'), glDeprExpenseAccountId: b.acc('6800') }).category.id;
    const pre = b.invoiced('2026-03-15', 3243);
    const final = b.final('2026-05-20', billed, { expenseAccountId: b.acc('1500'), ...more });
    worked(b.setOff(pre.id, final.bill, 3243, { billShows: shows, ...(more.taxCode === undefined ? {} : { inputVat: 'keep' }) }));
    const offered = b.must('asset_bill_candidates');
    assert.ok(JSON.stringify(offered).includes(String(c(cost))), JSON.stringify(offered).slice(0, 600));
    const asset = b.must('asset_capitalise_from_bill', { billId: final.bill, categoryId, name: 'Fräse' }).asset;
    assert.deepEqual([asset.acquisitionCostRappen, b.net('1500')], [c(cost), c(cost)]);
    const stored = b.must('asset_get', { assetId: asset.id }).asset.inputTaxRappen;
    assert.equal(stored, more.taxCode === undefined ? c(810) : c(243), 'its input tax');
  });
}

test('an Anzahlungsrechnung uses up no quantity of an order and is no freight cost; the final bill is matched', () => {
  const b = invoiceWorld();
  const item = b.must('create_item', { name: 'Maschine', defaultUnitPriceMinor: 500 }).item.id;
  const loc = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  const { poId } = b.must('po_upsert', { supplierContactId: b.vend, lines: [{ itemId: item, qty: 10, unitPriceRappen: c(300) }] });
  b.must('po_send', { poId });
  const receipt = b.must('receipt_record', { poId, locationId: loc, lines: [{ poLineId: b.must('po_get', { poId }).lines[0].id, qty: 10 }] });
  const pre = b.invoiced('2026-03-15', 3243, { purchaseOrderId: poId });
  assert.ok(!JSON.stringify(b.must('match_three_way_exceptions')).includes(pre.bill), 'it waits for no match');
  const refusedMatch = b.call('match_three_way_create', { billId: pre.bill, poId });
  assert.deepEqual([refusedMatch.error, refusedMatch.reason], ['bill_not_matchable', 'an Anzahlungsrechnung']);
  const final = b.final('2026-05-20', 3243);
  worked(b.call('match_three_way_create', { billId: final.bill, poId }));
  const freight = b.call('landed_cost_voucher_create', {
    costLines: [{ componentType: 'freight', amountMinor: 45000, description: 'Fracht' }], targetGrLineIds: [b.db.prepare('SELECT id FROM goods_receipt_line').get().id],
    inventoryAccountId: b.acc('1200'), clearingAccountId: b.acc('2300'), sourceBillIds: [pre.bill],
  });
  assert.deepEqual([freight.error, freight.vendorBillId, freight.reason], ['invalid_reference', pre.bill, 'an Anzahlungsrechnung'], JSON.stringify([freight, receipt.ok]).slice(0, 500));
});

test("another company's legs and mark, stored first under the same ids, change nothing here", () => {
  const other = invoiceWorld();
  const theirs = other.invoiced('2026-03-15', 3243);
  const own = invoiceWorld({ beside: other });
  const project = projectOf(own);
  const pre = own.invoiced('2026-03-15', 3243);
  const final = own.final('2026-05-20', 7567, { projectId: project });
  const used = worked(own.setOff(pre.id, final.bill, 1081, { billShows: 'rest' }));
  const db = own.db;
  // Rows no verb would write: the ids of this company under the other one.
  db.pragma('foreign_keys = OFF');
  const useId = used.useId ?? used.applicationId;
  const copyAs = (table, key, id) => {
    const cols = db.pragma(`table_info(${table})`).map((x) => x.name);
    const row = db.prepare(`SELECT * FROM ${table} WHERE ${key} = ? LIMIT 1`).get(id);
    assert.ok(row, table);
    const planted = { ...row, workspace_id: other.workspaceId, ...(cols.includes('id') ? { id: `${row.id}_x` } : {}), ...(cols.includes('base_minor') ? { base_minor: 77777 } : {}) };
    db.prepare(`INSERT INTO ${table} (rowid, ${cols.join(', ')}) VALUES (-1, ${cols.map((x) => `@${x}`).join(', ')})`).run(planted);
  };
  copyAs('supplier_prepayment_leg', 'use_id', useId);
  const mark = db.prepare('SELECT * FROM vendor_bill_prepayment WHERE vendor_bill_id = ?').get(theirs.bill);
  db.prepare(`INSERT INTO vendor_bill_prepayment (${Object.keys(mark).join(', ')}) VALUES (${Object.keys(mark).map((k) => `@${k}`).join(', ')})`).run({ ...mark, vendor_bill_id: final.bill });
  assert.deepEqual(costs(own, project), allAre(c(8000)));
  const next = worked(own.setOff(pre.id, final.bill, 1081, { billShows: 'rest' }));
  assert.deepEqual(legs(own, next.entryId), legs(own, used.entryId));
  assert.equal(own.of(pre.id).openMinor, c(1081));
});

test('a reclassification that would follow the VAT box moves the cost and names the set-off that holds the code', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 10810);
  worked(b.setOff(pre.id, final.bill, 3243));
  const moved = b.must('reclassify_vendor_bill', { vendorBillId: final.bill, expenseAccountId: b.acc('1500'), vatBox: 'follow', reason: 'eine Maschine' }); // 6500 and 1500 are one Ziffer: the setting alone only names it
  assert.deepEqual([moved.vatCode?.followed, moved.vatCode?.refusal?.error], [false, 'prepayment_set_off'], JSON.stringify(moved.vatCode));
  assert.deepEqual([b.net('6500'), b.net('1500'), b.net('1171')], [0, c(10000), 0]);
  ties(b);
});

test('the cost account of a bill stays while a set-off booked on it stands', () => {
  const b = invoiceWorld();
  const pre = b.invoiced('2026-03-15', 3243);
  const final = b.final('2026-05-20', 7567);
  const used = worked(b.setOff(pre.id, final.bill, 3243, { billShows: 'rest' }));
  const move = () => b.call('reclassify_vendor_bill', { vendorBillId: final.bill, expenseAccountId: b.acc('6700'), reason: 'falsches Konto' });
  assert.equal(move().error, 'prepayment_set_off');
  assert.deepEqual([b.net('6500'), b.net('6700')], [c(10000), 0]);
  worked(b.release(used.applicationId));
  assert.equal(move().ok, true);
  ties(b);
});
