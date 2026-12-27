// @ts-nocheck
/**
 * The non-author critic on J1 (24.12.2026): the readers `method-of-the-day.test.mjs` leaves without a test, and what was found (K1 to K6, repaired since)
 * (`docs/specs/critic/A05-vat-method-change-critic.md`, «Tenth look»). Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts, reverseEntry } from '../../dist/core/ledger/index.js';
import { createAssetCategory, createAsset, assetAcquire } from '../../dist/core/assets/index.js';
import { setupVatHintProvider } from '../../dist/core/onboarding/vatHintProvider.js';
import { bezugThresholdRead } from '../../dist/core/procurement/swissForms.js';
import { importSettlement, turnoverSummary } from '../../dist/core/settlement/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { settlementWorld, setTemplate, must, SYSTEM, PROCESSOR } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200', '3400'] }] };
let n = 0;
const key = () => `cmotd-${(n += 1)}`;

/** A book under `from` with a sale of 2026 in it. The clock stands on the 5 December 2026 until `at` moves it. */
function book(from, saleMinor = 100000) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => must(b.run(name, input), name);
  b.must('vat_configure', from);
  b.must('vat_seed_defaults');
  const accounts = b.must('list_accounts').accounts;
  b.acc = (number) => accounts.find((a) => a.number === number).id;
  b.ctx = () => makeContext(deps.store, { workspaceId: b.workspaceId, clock: deps.clock, ids: deps.ids, actor: 'studio', ...ledgerPorts({ store: deps.store, workspaceId: b.workspaceId, ids: deps.ids }) });
  b.rows = (sql) => deps.store.db.prepare(sql).all(b.workspaceId);
  const vat = from.method === 'none' ? 0 : (saleMinor * 81) / 1000;
  b.must('post_entry', { date: '2026-02-10', source: 'manual', lines: [
    { account: b.acc('1100'), debit: saleMinor + vat },
    { account: b.acc('3200'), credit: saleMinor, ...(vat > 0 ? { taxCode: 'UST81', supplyDate: '2026-02-10' } : {}) },
    ...(vat > 0 ? [{ account: b.acc('2200'), credit: vat }] : [])] });
  return b;
}
const change = (b, to, at = '2026-12-20') => {
  b.at(at);
  b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  return b;
};
const customer = (b, extra = {}) => b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', ...extra }).contact.id;

// --- readers of the commit that its own tests leave open ---------------------------------------------------------

test('till: December with VAT, January without, and a refund in January takes back the VAT of the December sale', () => {
  const b = change(book(EFF), NONE);
  b.must('settings_set', { key: 'pos.enabled', value: 'on' });
  const sell = () => b.must('pos_sale_post', { lines: [{ description: 'Schneidebrett', unitPriceMinor: 10810, taxCode: 'UST81' }], tenders: [{ tender: 'cash', amountMinor: 10810 }] }).sale;
  const december = sell();
  assert.deepEqual(december.vat.map((g) => [g.taxCode, g.taxMinor]), [['UST81', 810]]);
  b.at('2027-01-05');
  assert.deepEqual(sell().vat.map((g) => [g.taxCode, g.taxMinor]), [[null, 0]]);
  const refund = b.must('pos_refund_post', { saleId: december.saleId }).sale;
  assert.deepEqual([refund.date, refund.vat.map((g) => [g.taxCode, g.taxMinor])], ['2027-01-05', [['UST81', 810]]]);
  const loose = b.must('pos_refund_post', { lines: [{ description: 'Depot', amountMinor: 1081, taxCode: 'UST81' }], reason: 'Depot zurück' }).sale;
  assert.deepEqual(loose.vat.map((g) => g.taxMinor), [0]);
});

test('disposal: the warning of a sale without a document names the method of the day of the sale', () => {
  const b = book(EFF);
  const { category } = createAssetCategory(b.ctx(), { code: 'FZG', name: 'Fahrzeuge', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: b.acc('1530'), glAccumDeprAccountId: b.acc('1539'), glDeprExpenseAccountId: b.acc('6800'), idempotencyKey: key() });
  const { asset } = createAsset(b.ctx(), { categoryId: category.id, name: 'Lieferwagen', acquisitionDate: '2026-11-01', acquisitionCostRappen: 4000000, idempotencyKey: key() });
  must(assetAcquire(b.ctx(), { assetId: asset.id, date: '2026-11-01', acquisitionCostRappen: 4000000, creditAccountId: b.acc('1020'), idempotencyKey: key() }));
  change(b, SALDO, '2027-01-05');
  const methodOf = (disposalDate) => {
    const r = b.must('asset_disposal_preview', { assetId: asset.id, disposalDate, kind: 'sale', proceedsRappen: 1000000, proceedsAccountId: b.acc('1020') });
    return (r.preview?.warnings ?? r.warnings).find((w) => w.code === 'sale_without_vat_document').vatMethod;
  };
  assert.deepEqual([methodOf('2026-12-20'), methodOf('2027-01-05')], ['effektiv', 'saldo']);
});

test('payment: Ist from the 1 January, so a payment in December has no Ist stamp', () => {
  const b = book(EFF);
  const contactId = customer(b);
  const invoice = (supplyDate) => {
    const made = b.must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Service', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81', supplyDate }] });
    b.must('issue_invoice', { invoiceId: made.document.id });
    return made.document.id;
  };
  const december = invoice('2026-12-05');
  change(b, { ...EFF, timing: 'ist' });
  const pay = (documentId, date) => b.must('record_payment', { intent: 'post_payment', direction: 'incoming', date, amountMinor: 10810, bankAccountId: b.acc('1020'), allocations: [{ documentId, amountMinor: 10810 }] });
  pay(december, '2026-12-20');
  b.at('2027-01-05');
  pay(invoice('2027-01-05'), '2027-01-05');
  assert.deepEqual(b.rows('SELECT tax_amount_minor AS vat, recognized_at AS day FROM payment_allocation WHERE workspace_id = ? ORDER BY rowid').map((r) => [r.vat, r.day]), [[null, null], [810, '2027-01-05']]);
});

test('a line filled from its item takes the code by its own Leistungsdatum', () => {
  const b = change(book(NONE), EFF);
  const itemId = b.must('create_item', { name: 'Wartung', kind: 'service', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  const doc = b.must('create_document', { type: 'invoice', contactId: customer(b), lines: ['2026-12-20', '2027-01-04'].map((supplyDate) => ({ itemId, fillFromItem: true, quantityMilli: 1000, supplyDate })) }).document;
  assert.deepEqual(b.rows('SELECT l.tax_code AS c FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? ORDER BY l.position').map((r) => r.c), [null, 'UST81'], doc.id);
});

/** One sale of 1'000.00 and a fee of 100.00 with 8.10 VAT in December 2026; Saldo from the 1 January. */
function settled(reversedOn = null) {
  const t = settlementWorld();
  setTemplate(t);
  const event = (id, kind, day, sign, net, vat) => ({ id, kind, day, currency: 'CHF', amount: `${sign}${(Number(net) + Number(vat)).toFixed(2)}`, net: `${sign}${net}`, vat: { amount: `${sign}${vat}`, code: 'X', rate: 8.1 }, refs: {} });
  const load = (events) => must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2027-02-01T06:00:00.000Z', events }, idempotencyKey: key() }));
  const report = load([event('kw:1', 'sale', '2026-12-10', '', '1000.00', '81.00'), event('kw:f1', 'processing_fee', '2026-12-10', '-', '100.00', '8.10')]);
  must(getAction('vat_configure').run({ ...freshDeps(), store: t.ctx.store, ids: t.ctx.ids, actor: 'studio', clock: fixedClock('2026-12-20T09:00:00.000Z') }, { workspaceId: t.ctx.workspaceId, ...SALDO, methodChange: { validFrom: '2027-01-01' }, idempotencyKey: key() }));
  if (reversedOn !== null) must(reverseEntry(t.ctx, { entryId: report.events.find((e) => e.id === 'kw:f1').entryId, date: reversedOn, reason: 'doppelt', idempotencyKey: key() }));
  return { t, load, event, fee: (from, to) => must(turnoverSummary(t.ctx, { from, to })).totals.feeInputVat?.amountMinor ?? null };
}

test('Umsatz: the input VAT on a fee of December stands in a period over the change, and in the window January is compared with', () => {
  const { t, fee } = settled();
  assert.deepEqual([fee('2026-12-01', '2026-12-31'), fee('2027-01-01', '2027-01-31'), fee('2026-12-01', '2027-01-31')], [810, null, 810]);
  assert.equal(must(turnoverSummary(t.ctx, { from: '2027-01-01', to: '2027-01-31' })).previous.feeInputVat.amountMinor, 810);
  const chart = (page) => must(getAction('turnover_chart_data').run({ ...freshDeps(), store: t.ctx.store, ids: t.ctx.ids, actor: 'studio', clock: fixedClock('2027-01-31T09:00:00.000Z') }, { workspaceId: t.ctx.workspaceId, chart: { measure: 'fee_input_vat' }, ...page }));
  const december = chart({ from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual([december.total, december.vat.method], [810, 'effektiv']);
});

// --- findings, K1 to K3 ------------------------------------------------------------------------------

test('registered from the 1 January, recorded in December: a Serie billing January ahead never issues January without a code', () => {
  const b = change(book(NONE), EFF);
  b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
  const itemId = b.must('create_item', { name: 'Wartung', kind: 'service', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  const made = b.run('create_recurring_schedule', { contactId: customer(b), lines: [{ itemId, description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2026-12-01', prebillPeriods: 3, autoIssue: true });
  if (made.ok) b.run('run_due_recurring');
  const bare = b.rows("SELECT l.supply_date AS day FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.status = 'issued' AND l.supply_date >= '2027-01-01' AND l.tax_code IS NULL");
  assert.deepEqual(bare, []);
});

test('the same: a Serie and a Mandat that start in January take their code when they are saved, and January is billed', () => {
  const b = change(book(NONE), EFF);
  const contactId = customer(b);
  const itemId = b.must('create_item', { name: 'Wartung', kind: 'service', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  b.must('create_recurring_schedule', { contactId, lines: [{ itemId, description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2027-01-01', autoIssue: true });
  const mandat = b.run('retainer_create', { contactId, period: 'monthly', feeRappen: 50000, startsOn: '2027-01-01' });
  b.at('2027-01-02');
  assert.deepEqual([b.must('run_due_recurring').results[0].outcome, mandat.ok && mandat.retainer.taxCode === null], ['issued', false]);
});

test('registered from the 1 January, recorded in December: no hint to register', () => {
  const b = book(NONE, 12_000_000);
  assert.equal(setupVatHintProvider.count(b.ctx()), 1);
  change(b, EFF);
  assert.equal(setupVatHintProvider.count(b.ctx()), 0);
});

test('Umsatz: a fee of December reversed in January leaves no input VAT over both months', () => {
  assert.equal(settled('2027-01-08').fee('2026-12-01', '2027-01-31'), 0);
});

// --- findings, K4 to K6 -----------------------------------------------------------------------------------------

/** An hour of December, billed on the 5 January after the book left the MWST; `code` is the code of the account of hours. */
function hourOfDecember(code, country, recorded) {
  const b = book(EFF);
  const contactId = customer(b, { address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country } });
  if (code !== null) b.must('update_account', { accountId: b.acc('3400'), vatCodeDefault: code });
  const projectId = b.must('project_create', { name: 'Umbau', contactId }).project.id;
  b.must('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01' });
  const entry = b.must('time_log', { userId: 'u', projectId, startedAt: '2026-12-04T09:00:00.000Z', minutes: 60 }).entry.id;
  b.must('time_submit', { period: '2026-12' });
  b.must('time_approve', { entryIds: [entry] });
  change(b, NONE, recorded);
  b.at('2027-01-05');
  const r = b.run('billing_generate_invoice', { contactId, timeEntryIds: [entry] });
  return r.ok ? b.rows("SELECT l.tax_code AS c FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice'")[0].c : r.error;
}

for (const recorded of ['2026-12-20', '2027-01-04']) {
  test(`hours of December billed in January by a book that left the MWST (recorded ${recorded}): asked for their code, abroad as abroad`, () => {
    assert.deepEqual([hourOfDecember(null, 'CH', recorded), hourOfDecember('UST81', 'DE', recorded)], ['vat_code_missing', 'AUSLAND0']);
  });

  test(`Saldo until 31.12.2026 (recorded ${recorded}): the whole turnover of 2026 can still be declared at the highest rate`, () => {
    const b = change(book(SALDO), EFF, recorded);
    assert.equal(b.run('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' }).ok, true);
  });
}

test('Bezugsteuer: whether 2026 counts goes by 2026, also when it is read in January', () => {
  const applies = (from, to) => {
    const b = change(book(from), to);
    b.at('2027-01-05');
    return bezugThresholdRead(b.ctx(), { year: 2026 }).applies;
  };
  assert.deepEqual([applies(NONE, EFF), applies(EFF, NONE)], [true, false]);
});
