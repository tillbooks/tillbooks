/**
 * an-acq-vat, defect of 23.12.2026: an asset capitalised from a bill stores the input tax of its OWN line, never the
 * whole bill's. The figure feeds the Zeitwert (`asset_input_tax_zeitwert`). Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { setup, addVendor, seedRate, secondWorkspace } from '../purchase/support.mjs';
import { recordExpense, correctVendorBillVat, reclassifyVendorBill } from '../../dist/core/purchase/index.js';
import { createProject } from '../../dist/core/projects/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { billInputTaxShare } from '../../dist/core/assets/billSeam.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import {
  createAssetCategory,
  createAsset,
  getAsset,
  updateAsset,
  assetAcquire,
  assetAddCapitalisation,
  assetBillCandidates,
  assetCapitaliseFromBill,
  assetDraftsFromBills,
  assetInputTaxZeitwert,
  assetReconciliationReport,
} from '../../dist/core/assets/index.js';

function world(opts) {
  const t = setup(opts);
  const vendor = addVendor(t.ctx, 'Erfundene Gastrotechnik AG', 'v-share');
  let n = 0;
  const category = (account = '1500') => {
    n += 1;
    const r = createAssetCategory(t.ctx, {
      code: `C-${n}`, name: `Gruppe ${n}`, depreciationMethod: 'straight_line', usefulLifeMonths: 60,
      glAssetAccountId: t.acc(account), glAccumDeprAccountId: t.acc(account === '1500' ? '1509' : '1519'), glDeprExpenseAccountId: t.acc('6800'), idempotencyKey: `c-${n}`,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.category.id;
  };
  const bill = (lines, over = {}) => {
    n += 1;
    const r = recordExpense(t.ctx, {
      vendorId: vendor, billDate: '2026-07-01', vendorReference: `SYN-${n}`, amountIsGross: false, idempotencyKey: `b-${n}`,
      ...(lines === null ? {} : { lines: lines.map(([account, amountMinor, taxCode, extra]) => ({ accountId: t.acc(account), amountMinor, taxCode, ...extra })) }),
      ...over,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.vendorBillId;
  };
  const capitalise = (billId, categoryId, amountRappen) => {
    n += 1;
    const r = assetCapitaliseFromBill(t.ctx, { billId, categoryId, name: `Anlage ${n}`, ...(amountRappen !== undefined ? { amountRappen } : {}), idempotencyKey: `cap-${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return getAsset(t.ctx, { assetId: r.asset.id }).asset;
  };
  const tax = (...args) => capitalise(...args).inputTaxRappen ?? null;
  return { t, vendor, category, bill, capitalise, tax };
}

/** The reported case: a machine 2'520.00 on 1500 (tax 204.12) beside grinders 3'780.00 on 4200 (tax 306.18). */
const MACHINE_AND_GRINDERS = [['1500', 252_000, 'VST-I'], ['4200', 378_000, 'VST-M']];

test('the machine takes the tax of its own line, not the 510.30 of the whole bill, and the Zeitwert follows', () => {
  const w = world();
  const asset = w.capitalise(w.bill(MACHINE_AND_GRINDERS), w.category());
  assert.equal(asset.acquisitionCostRappen, 252_000);
  assert.equal(asset.inputTaxRappen, 20_412);
  assert.equal(settingsSet(w.t.ctx, { key: 'assets.input_tax_tracking', value: true, idempotencyKey: 'track' }).ok, true);
  const z = assetInputTaxZeitwert(w.t.ctx, { asOfDate: '2027-07-01', assetId: asset.id });
  assert.equal(z.totalZeitwertInputTaxRappen, 16_330, 'four fifths of 204.12');
});

test('two assets from one line share its tax, and the odd Rappen is neither lost nor doubled', () => {
  const w = world();
  const cat = w.category();
  const half = w.bill(MACHINE_AND_GRINDERS);
  assert.deepEqual([w.tax(half, cat, 126_000), w.tax(half, cat)], [10_206, 10_206]);
  const odd = w.bill([['1500', 100_003, 'VST-I'], ['4200', 50_000, 'VST-M']]); // 81.00 of tax
  const shares = [w.tax(odd, cat, 33_334), w.tax(odd, cat, 33_334), w.tax(odd, cat)];
  assert.equal(shares.reduce((a, b) => a + b, 0), 8_100);
  for (const s of shares) assert.ok(Math.abs(s - 2_700) <= 1, String(shares));
});

test('several asset lines: an asset that costs exactly one line takes that line\'s tax, whatever the order', () => {
  const lines = [['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26'], ['1500', 20_000, 'none'], ['4200', 70_000, 'VST-M']];
  const w = world();
  const cat = w.category();
  const one = w.bill(lines);
  assert.deepEqual([w.tax(one, cat, 100_000), w.tax(one, cat, 50_000), w.tax(one, cat, 20_000)], [8_100, 1_300, null]);
  const two = w.bill(lines);
  assert.deepEqual([w.tax(two, cat, 20_000), w.tax(two, cat, 50_000), w.tax(two, cat)], [null, 1_300, 8_100]);
  assert.equal(w.tax(w.bill(lines), cat), 9_400, 'one asset for all three lines');
});

test('several asset lines: an amount that is no line, or two lines alike at two rates, takes a share by cost; the sum stays', () => {
  const w = world();
  const cat = w.category();
  const mixed = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26']]);
  assert.deepEqual([w.tax(mixed, cat, 75_000), w.tax(mixed, cat)], [4_700, 4_700]);
  const alike = w.bill([['1500', 100_000, 'VST-I'], ['1500', 100_000, 'VST-M26']]);
  assert.deepEqual([w.tax(alike, cat, 100_000), w.tax(alike, cat)], [5_350, 5_350]);
});

test('two asset accounts on one bill each keep their own tax', () => {
  const w = world();
  const bill = w.bill([['1500', 100_000, 'VST-I'], ['1510', 50_000, 'VST-M26'], ['6500', 30_000, 'VST-M']]);
  assert.deepEqual([w.tax(bill, w.category('1500')), w.tax(bill, w.category('1510'))], [8_100, 1_300]);
});

test('an asset line without MWST takes none of the other lines\' tax', () => {
  const w = world();
  assert.equal(w.tax(w.bill([['1500', 100_000, 'none'], ['4200', 50_000, 'VST-M']]), w.category()), null);
});

test('an Einfuhrsteuer line that names the asset account belongs to the asset, though it books on 1170', () => {
  const w = world();
  const cat = w.category();
  const bill = w.bill([['1500', 100_000, 'none'], ['1500', 8_100, 'IMPORT'], ['4200', 50_000, 'VST-M']]);
  assert.deepEqual([w.tax(bill, cat, 50_000), w.tax(bill, cat)], [4_050, 4_050]);
  const two = w.bill([['1500', 100_000, 'none'], ['1500', 8_100, 'IMPORT'], ['1500', 50_000, 'VST-M26']]);
  assert.deepEqual([w.tax(two, cat, 100_000), w.tax(two, cat)], [8_100, 1_300], 'the tax joins the imported goods, not the taxed line');
});

test('a discount on the asset account lowers its tax; one on another account does not', () => {
  const w = world();
  const cat = w.category();
  const own = w.bill([['1500', 100_000, 'VST-I'], ['1500', 10_000, 'VST-I', { kind: 'discount' }], ['4200', 50_000, 'VST-M']]);
  const a = w.capitalise(own, cat);
  assert.deepEqual([a.acquisitionCostRappen, a.inputTaxRappen], [90_000, 7_290]);
  const other = w.bill([['1500', 100_000, 'VST-I'], ['4200', 50_000, 'VST-M'], ['4200', 10_000, 'VST-M', { kind: 'discount' }]]);
  assert.equal(w.tax(other, cat), 8_100);
});

test('a line split over cost centres is still one cost with one tax', () => {
  const w = world();
  for (const c of ['A', 'B']) {
    w.t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${c}`, w.t.workspaceId, c, `Kostenstelle ${c}`);
  }
  assert.equal(settingsSet(w.t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'split' }).ok, true);
  const bill = w.bill([['1500', 100_000, 'VST-I', { splits: [{ costCenterId: 'cc-A', percent: 60 }, { costCenterId: 'cc-B', percent: 40 }] }], ['4200', 50_000, 'VST-M']]);
  assert.equal(w.tax(bill, w.category()), 8_100);
});

test('a gross bill: the tax is the one the line booked', () => {
  const w = world();
  const a = w.capitalise(w.bill([['1500', 108_100, 'VST-I'], ['4200', 54_050, 'VST-M']], { amountIsGross: true }), w.category());
  assert.deepEqual([a.acquisitionCostRappen, a.inputTaxRappen], [100_000, 8_100]);
});

test('a bill with a head tax only, or with one line, gives its whole tax, and a part its share', () => {
  const w = world();
  const cat = w.category();
  const head = { amountMinor: 100_000, taxCode: 'VST-I', expenseAccountId: w.t.acc('1500') };
  assert.equal(w.tax(w.bill(null, head), cat), 8_100);
  const parts = w.bill(null, head);
  assert.deepEqual([w.tax(parts, cat, 25_000), w.tax(parts, cat)], [2_025, 6_075]);
  assert.equal(w.tax(w.bill([['1500', 100_000, 'VST-I']]), cat), 8_100);
});

test('a EUR bill: the cost and the tax are the booked CHF, and the register agrees with the ledger', () => {
  const w = world();
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.9512' });
  const cat = w.category();
  const lines = [['1500', 100_003, 'VST-I'], ['1500', 50_001, 'VST-M26'], ['4200', 70_007, 'VST-M']];
  const bill = w.bill(lines, { currency: 'EUR' });
  const legs = w.t.store.db
    .prepare('SELECT l.base_debit_minor AS d FROM journal_line l JOIN vendor_bill b ON b.entry_id = l.entry_id WHERE b.id = ? AND l.account_id = ? ORDER BY l.rowid')
    .all(bill, w.t.acc('1500')).map((r) => r.d);
  const claimed = w.t.store.db.prepare('SELECT base_tax_minor AS x FROM vendor_bill WHERE id = ?').get(bill).x;
  const a = w.capitalise(bill, cat, legs[0]);
  const b = w.capitalise(bill, cat);
  assert.equal(a.acquisitionCostRappen + b.acquisitionCostRappen, legs[0] + legs[1]);
  assert.ok(Math.abs(a.inputTaxRappen - 8_100 * 0.9512) <= 1, `${a.inputTaxRappen}`);
  assert.ok(Math.abs(b.inputTaxRappen - 1_300 * 0.9512) <= 1, `${b.inputTaxRappen}`);
  assert.ok(a.inputTaxRappen + b.inputTaxRappen < claimed);
  const recon = assetReconciliationReport(w.t.ctx, { period: '2026-07' });
  assert.equal(recon.summary.status, 'balanced', JSON.stringify(recon.accounts));
});

test('a Saldo book claims no input tax, so the asset records none', () => {
  const w = world();
  w.t.store.db.prepare("UPDATE workspace SET vat_method = 'saldo' WHERE id = ?").run(w.t.workspaceId);
  assert.equal(w.tax(w.bill(MACHINE_AND_GRINDERS), w.category()), null);
});

test('after a VAT correction of the bill the asset takes the corrected tax', () => {
  const w = world();
  const cat = w.category();
  const correct = (from, to) => {
    const bill = w.bill([['1500', 100_000, from]]);
    const r = correctVendorBillVat(w.t.ctx, { vendorBillId: bill, taxCode: to, date: '2026-07-02', idempotencyKey: `vc-${to}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return bill;
  };
  assert.equal(w.tax(correct('VST-I', 'none'), cat), null);
  assert.equal(w.tax(correct('none', 'VST-I'), cat), 7_493, '1\'000.00 gross holds 74.93');
});

test('a bill of several lines corrected from no MWST to a code: each asset takes the tax of its own line', () => {
  const w = world();
  const cat = w.category();
  const correct = (lines, to = 'VST-I', over = {}) => {
    const bill = w.bill(lines, over);
    const r = correctVendorBillVat(w.t.ctx, { vendorBillId: bill, taxCode: to, date: '2026-07-02', idempotencyKey: `vcl-${bill}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return bill;
  };
  const claimed = (bill) => w.t.store.db.prepare('SELECT new_tax_minor AS x, new_base_tax_minor AS b FROM vendor_bill_correction WHERE vendor_bill_id = ?').get(bill);
  // 1'621.50 holds 121.50: 81.00 for the machine, 40.50 for the rest.
  const one = correct([['1500', 108_100, 'none'], ['4200', 54_050, 'none']]);
  assert.equal(claimed(one).x, 12_150);
  assert.equal(assetBillCandidates(w.t.ctx, {}).candidates.find((c) => c.billId === one).inputTaxRappen, 8_100);
  assert.equal(w.tax(one, cat), 8_100);
  const both = correct([['1500', 108_100, 'none'], ['1500', 54_050, 'none']]);
  assert.deepEqual([w.tax(both, cat, 108_100), w.tax(both, cat)], [8_100, 4_050]);
  const twoAccounts = correct([['1500', 108_100, 'none'], ['1510', 54_050, 'none']]);
  assert.deepEqual([w.tax(twoAccounts, cat), w.tax(twoAccounts, w.category('1510'))], [8_100, 4_050]);
  // A discount lowers the tax of its account: 973.00 of 1'513.50.
  const discounted = correct([['1500', 108_100, 'none'], ['1500', 10_800, 'none', { kind: 'discount' }], ['4200', 54_050, 'none']]);
  assert.equal(w.tax(discounted, cat), Math.round((claimed(discounted).x * 97_300) / 151_350));
  // A part before the correction took none; the rest takes no more than the account has.
  const late = w.bill([['1500', 108_100, 'none'], ['4200', 54_050, 'none']]);
  assert.equal(w.tax(late, cat, 50_000), null);
  assert.equal(correctVendorBillVat(w.t.ctx, { vendorBillId: late, taxCode: 'VST-I', date: '2026-07-02', idempotencyKey: 'late' }).ok, true);
  assert.equal(w.tax(late, cat), 8_100 - Math.round((8_100 * 50_000) / 108_100));
  // Back to none: nothing is claimed.
  assert.equal(correctVendorBillVat(w.t.ctx, { vendorBillId: both, taxCode: 'none', date: '2026-07-03', idempotencyKey: 'back' }).ok, true);
  assert.equal(w.tax(correct([['1500', 100_000, 'VST-I'], ['4200', 50_000, 'VST-I']], 'none'), cat), null);
  // In euro the figure is in francs.
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.9512' });
  const euro = correct([['1500', 108_100, 'none'], ['4200', 54_050, 'none']], 'VST-I', { currency: 'EUR' });
  assert.ok(Math.abs(w.tax(euro, cat) - 8_100 * 0.9512) <= 1);
});

test('moving the cost to another account is no new code: every line keeps its own tax', () => {
  const w = world();
  const cat = w.category();
  const bill = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26'], ['4200', 70_000, 'none']]);
  const moved = reclassifyVendorBill(w.t.ctx, { vendorBillId: bill, expenseAccountId: w.t.acc('1500'), date: '2026-07-02', idempotencyKey: 'rc' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.deepEqual([w.tax(bill, cat, 100_000), w.tax(bill, cat)], [8_100, 1_300]);
});

test('a VAT typed off the paper weighs no more once the bill has another code', () => {
  const w = world();
  assert.equal(settingsSet(w.t.ctx, { key: 'bills.vat_change_max_rappen', value: 100, idempotencyKey: 'max' }).ok, true);
  const bill = w.bill([['1500', 1_000, 'VST-M', { taxAmountMinor: 181 }], ['4200', 1_000, 'VST-M']]);
  assert.equal(correctVendorBillVat(w.t.ctx, { vendorBillId: bill, taxCode: 'VST-M26', date: '2026-07-02', idempotencyKey: 'vc' }).ok, true);
  const claimed = w.t.store.db.prepare('SELECT new_tax_minor AS x FROM vendor_bill_correction WHERE vendor_bill_id = ?').get(bill).x;
  assert.ok(Math.abs(w.tax(bill, w.category()) - claimed / 2) <= 1, 'half of what is claimed');
});

const TWO_RATES = [['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26']]; // 81.00 and 13.00

test('exact lines keep their own tax after a partial amount, beside a split line and beside a discount', () => {
  const w = world();
  const cat = w.category();
  const after = w.bill(TWO_RATES);
  assert.deepEqual([w.tax(after, cat, 30_000), w.tax(after, cat, 50_000), w.tax(after, cat)], [1_880, 1_300, 6_220]);
  const free = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']]);
  assert.deepEqual([w.tax(free, cat, 30_000), w.tax(free, cat, 50_000), w.tax(free, cat)], [1_620, null, 6_480]);
  const discounted = w.bill([...TWO_RATES, ['1500', 10_000, 'VST-I', { kind: 'discount' }]]);
  assert.deepEqual([w.tax(discounted, cat, 50_000), w.tax(discounted, cat, 90_000)], [1_300, 7_290]);
  for (const c of ['A', 'B']) {
    w.t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${c}`, w.t.workspaceId, c, `Kostenstelle ${c}`);
  }
  assert.equal(settingsSet(w.t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'split2' }).ok, true);
  const splits = [{ costCenterId: 'cc-A', percent: 60 }, { costCenterId: 'cc-B', percent: 40 }];
  const spread = w.bill([['1500', 100_000, 'VST-I', { splits }], ['1500', 50_000, 'VST-M26']]);
  assert.deepEqual([w.tax(spread, cat, 50_000), w.tax(spread, cat, 100_000)], [1_300, 8_100]);
});

test('conservation: every order of exact, partial and rest sums to the tax of the account', () => {
  const w = world();
  const cat = w.category();
  for (const cuts of [[50_000, 30_000], [30_000, 50_000], [100_000, 1], [1, 100_000], [33_333, 33_333, 33_333], [149_999], [140_000, 5_000]]) {
    const bill = w.bill([...TWO_RATES, ['4200', 378_000, 'VST-M']]);
    const shares = [...cuts.map((c) => w.tax(bill, cat, c) ?? 0), w.tax(bill, cat) ?? 0];
    assert.equal(shares.reduce((a, b) => a + b, 0), 9_400, `${cuts}: ${shares}`);
    assert.ok(shares.every((s) => s >= 0), String(shares));
  }
  // The share by cost used up most of the small line's tax: the line gets what is left, never more.
  const bill = w.bill([['1500', 140_000, 'none'], ['1500', 10_000, 'VST-I']]);
  assert.deepEqual([w.tax(bill, cat, 100_000), w.tax(bill, cat, 10_000), w.tax(bill, cat)], [540, 270, null]);
});

const allOf = (w, bill, cat, cuts) => [...cuts.map((c) => w.tax(bill, cat, c)), w.tax(bill, cat)];

test('two identical machines each take their own tax, though rounding makes it differ by a Rappen', () => {
  const w = world();
  const cat = w.category();
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.9512' });
  const twins = w.bill([['1500', 100_000, 'VST-I'], ['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']], { currency: 'EUR' });
  assert.deepEqual(allOf(w, twins, cat, [95_120, 95_120]), [7_705, 7_704, null]);
  const twoCodes = w.bill([['1500', 100_000, 'VST-I'], ['1500', 100_000, 'VST-M'], ['1500', 50_000, 'none']]);
  assert.deepEqual(allOf(w, twoCodes, cat, [100_000, 100_000]), [8_100, 8_100, null], 'two codes, one tax: nothing to tell apart');
  const cheaper = w.bill([['1500', 30_000, 'VST-I'], ['1500', 30_000, 'VST-I'], ['1500', 50_000, 'none'], ['1500', 204, 'VST-I', { kind: 'discount' }]]);
  assert.deepEqual(allOf(w, cheaper, cat, [29_898, 29_898]), [2_421, 2_422, null]);
});

test('a line split over cost centres in a EUR bill leaves the booked cost of the other lines alone', () => {
  const w = world();
  const cat = w.category();
  for (const c of ['A', 'B', 'C']) {
    w.t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${c}`, w.t.workspaceId, c, `Kostenstelle ${c}`);
  }
  assert.equal(settingsSet(w.t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'split3' }).ok, true);
  const splits = (...p) => ({ splits: p.map(([cc, percent]) => ({ costCenterId: `cc-${cc}`, percent })) });
  const days = ['0.9347', '0.9512', '1.1234'].map((rate, i) => {
    const billDate = `2026-07-0${i + 1}`;
    seedRate(w.t.ctx, { currency: 'EUR', asOf: billDate, rate });
    return billDate;
  });
  for (const split of [splits(['A', 33], ['B', 67]), splits(['A', 20], ['B', 30], ['C', 50]), splits(['A', 40], ['A', 60])]) {
    for (const billDate of days) {
      const bill = w.bill([['1500', 88_889, 'VST-I', split], ['1500', 22_227, 'none'], ['4200', 12_347, 'VST-M']], { currency: 'EUR', billDate });
      const leg = w.t.store.db
        .prepare('SELECT l.base_debit_minor AS d FROM journal_line l JOIN vendor_bill b ON b.entry_id = l.entry_id WHERE b.id = ? AND l.account_id = ? AND l.debit_minor = 22227')
        .get(bill, w.t.acc('1500')).d;
      assert.equal(w.tax(bill, cat, leg), null, `${billDate}: the untaxed line`);
      assert.ok(w.tax(bill, cat) > 6_000, 'the machine holds all of its tax');
    }
  }
});

test('a line split over projects, then a discount, in a EUR bill: the untaxed line stays untaxed (critic round 3)', () => {
  const w = world();
  const cat = w.category();
  assert.equal(settingsSet(w.t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'split4' }).ok, true);
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.9347' });
  const client = createContact(w.t.ctx, { partyRole: 'customer', name: 'Erfundene Bauherrin AG', idempotencyKey: 'client' }).contact.id;
  const splits = ['Umbau', 'Neubau'].map((name, i) => {
    const p = createProject(w.t.ctx, { name, contactId: client, customerId: client, idempotencyKey: `p-${i}` });
    assert.equal(p.ok, true, JSON.stringify(p));
    return { projectId: p.project.id, percent: i === 0 ? 40 : 60 };
  });
  const bill = w.bill(
    [['1500', 84_522, 'VST-I', { splits }], ['1500', 1_482, 'VST-I', { kind: 'discount' }], ['1500', 30_052, 'none'], ['4200', 12_347, 'VST-M']],
    { currency: 'EUR' },
  );
  assert.deepEqual(allOf(w, bill, cat, [28_089]), [null, 6_287]);
});

test('a discount whose code has no other line on the account lowers the other lines, cost by cost and tax by tax', () => {
  const w = world();
  const cat = w.category();
  const orphan = ['1500', 10_000, 'VST-M26', { kind: 'discount' }];
  const elsewhere = ['4200', 20_000, 'VST-M26'];
  const spread = w.bill([['1500', 100_000, 'none'], ['1500', 50_000, 'VST-I'], orphan, elsewhere]);
  assert.deepEqual(allOf(w, spread, cat, [93_333]), [null, 3_790], '40.50 less 2.60, all on the taxed line');
  const below = w.bill([['1500', 100_000, 'none'], ['1500', 5_000, 'VST-I'], orphan, elsewhere]);
  assert.deepEqual(allOf(w, below, cat, [90_476]), [null, 145]);
  // 10.00 of VST-I carries 0.81, the discount takes 2.60: the account holds no tax at all, and never a negative one.
  const none = w.bill([['1500', 100_000, 'none'], ['1500', 1_000, 'VST-I'], orphan, elsewhere]);
  assert.equal(assetBillCandidates(w.t.ctx).candidates.find((c) => c.billId === none).inputTaxRappen, 0);
  assert.deepEqual(allOf(w, none, cat, [50_000]), [null, null]);
});

test('a free or cancelled item, a discount that takes its whole line, leaves the other lines their own tax (critic round 4)', () => {
  const w = world();
  const cat = w.category();
  const free = (amount, code) => [['1500', amount, code], ['1500', amount, code, { kind: 'discount' }]];
  const accessory = w.bill([...free(5_000, 'VST-M26'), ['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']]);
  assert.deepEqual(allOf(w, accessory, cat, [50_000]), [null, 8_100]);
  const machine = w.bill([...free(100_000, 'VST-I'), ['1500', 50_000, 'none'], ['1500', 20_000, 'VST-M26']]);
  assert.deepEqual(allOf(w, machine, cat, [50_000]), [null, 520]);
  const untaxed = w.bill([...free(5_000, 'none'), ['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26']]);
  assert.deepEqual(allOf(w, untaxed, cat, [50_000]), [1_300, 8_100]);
  const gross = w.bill([['1500', 108_100, 'VST-I'], ...free(10_810, 'VST-M'), ['1500', 50_000, 'none']], { amountIsGross: true });
  assert.deepEqual(allOf(w, gross, cat, [100_000]), [8_100, null]);
  // 60.00 off a 50.00 line: the 10.00 beyond it, with its 0.26, comes off the others.
  const beyond = w.bill([['1500', 5_000, 'VST-M26'], ['1500', 6_000, 'VST-M26', { kind: 'discount' }], ['1500', 100_000, 'VST-I'], ['1500', 100_000, 'none'], ['4200', 20_000, 'VST-M26']]);
  assert.deepEqual(allOf(w, beyond, cat, [99_500]), [4_037, 4_037], 'two lines of one cost with different tax share');
});

test('the rest of the account takes the rest of the tax, though it has the cost of a line', () => {
  const w = world();
  const bill = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']]);
  assert.deepEqual(allOf(w, bill, w.category(), [60_000, 40_000]), [3_240, 2_160, 2_700]);
});

test('a tax stated on the call counts only when the bill claims none on the account', () => {
  const w = world();
  const cat = w.category();
  const take = (billId, amountRappen, key) => {
    const r = assetCapitaliseFromBill(w.t.ctx, { billId, categoryId: cat, name: 'Presse', amountRappen, inputTaxRappen: 777, idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.asset.inputTaxRappen;
  };
  const taxed = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']]);
  assert.deepEqual([take(taxed, 50_000, 's1'), take(taxed, 100_000, 's2')], [null, 8_100]);
  assert.equal(take(w.bill([['1500', 50_000, 'none']]), 50_000, 's3'), 777);
});

const acquire = (w, assetId, bill, acquisitionCostRappen, key) =>
  assetAcquire(w.t.ctx, { assetId, date: '2026-07-01', acquisitionCostRappen, source: 'vendor_bill', sourceDocumentId: bill, idempotencyKey: key });
const taxOf = (w, id) => getAsset(w.t.ctx, { assetId: id }).asset.inputTaxRappen ?? null;

test('a draft takes the tax of the cost it is acquired for, whatever was capitalised or changed in between', () => {
  const w = world();
  const cat = w.category();
  const bill = w.bill([...TWO_RATES, ['4200', 378_000, 'VST-M']]);
  assert.deepEqual(assetBillCandidates(w.t.ctx).candidates.map((c) => [c.openRappen, c.inputTaxRappen]), [[150_000, 9_400]]);
  const [draft] = assetDraftsFromBills(w.t.ctx, { override: true, idempotencyKey: 'sweep' }).drafts;
  assert.equal(taxOf(w, draft.id), null, 'a draft has taken nothing yet');
  assert.equal(assetBillCandidates(w.t.ctx).total, 0);
  assert.equal(w.tax(bill, cat, 50_000), 1_300);
  const taken = acquire(w, draft.id, bill, 100_000, 'take');
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.equal(taken.asset.inputTaxRappen, 8_100, 'and the answer carries it');
  assert.equal(taxOf(w, draft.id), 8_100);
  assert.equal(acquire(w, draft.id, bill, 100_000, 'take').ok, true, 'a replay');
  assert.equal(taxOf(w, draft.id), 8_100);

  const half = w.bill(MACHINE_AND_GRINDERS);
  const [second] = assetDraftsFromBills(w.t.ctx, { override: true, idempotencyKey: 'sweep-2' }).drafts;
  assert.equal(acquire(w, second.id, half, 126_000, 'half').ok, true);
  assert.deepEqual([taxOf(w, second.id), w.tax(half, cat)], [10_206, 10_206]);
});

test('an input tax a person stated on the draft stays, zero included', () => {
  const w = world();
  const cat = w.category();
  for (const stated of [5_000, 0]) {
    const bill = w.bill(MACHINE_AND_GRINDERS);
    const made = createAsset(w.t.ctx, { categoryId: cat, name: 'Von Hand', acquisitionDate: '2026-07-01', acquisitionCostRappen: 252_000, inputTaxRappen: stated });
    assert.equal(acquire(w, made.asset.id, bill, 252_000, `st-${stated}`).ok, true);
    assert.equal(taxOf(w, made.asset.id), stated);
  }
});

test('the candidates of a EUR bill are in booked CHF', () => {
  const w = world();
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.95' });
  w.category();
  w.bill(MACHINE_AND_GRINDERS, { currency: 'EUR' });
  const [c] = assetBillCandidates(w.t.ctx).candidates;
  assert.equal(c.openRappen, 239_400);
  assert.ok(Math.abs(c.inputTaxRappen - 19_391) <= 1, `${c.inputTaxRappen}`);
});

test('a hand-made draft on the bill is taken out of what the next draft shares', () => {
  const w = world();
  const cat = w.category();
  const bill = w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'VST-M26']]);
  assert.equal(createAsset(w.t.ctx, { categoryId: cat, name: 'Von Hand', acquisitionDate: '2026-07-01', acquisitionCostRappen: 100_000, purchaseDocumentType: 'vendor_bill', purchaseDocumentId: bill }).ok, true);
  assert.deepEqual(assetBillCandidates(w.t.ctx).candidates.map((c) => [c.openRappen, c.inputTaxRappen]), [[50_000, 1_300]]);
  assert.equal(w.tax(bill, cat, 20_000), 1_253);
  assert.deepEqual(assetBillCandidates(w.t.ctx).candidates.map((c) => [c.openRappen, c.inputTaxRappen]), [[30_000, 47]]);
});

test('§H-TENANT: another workspace neither sees the bill nor changes its share', () => {
  const w = world();
  const bill = w.bill(MACHINE_AND_GRINDERS);
  const other = secondWorkspace(w.t);
  assert.equal(assetBillCandidates(other.ctx).total, 0);
  assert.equal(assetCapitaliseFromBill(other.ctx, { billId: bill, categoryId: w.category(), name: 'Fremd', idempotencyKey: 'x' }).error, 'not_found');
  assert.equal(w.tax(bill, w.category()), 20_412);
});

test('lines one Rappen apart: told apart in CHF, and on a foreign bill the nearest one is taken', () => {
  const w = world();
  const bill = w.bill([['1500', 100_000, 'VST-I'], ['1500', 100_001, 'none']]);
  assert.deepEqual(allOf(w, bill, w.category(), [100_001]), [null, 8_100], 'no conversion, no tolerance');
  const twins = { parts: [{ cost: 617, tax: 50 }, { cost: 618, tax: 51 }, { cost: 90_000, tax: 0 }], adoptions: [], slackRappen: 4 };
  assert.deepEqual([billInputTaxShare(twins, 617), billInputTaxShare(twins, 618)], [50, 51]);
});

test('the documented query lists what the old code stored wrong, with the right figure, and nothing that is right', () => {
  const spec = readFileSync(new URL('../../docs/specs/specs/H02-asset-acquisition.md', import.meta.url), 'utf8');
  const sql = /<!-- input-tax-share-check -->\s*```sql\n([\s\S]*?)```/.exec(spec)?.[1];
  assert.ok(sql, 'H02 carries the query');
  const w = world();
  seedRate(w.t.ctx, { currency: 'EUR', asOf: '2026-07-01', rate: '0.95' });
  const cat = w.category();
  const head = { amountMinor: 100_000, taxCode: 'VST-I', expenseAccountId: w.t.acc('1500') };
  const store = (id, value) => {
    assert.equal(updateAsset(w.t.ctx, { assetId: id, patch: { inputTaxRappen: value }, idempotencyKey: `u-${id}-${value}` }).ok, true);
  };
  const find = () => w.t.store.db.prepare(sql).all().map((r) => [r.asset_id, r.stored_rappen, r.expected_rappen]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const whole = w.capitalise(w.bill(MACHINE_AND_GRINDERS), cat);
  const grown = w.capitalise(w.bill(MACHINE_AND_GRINDERS), cat);
  assert.equal(assetAddCapitalisation(w.t.ctx, { assetId: grown.id, date: '2026-07-02', amountRappen: 100_000, creditAccountId: w.t.acc('1020'), idempotencyKey: 'grow' }).ok, true);
  const oneLine = w.capitalise(w.bill(null, head), cat);
  const corrected = w.bill(null, head);
  const stale = w.capitalise(corrected, cat);
  assert.deepEqual(find(), [], 'what the fixed code writes is not listed, later cost included');

  // The old code stored the share by cost, so on a mixed account its wrong figure equals the expected one: always listed.
  const mixed = w.capitalise(w.bill([['1500', 100_000, 'VST-I'], ['1500', 50_000, 'none']]), cat, 100_000);
  store(mixed.id, 5_400);
  store(whole.id, 51_030); // the reported defect
  store(oneLine.id, null); // a draft of the old code, acquired without its tax
  assert.equal(correctVendorBillVat(w.t.ctx, { vendorBillId: corrected, taxCode: 'none', date: '2026-07-02', idempotencyKey: 'vc' }).ok, true);
  const foreign = w.capitalise(w.bill(MACHINE_AND_GRINDERS, { currency: 'EUR' }), cat);
  const listed = [[whole.id, 51_030, 20_412], [oneLine.id, null, 8_100], [stale.id, 8_100, 0], [foreign.id, foreign.inputTaxRappen, null], [mixed.id, 5_400, 5_400]];
  assert.deepEqual(find(), listed.sort((a, b) => (a[0] < b[0] ? -1 : 1)), 'a mixed account and a foreign bill are always listed');

  store(whole.id, 20_412);
  store(oneLine.id, 8_100);
  store(stale.id, 0);
  assert.deepEqual(find().map((r) => r[0]), [foreign.id, mixed.id].sort());
});
