/**
 * A05 US-A05.9 (critic J1 of 24.12.2026): what is booked on a day follows the VAT method of that day, never the one the workspace row
 * holds. The row holds the newest method from the moment a change is recorded, so a change recorded in December for the 1 January
 * must leave December alone, and in January last year is still booked and read under its own method. Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { isVatRegisteredBook } from '../../dist/core/vat/generatedLineTax.js';
import { businessOf } from '../../dist/core/cash/pos/shared.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { createAssetCategory, createAsset, assetAcquire, assetPrivateSharePreview, assetPrivateSharePost } from '../../dist/core/assets/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200'] }] };
const NONE = { method: 'none', timing: 'soll', registered: false };
let n = 0;
const key = () => `motd-${(n += 1)}`;

/** A book under `from` with VAT booked in 2026, and the change to `to` recorded for the 1 January 2027 on the day `at`. */
function book(from, to, at) {
  const deps = freshDeps();
  deps.actor = 'studio';
  deps.clock = fixedClock(`${at}T09:00:00.000Z`);
  const { workspaceId } = mintWorkspace(deps, 'Muster Velos GmbH', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_configure', from);
  const acc = (number) => must('list_accounts').accounts.find((a) => a.number === number).id;
  must('post_entry', { date: '2026-02-10', source: 'manual', lines: [
    { account: acc('1100'), debit: 108100 }, { account: acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2026-02-10' }, { account: acc('2200'), credit: 8100 }] });
  must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  return { deps, workspaceId, run, must, acc };
}

const ctxOf = (b) => makeContext(b.deps.store, { workspaceId: b.workspaceId, clock: b.deps.clock, ids: b.deps.ids, actor: 'studio', ...ledgerPorts({ store: b.deps.store, workspaceId: b.workspaceId, ids: b.deps.ids }) });

/** A van bought on `day`; with `tax`, its Vorsteuer is claimed. */
const buy = (b, day, tax = true) => {
  const ctx = ctxOf(b);
  const { category } = createAssetCategory(ctx, { code: 'FZG', name: 'Fahrzeuge', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: b.acc('1530'), glAccumDeprAccountId: b.acc('1539'), glDeprExpenseAccountId: b.acc('6800'), idempotencyKey: key() });
  const { asset } = createAsset(ctx, { categoryId: category.id, name: 'Lieferwagen', acquisitionDate: day, acquisitionCostRappen: 4000000, privateShareBp: 90, idempotencyKey: key() });
  return assetAcquire(ctx, { assetId: asset.id, date: day, acquisitionCostRappen: 4000000, creditAccountId: b.acc('1020'), idempotencyKey: key(), ...(tax ? { taxCode: 'VST-I', inputTaxRappen: 324000 } : {}) });
};

for (const at of ['2026-12-20', '2027-01-04']) {
  test(`on ${at}, effektiv until 31.12.2026: an asset bought in December claims its Vorsteuer, one bought in January does not`, () => {
    const december = buy(book(EFF, SALDO, at), '2026-12-10');
    assert.equal(december.ok, true, JSON.stringify(december));
    const january = buy(book(EFF, SALDO, at), '2027-01-02');
    assert.deepEqual([january.ok, january.error, january.vatMethod], [false, 'input_tax_not_claimable', 'saldo']);
  });

  test(`on ${at}, Saldo until 31.12.2026: December claims none`, () => {
    const december = buy(book(SALDO, EFF, at), '2026-12-10');
    assert.deepEqual([december.ok, december.error, december.vatMethod], [false, 'input_tax_not_claimable', 'saldo']);
  });
}

for (const at of ['2026-12-20', '2027-01-04']) {
  test(`on ${at}, effektiv until 31.12.2026: the private share of December carries VAT, that of January is left to the person`, () => {
    const b = book(EFF, SALDO, at);
    b.must('settings_set', { key: 'assets.private_use', value: true });
    assert.equal(buy(b, '2026-12-01', false).ok, true);
    const december = assetPrivateSharePost(ctxOf(b), { period: '2026-12', idempotencyKey: key() });
    assert.equal(december.ok, true, JSON.stringify(december));
    // 0.9 % of 40'000.00 is 360.00 with VAT: 360.00 x 8.1 / 108.1 = 26.98.
    assert.deepEqual([december.totalRappen, december.taxRappen, december.warnings], [36000, 2698, []]);
    const january = assetPrivateSharePreview(ctxOf(b), { period: '2027-01' });
    assert.deepEqual([january.preview.taxRappen, january.preview.warnings], [0, [{ code: 'private_share_vat_by_hand', vatMethod: 'saldo' }]]);
  });
}

test('turnover_summary names the method of the last day of its period, and its fees carry input VAT where that method deducts it', () => {
  const b = book(EFF, SALDO, '2027-01-04');
  const read = (from, to) => {
    const r = b.must('turnover_summary', { from, to });
    return [r.vatMethod, r.totals.feeInputVat !== null];
  };
  assert.deepEqual(read('2026-01-01', '2026-12-31'), ['effektiv', true]);
  assert.deepEqual(read('2027-01-01', '2027-03-31'), ['saldo', false]);
  assert.deepEqual(read('2026-07-01', '2027-03-31'), ['saldo', true]);
  assert.equal(b.run('turnover_entries', { from: '2026-10-01', to: '2026-12-31', figure: 'fee_input_vat' }).ok, true);
  assert.equal(b.run('turnover_entries', { from: '2027-01-01', to: '2027-03-31', figure: 'fee_input_vat' }).ok, false);
});

test('«nicht MWST-pflichtig» recorded in December for the 1 January leaves December registered, for generated lines and the till', () => {
  const b = book(EFF, NONE, '2026-12-20');
  const ctx = ctxOf(b);
  assert.deepEqual([isVatRegisteredBook(ctx), isVatRegisteredBook(ctx, '2027-01-01')], [true, false]);
  assert.deepEqual([businessOf(ctx).registered, businessOf(ctx, '2027-01-01').registered], [true, false]);
});

test('registered from the 1 January: December is not, although the workspace row already says so', () => {
  const b = book(EFF, NONE, '2026-12-20');
  b.must('vat_configure', { ...EFF, methodChange: { validFrom: '2028-01-01' } });
  const ctx = ctxOf(b);
  assert.deepEqual(['2026-12-31', '2027-06-01', '2028-01-01'].map((d) => isVatRegisteredBook(ctx, d)), [true, false, true]);
});
