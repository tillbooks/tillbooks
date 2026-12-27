// @ts-nocheck
/**
 * The non-author critic on the repairs of K1 to K6 (24.12.2026): what `generated-line-day.test.mjs` leaves without a test, and the
 * findings: L1, L3, L4, M3, M4, N1 and N2 repaired since, O2, L2, M1 and M2 too, L5 and most of N1 as `todo` (`docs/specs/critic/A05-vat-method-change-critic.md`, «Eleventh» to «Sixteenth look»). Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { registerRebillSource, unregisterRebillSource } from '../../dist/core/billing/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { must } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200', '3400'] }] };
/** `set_vat_method` writes the method alone: the book files returns and nobody was asked about the registration (`registration.ts`). */
const METHOD_ALONE = null;
let n = 0;
const key = () => `cgld-${(n += 1)}`;

function book(from, to, savedBefore = () => {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => must(b.run(name, input), name);
  if (from === METHOD_ALONE) b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  else b.must('vat_configure', from);
  b.must('vat_seed_defaults');
  b.rows = (sql) => deps.store.db.prepare(sql).all(b.workspaceId);
  b.acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  b.contactId = b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof' }).contact.id;
  savedBefore(b);
  if (to !== undefined) b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  b.lines = () => b.rows("SELECT l.supply_date AS day, l.tax_code AS code FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice' ORDER BY d.rowid, l.position").map((r) => [r.day, r.code]);
  b.issue = () => b.rows("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND status = 'draft'").forEach(({ id }) => b.must('issue_invoice', { invoiceId: id }));
  /** A draft made before the change shows VAT on a day outside the duty: nobody can issue it (US-A05.12) until a person takes the code away. */
  b.correct = (now) => b.rows("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND status = 'draft'").forEach(({ id }) => {
    const before = b.rows('SELECT id FROM journal_entry WHERE workspace_id = ?').length;
    assert.equal(b.run('issue_invoice', { invoiceId: id }).error, 'vat_outside_duty');
    assert.equal(b.rows('SELECT id FROM journal_entry WHERE workspace_id = ?').length, before);
    const on = now.method === 'none' ? (day) => day < '2027-01-01' : (day) => day >= '2027-01-01';
    const lines = deps.store.db.prepare('SELECT description, quantity_milli AS quantityMilli, unit_price_minor AS unitPriceMinor, supply_date AS supplyDate, tax_code AS taxCode FROM document_line WHERE document_id = ? ORDER BY position').all(id);
    b.must('update_document', { documentId: id, patch: { lines: lines.map((l) => ({ ...l, taxCode: on(l.supplyDate) ? l.taxCode : 'none' })) } });
  });
  b.moved = (number) => b.rows(`SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '${number}'`)[0].v;
  b.turnover = (periodStart, periodEnd) => b.must('vat_return', { periodStart, periodEnd }).lines.find((l) => l.code === '200').baseMinor;
  return b;
}
const serie = (b, extra = {}) =>
  b.must('create_recurring_schedule', { contactId: b.contactId, lines: [{ description: 'Wartung', unitPriceMinor: 120000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-12-01', autoIssue: true, ...extra }).schedule.id;

/** A project with hours at 150.00 whose account of hours holds UST81. */
function project(b, extra = {}) {
  b.must('update_account', { accountId: b.acc('3400'), vatCodeDefault: 'UST81' });
  const projectId = b.must('project_create', { name: 'Umbau', contactId: b.contactId, ...extra }).project.id;
  b.must('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01' });
  return projectId;
}

/** An order of 100.00 placed in December, received and billed on `day`. */
function orderBilledOn(b, day) {
  const vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }).contact.id;
  const itemId = b.must('create_item', { name: 'Montage', kind: 'service', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  const poId = b.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId, description: 'Montage', qty: 1, unitPriceRappen: 10000 }] }).po.id;
  b.must('po_send', { poId });
  b.at(day);
  const locationId = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  b.must('receipt_record', { poId, locationId, lines: [{ poLineId: b.rows('SELECT id FROM po_line WHERE workspace_id = ?')[0].id, qty: 1 }] });
  b.must('po_bill_draft', { poId, billDate: day, expenseAccountId: b.acc('4400') });
  b.must('post_vendor_bill', { vendorBillId: b.rows('SELECT id FROM vendor_bill WHERE workspace_id = ?')[0].id });
  return 0 - b.moved('1170');
}

// --- what the repair does right and no test held ------------------------------------------------------------------

for (const [name, from, to, december, january] of [['enters', NONE, EFF, 'none', 'UST81'], ['leaves', EFF, NONE, 'UST81', 'none']]) {
  test(`a book that ${name}: the preview of a Serie billed ahead shows each month as the run bills it`, () => {
    const b = book(from, to);
    b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
    const scheduleId = serie(b, { prebillPeriods: 2 });
    const preview = b.must('preview_recurring_invoice', { scheduleId });
    b.must('run_due_recurring');
    assert.deepEqual(preview.lines.map((l) => [l.supplyDate, l.taxCode]), [['2026-12-01', december], ['2027-01-01', january]]);
    assert.deepEqual([b.lines(), b.moved('2200')], [preview.lines.map((l) => [l.supplyDate, l.taxCode]), preview.taxMinor]);
  });

  test(`a book that ${name}: an expense of December on the invoice of January goes by its own day, beside hours of January`, () => {
    const b = book(from, to);
    const projectId = project(b);
    b.at('2027-01-05');
    const hour = b.must('time_log', { userId: 'u', projectId, startedAt: '2027-01-04T09:00:00.000Z', minutes: 60 }).entry.id;
    b.must('time_submit', { period: '2027-01' });
    b.must('time_approve', { entryIds: [hour] });
    const source = 'critic-expense';
    registerRebillSource({
      name: source,
      list: () => [{ source, id: 'x1', projectId, contactId: b.contactId, day: '2026-12-10', description: 'Material', currency: 'CHF', costMinor: 4000, purchaseTaxCode: 'VST-M', passThrough: false }],
      claim: () => [], linked: () => [], repoint: () => {}, release: () => [],
    });
    try {
      b.must('billing_generate_invoice', { contactId: b.contactId, timeEntryIds: [hour], rebill: [{ source, id: 'x1' }] });
    } finally {
      unregisterRebillSource(source);
    }
    assert.deepEqual(b.lines(), [['2027-01-04', january], ['2026-12-10', december]]);
  });

  test(`a book that ${name}: a Mandat paid in advance bills the hours over December beside the fee of January, each by its day`, () => {
    const b = book(from, to);
    const projectId = project(b);
    const retainerId = b.must('retainer_create', { contactId: b.contactId, projectId, period: 'monthly', feeRappen: 10000, includedHours: 1, startsOn: '2026-12-01', taxCode: 'UST81', feeTiming: 'advance' }).retainer.id;
    b.must('retainer_generate_invoice', { retainerId, periodKey: '2026-12' });
    const hours = b.must('time_log', { userId: 'u', projectId, startedAt: '2026-12-04T09:00:00.000Z', minutes: 180 }).entry.id;
    b.must('time_submit', { period: '2026-12' });
    b.must('time_approve', { entryIds: [hours] });
    b.at('2027-01-05');
    b.must('retainer_generate_invoice', { retainerId, periodKey: '2027-01' });
    assert.deepEqual(b.lines(), [['2026-12-31', december], ['2027-01-31', january], ['2026-12-04', december]]);
  });
}

test('an order of December that arrives in January holds the input code of a book that enters on the 1 January', () => {
  assert.equal(orderBilledOn(book(NONE, EFF), '2027-01-05'), 810);
});

test('a book with a method and no answer about its registration, one method throughout: its Serie keeps the VAT', () => {
  const b = book(METHOD_ALONE);
  serie(b);
  b.must('run_due_recurring');
  assert.deepEqual([b.lines(), b.moved('2200')], [[['2026-12-01', 'UST81']], 9720]);
});

// --- findings, L1 to L5 --------------------------------------------------------------------------------------

test('L1: a book with a method and no answer about its registration, Saldo from the 1 January: December keeps its VAT and stands in its return', () => {
  const b = book(METHOD_ALONE, SALDO);
  serie(b);
  b.must('run_due_recurring');
  assert.deepEqual([b.lines(), b.moved('2200'), b.turnover('2026-10-01', '2026-12-31')], [[['2026-12-01', 'UST81']], 9720, 120000]);
});

test('L1: the same book leaves the MWST on the 1 January: January without VAT', () => {
  const b = book(METHOD_ALONE, NONE);
  serie(b);
  b.must('run_due_recurring');
  b.at('2027-01-05');
  b.must('run_due_recurring');
  assert.deepEqual(b.lines(), [['2026-12-01', 'UST81'], ['2027-01-01', 'none']]);
});

for (const [name, from, to, day] of [['enters, billed in December', NONE, EFF, '2026-12-21'], ['leaves, billed in January', EFF, NONE, '2027-01-05']]) {
  test(`L2: an order of December in a book that ${name}: no input VAT on a day the book is not registered`, () => {
    assert.equal(orderBilledOn(book(from, to), day), 0);
  });
}

test('L3: a yearly Serie from July, registered from the 1 January, billed in arrears: its months of 2027 are not billed without VAT unsaid', () => {
  const b = book(NONE, EFF);
  serie(b, { interval: 'yearly', anchorDate: '2026-07-01', billingTiming: 'arrears' });
  b.at('2027-07-01');
  const [result] = b.must('run_due_recurring').results;
  assert.deepEqual([result.outcome, result.error, b.lines()], ['failed', 'vat_change_in_period', []]);
});

test('L3: the preview of such a Serie refuses with the same word, and a Serie without MWST on purpose is billed', () => {
  const b = book(EFF, NONE);
  const scheduleId = serie(b, { interval: 'yearly', anchorDate: '2026-07-01', billingTiming: 'arrears' });
  const refused = b.run('preview_recurring_invoice', { scheduleId });
  assert.deepEqual([refused.ok, refused.error, refused.periodKey, refused.periodEnd], [false, 'vat_change_in_period', '2026-07-01', '2027-06-30']);
  b.at('2027-07-01');
  serie(b, { interval: 'yearly', anchorDate: '2026-07-01', billingTiming: 'arrears', lines: [{ description: 'Miete', unitPriceMinor: 120000, taxCode: 'none' }] });
  assert.deepEqual(b.must('run_due_recurring').results.map((r) => [r.outcome, r.error]), [['failed', 'vat_change_in_period'], ['issued', undefined]]);
  // The way out: skip the period, and the Serie goes on.
  b.must('skip_recurring_period', { scheduleId, period: '2026-07-01', reason: 'Zwei Positionen von Hand' });
  assert.deepEqual(b.must('run_due_recurring').results.filter((r) => r.error === 'vat_change_in_period'), []);
});

test('L4: a Serie saved without a code before the registration, billed ahead over the 1 January: the preview says what the run says', () => {
  let scheduleId;
  const b = book(NONE, EFF, (early) => {
    early.must('settings_set', { key: 'recurring.prebill', value: 'on' });
    scheduleId = serie(early, { prebillPeriods: 2, lines: [{ description: 'Wartung', unitPriceMinor: 120000 }] });
  });
  const preview = b.run('preview_recurring_invoice', { scheduleId });
  assert.equal(preview.ok, b.must('run_due_recurring').results[0].outcome === 'issued');
});

test('L5: a book that left the MWST bills December in January: the VAT it shows stands in the last return', { todo: 'L5' }, () => {
  const b = book(EFF, NONE);
  serie(b);
  b.at('2027-01-05');
  b.must('run_due_recurring');
  assert.deepEqual([b.moved('2200'), b.turnover('2026-10-01', '2026-12-31')], [9720, 120000]);
});

// --- the twelfth look: what the second repair does right and no test held --------------------------------------

/** An order of `qty` at 100.00 each with VST-M, placed on 05.12.2026, one piece received on each day, then one draft of what arrived, posted. */
function orderReceived(b, deliveries, billDate) {
  const vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', address: { line1: 'Weg 1', zip: '8000', city: 'Musterort', country: 'CH' } }).contact.id;
  const itemId = b.must('create_item', { name: 'Montage', kind: 'service', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  const po = b.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId, description: 'Montage', qty: deliveries.length, unitPriceRappen: 10000 }] }).po;
  b.must('po_send', { poId: po.id });
  const locationId = b.must('stock_location_upsert', { name: 'Lager' }).location.id;
  const poLineId = b.rows('SELECT id FROM po_line WHERE workspace_id = ?')[0].id;
  for (const day of deliveries) {
    b.at(day);
    b.must('receipt_record', { poId: po.id, locationId, lines: [{ poLineId, qty: 1 }] });
  }
  b.at(billDate);
  b.must('po_bill_draft', { poId: po.id, billDate, expenseAccountId: b.acc('4400') });
  b.rows('SELECT id FROM vendor_bill WHERE workspace_id = ?').forEach(({ id }) => b.must('post_vendor_bill', { vendorBillId: id }));
  return { inputVat: 0 - b.moved('1170'), cost: 0 - b.moved('4400'), owed: b.moved('2000') };
}

for (const [name, from, to, inputVat] of [['enters', NONE, EFF, 0], ['leaves', EFF, NONE, 810]]) {
  test(`a book that ${name}: an order delivered in December and billed in January goes by the delivery, not by the day of the bill`, () => {
    assert.equal(orderReceived(book(from, to), ['2026-12-20'], '2027-01-08').inputVat, inputVat);
  });

  test(`a book that ${name}: a weekly Serie stops at the week over New Year, and once that is skipped the next one bills by its day`, () => {
    const b = book(from, to);
    const scheduleId = serie(b, { interval: 'weekly', anchorDate: '2026-12-21' });
    b.at('2027-01-05');
    const tick = () => b.must('run_due_recurring').results.map((r) => [r.periodKey, r.outcome, r.error]);
    assert.deepEqual(tick(), [['2026-12-21', 'issued', undefined], ['2026-12-28', 'failed', 'vat_change_in_period']]);
    b.must('skip_recurring_period', { scheduleId, period: '2026-12-28', reason: 'Von Hand' });
    assert.deepEqual(tick(), [['2026-12-28', 'skipped', undefined], ['2027-01-04', 'issued', undefined]]);
    assert.deepEqual(b.lines(), [['2026-12-21', inputVat === 0 ? 'none' : 'UST81'], ['2027-01-04', inputVat === 0 ? 'UST81' : 'none']]);
  });
}

test('a period that ends on the 31 December lies on one side: ten days from the 22nd are billed', () => {
  const b = book(NONE, EFF);
  serie(b, { interval: 'custom', customDays: 10, anchorDate: '2026-12-22' });
  b.at('2027-01-05');
  b.must('run_due_recurring');
  assert.deepEqual(b.lines(), [['2026-12-22', 'none'], ['2027-01-01', 'UST81']]);
});

test('a one-off line with VAT on a Serie without: the week over New Year is refused for it too', () => {
  const b = book(EFF, NONE);
  const scheduleId = serie(b, { interval: 'weekly', anchorDate: '2026-12-28', lines: [{ description: 'Miete', unitPriceMinor: 10000, taxCode: 'none' }] });
  b.must('update_recurring_schedule', { scheduleId, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  b.at('2026-12-28');
  assert.deepEqual([b.run('preview_recurring_invoice', { scheduleId }).error, b.must('run_due_recurring').results[0].error], ['vat_change_in_period', 'vat_change_in_period']);
});

test('one method throughout: a yearly Serie over New Year is billed as before, also without an answer about the registration', () => {
  for (const method of [NONE, EFF, METHOD_ALONE]) {
    const b = book(method);
    serie(b, { interval: 'yearly', anchorDate: '2026-07-01' });
    b.must('run_due_recurring');
    assert.deepEqual([b.lines(), b.moved('2200')], [[['2026-07-01', 'UST81']], 9720]);
  }
});

// --- findings of the twelfth look, M1 to M4 --------------------------------------------------------------------

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  test(`M1: a book that ${name}: one piece delivered in December and one in January, one draft: each by its own delivery`, () => {
    assert.equal(orderReceived(book(from, to), ['2026-12-20', '2027-01-05'], '2027-01-08').inputVat, 810);
  });
}

for (const [name, from, to, day] of [['enters, delivered in December', NONE, EFF, '2026-12-20'], ['leaves, delivered in January', EFF, NONE, '2027-01-05']]) {
  test(`M2: a book that ${name}: the supplier is owed the VAT of the order, and what cannot be deducted is cost`, () => {
    assert.deepEqual(orderReceived(book(from, to), [day], day), { inputVat: 0, cost: 10810, owed: 10810 });
  });
}

test('M3: billed ahead, a later period lies over the change: nothing goes out, the later period is named, and once it is skipped the ones before it are billed', () => {
  const b = book(EFF, NONE);
  b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
  const scheduleId = serie(b, { interval: 'weekly', anchorDate: '2026-12-07', prebillPeriods: 4 });
  b.at('2026-12-07');
  const seen = (input) => b.must('run_due_recurring', input).results.map((r) => [r.periodKey, r.outcome, r.error]);
  const refused = [['2026-12-07', 'failed', 'vat_change_in_period_ahead']];
  assert.deepEqual([seen({ dryRun: true }), seen()], [refused, refused]);
  const preview = b.run('preview_recurring_invoice', { scheduleId });
  assert.deepEqual([preview.error, preview.periodKey], ['vat_change_in_period_ahead', '2026-12-28']);
  assert.equal(b.must('get_recurring_schedule', { scheduleId }).upcoming[0].error, 'vat_change_in_period_ahead');
  b.must('skip_recurring_period', { scheduleId, period: '2026-12-28', reason: 'Von Hand' });
  b.must('run_due_recurring');
  assert.deepEqual(b.lines(), [['2026-12-07', 'UST81'], ['2026-12-14', 'UST81'], ['2026-12-21', 'UST81']]);
});

test('M4: the dry run of «Fällige bis» does not call a period due that the run refuses', () => {
  const b = book(NONE, EFF);
  serie(b, { interval: 'yearly', anchorDate: '2026-07-01' });
  assert.notEqual(b.must('run_due_recurring', { dryRun: true }).results[0].outcome, 'due');
});

// --- the thirteenth look: a draft that was made before the change was recorded (N1, N2), and one-off lines ------------------------

/** The December of a Serie whose draft waits in a locked month; the change is recorded only then, and the month opened again. */
function draftBeforeTheChange(from, to, extra) {
  const b = book(from);
  b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
  const scheduleId = serie(b, { anchorDate: '2026-12-15', ...extra });
  b.at('2026-12-21');
  b.must('close_month', { period: '2026-12' });
  assert.equal(b.must('run_due_recurring').results[0].outcome, 'skipped_locked');
  b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  b.must('reopen_month', { period: '2026-12' });
  return { b, scheduleId };
}

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  test(`N1: a book that ${name}: a draft that bills three periods ahead, the change recorded while it waits: no period is billed twice`, () => {
    const { b, scheduleId } = draftBeforeTheChange(from, to, { interval: 'weekly', anchorDate: '2026-12-21', prebillPeriods: 3 });
    b.must('run_due_recurring');
    b.at('2027-01-05');
    b.must('run_due_recurring');
    b.run('skip_recurring_period', { scheduleId, period: '2026-12-28', reason: 'Von Hand' });
    b.must('run_due_recurring');
    const days = b.lines().map(([day]) => day);
    assert.deepEqual(days, [...new Set(days)]);
  });

  test(`N2: a book that ${name}: a person issued the draft of a period over the change: the run settles it, as the dry run says`, () => {
    const { b } = draftBeforeTheChange(from, to, {});
    if (to.method !== 'none') b.correct(to);
    b.issue();
    const seen = (input) => b.must('run_due_recurring', input).results.map((r) => [r.periodKey, r.outcome]);
    assert.deepEqual([seen({ dryRun: true }), seen()], [[['2026-12-15', 'issued']], [['2026-12-15', 'issued']]]);
  });

  test(`a book that ${name}: a one-off line goes by the day of the period it is billed with, comes back from a discarded draft, and is billed once`, () => {
    const b = book(from, to);
    b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
    const scheduleId = serie(b, { autoIssue: false, prebillPeriods: 2 });
    b.must('update_recurring_schedule', { scheduleId, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 5000, taxCode: 'UST81' }] });
    const [december, january] = from === NONE ? ['none', 'UST81'] : ['UST81', 'none'];
    const agree = () => {
      const preview = b.must('preview_recurring_invoice', { scheduleId }).lines.map((l) => [l.supplyDate, l.taxCode]);
      b.must('run_due_recurring');
      assert.deepEqual(b.lines(), preview);
      return preview;
    };
    assert.deepEqual(agree(), [['2026-12-01', december], ['2026-12-01', december], ['2027-01-01', january]]);
    b.must('transition_document', { documentId: b.rows("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'")[0].id, to: 'cancelled' });
    b.at('2027-02-02');
    assert.deepEqual(agree(), [['2027-02-01', january], ['2027-02-01', january], ['2027-03-01', january]]);
    b.issue();
    b.at('2027-04-02');
    b.must('run_due_recurring');
    assert.equal(b.lines().length, 5);
  });
}

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  test(`N1: a book that ${name}: months billed ahead on a waiting draft are settled with it, and a skip in between is refused`, () => {
    const { b, scheduleId } = draftBeforeTheChange(from, to, { anchorDate: '2026-12-15', prebillPeriods: 3 });
    const skip = b.run('skip_recurring_period', { scheduleId, period: '2027-01-15', reason: 'Von Hand' });
    assert.deepEqual([skip.ok, skip.reason, skip.wayOut], [false, 'draft_waiting', 'cancel_document']);
    b.correct(to);
    b.issue();
    b.must('run_due_recurring');
    b.at('2027-03-20');
    b.must('run_due_recurring');
    assert.deepEqual(b.lines().map(([day]) => day), ['2026-12-15', '2027-01-15', '2027-02-15', '2027-03-15', '2027-04-15', '2027-05-15']);
  });

  test(`N4: a book that ${name}: the coming runs show a one-off line on the invoice after a period over the change`, () => {
    const b = book(from, to);
    const scheduleId = serie(b, { anchorDate: '2026-12-15' });
    b.must('update_recurring_schedule', { scheduleId, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 5000, taxCode: 'UST81' }] });
    const coming = b.must('get_recurring_schedule', { scheduleId }).upcoming;
    assert.deepEqual(coming.slice(0, 3).map((r) => [r.outcome, r.amountMinor]), [['refused', undefined], ['due', 125000], ['due', 120000]]);
  });
}

// --- the fourteenth look: which periods a made invoice settles (O2) ---------------------------------------------------------

/** The periods a run settled as billed, beside the ones that stand on an invoice. */
const settledAndOnPaper = (b) => [
  b.rows("SELECT period_key AS p FROM recurring_run_log WHERE workspace_id = ? AND outcome IN ('drafted', 'issued') ORDER BY period_key").map((r) => r.p),
  b.rows("SELECT DISTINCT l.supply_date AS p FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice' AND d.status <> 'draft' ORDER BY p").map((r) => r.p),
];

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  // Red on develop too: a made draft is settled with the periods the Serie would bill ahead today (part 3 of the design).
  for (const [what, change, holds] of [
    ['billing ahead switched off', (b) => b.must('settings_set', { key: 'recurring.prebill', value: 'off' })],
    ['one period ahead instead of three', (b, scheduleId) => b.must('update_recurring_schedule', { scheduleId, patch: { prebillPeriods: 1 } })],
    ['five instead of three', (b, scheduleId) => b.must('update_recurring_schedule', { scheduleId, patch: { prebillPeriods: 5 } })],
    ['an end day after the first period', (b, scheduleId) => b.must('update_recurring_schedule', { scheduleId, patch: { endDate: '2026-12-21' } })],
    ['nothing changed on the Serie', () => {}, 'holds'],
    ['a draft of an older version, which holds no record', (b) => b.deps.store.db.prepare('UPDATE recurring_schedule SET one_off_draft = NULL').run(), 'holds'],
  ]) {
    test(`a book that ${name}: the draft waits over the change, ${what}: settled is what stands on the invoice, once, as the dry run says`, () => {
      const { b, scheduleId } = draftBeforeTheChange(from, to, { interval: 'weekly', anchorDate: '2026-12-21', prebillPeriods: 3 });
      change(b, scheduleId);
      const [dry] = b.must('run_due_recurring', { dryRun: true }).results;
      const [stuck] = b.must('run_due_recurring').results;
      assert.deepEqual([stuck.outcome, stuck.error], ['failed', 'vat_outside_duty']);
      b.correct(to);
      b.issue();
      const run = b.must('run_due_recurring').results.map((r) => r.periodKey);
      assert.deepEqual([dry.prebilledPeriods, run], [['2026-12-21', '2026-12-28', '2027-01-04'], ['2026-12-21', '2026-12-28', '2027-01-04']]);
      assert.deepEqual(b.must('run_due_recurring').results, []);
      b.at('2027-01-20');
      b.must('run_due_recurring');
      const [settled, paper] = settledAndOnPaper(b);
      assert.deepEqual(settled, paper);
      assert.deepEqual(b.lines().length, paper.length);
    });
  }
}

test('O2: a Serie without a code, billed ahead before the registration, its invoice issued by a person: the run settles it, as the dry run says', () => {
  const { b } = draftBeforeTheChange(NONE, EFF, { prebillPeriods: 3, lines: [{ description: 'Wartung', unitPriceMinor: 120000 }] });
  b.issue();
  const seen = (input) => b.must('run_due_recurring', input).results.map((r) => [r.periodKey, r.outcome]);
  assert.deepEqual(seen({ dryRun: true }), seen());
});

// --- the fifteenth look: what a draft covers is not what its lines say after a person edited them (P1) ---

/** A weekly draft that waits in the locked December, `act` on it, another draft made since on the 22nd, the rhythm set back, and the runs to 20.01.2027. */
function anotherDraftSince(from, to, act) {
  const b = book(from, to);
  b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
  const scheduleId = serie(b, { interval: 'weekly', anchorDate: '2026-12-21', prebillPeriods: 3 });
  const anchor = (anchorDate) => b.must('update_recurring_schedule', { scheduleId, patch: { anchorDate } });
  b.at('2026-12-21');
  b.must('close_month', { period: '2026-12' });
  b.must('run_due_recurring');
  const documentId = b.rows("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'")[0].id;
  anchor('2026-12-22');
  b.must('run_due_recurring', { until: '2026-12-22', confirm: true });
  anchor('2026-12-21');
  b.must('reopen_month', { period: '2026-12' });
  act(b, documentId);
  return b;
}

for (const [name, method] of [['never had the MWST', NONE], ['has one method throughout', EFF]]) {
  test(`P1: a book that ${name}: a person puts one Leistungsdatum on every line of the draft and issues it: no week is billed twice`, () => {
    const b = anotherDraftSince(method, undefined, (book, documentId) => {
      const lines = book.rows("SELECT l.description, l.unit_price_minor AS unitPriceMinor, l.tax_code AS taxCode FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.rowid = (SELECT MIN(rowid) FROM document) ORDER BY l.position");
      assert.equal(lines.length, 3);
      book.must('update_document', { documentId, patch: { lines: lines.map((l) => ({ ...l, supplyDate: '2026-12-21' })) } });
      book.must('issue_invoice', { invoiceId: documentId });
    });
    b.must('run_due_recurring');
    b.at('2027-01-20');
    b.must('run_due_recurring');
    const words = b.rows("SELECT l.description AS t FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice'").map((r) => r.t);
    assert.deepEqual(words, [...new Set(words)]);
  });
}

// --- the sixteenth look: the way out of a refusal further ahead, as the words of the Studio say it (Q1) -----------------------------------

for (const [name, from, to] of [['enters', NONE, EFF], ['leaves', EFF, NONE]]) {
  /** A weekly Serie from 07.12.2026, four ahead: the fourth week lies over the change, and the run refuses the first three with it. */
  const refusedAhead = () => {
    const b = book(from, to);
    b.must('settings_set', { key: 'recurring.prebill', value: 'on' });
    const scheduleId = serie(b, { interval: 'weekly', anchorDate: '2026-12-07', prebillPeriods: 4 });
    const tick = (day) => {
      b.at(day);
      return b.must('run_due_recurring').results.map((r) => [r.periodKey, r.outcome, r.error]);
    };
    assert.deepEqual(tick('2026-12-07'), [['2026-12-07', 'failed', 'vat_change_in_period_ahead']]);
    // The one skip button of the Studio (`skipNext` in Recurring.tsx) sends the next period of the Serie, whatever refused.
    const skipNext = () => b.must('skip_recurring_period', { scheduleId, period: b.must('get_recurring_schedule', { scheduleId }).schedule.nextRunDate, reason: 'Von Hand' });
    return { b, scheduleId, tick, skipNext };
  };

  test(`a book that ${name}: one period ahead bills the weeks before the change, the next one is skipped, and billing ahead goes on after it`, () => {
    const { b, scheduleId, tick, skipNext } = refusedAhead();
    const ahead = (prebillPeriods) => b.must('update_recurring_schedule', { scheduleId, patch: { prebillPeriods } });
    ahead(1);
    ['2026-12-07', '2026-12-14', '2026-12-21'].forEach(tick);
    assert.deepEqual(tick('2026-12-28'), [['2026-12-28', 'failed', 'vat_change_in_period']]);
    skipNext();
    ahead(4);
    tick('2027-01-05');
    assert.deepEqual(b.lines().map(([day]) => day), ['2026-12-07', '2026-12-14', '2026-12-21', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
  });
}
