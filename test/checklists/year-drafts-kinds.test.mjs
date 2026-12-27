// @ts-check
/**
 * What `YEAR_RECORDS` claims, acted out through the verbs (G22 §11.6, D334).
 *
 * For each kind that holds a year: a record of the year's last day waits, the year refuses to close and names the kind,
 * the way out clears it, the year closes. For the tables that hold none because their day is chosen when they are booked,
 * or because the next run replaces them: the year closes over them and they are booked afterwards. Every figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { HOLDING_RECORDS, YEAR_DRAFT_KINDS, YEAR_RECORDS } from '../../dist/core/checklists/yearDrafts.js';
import { camt, MAIN_IBAN } from '../banking/bank-inbox-support.mjs';
import { book as openBook, c } from '../support/year-end-book.mjs';

/** The answers are read by name, so a book is untyped here. @typedef {any} Book */
const book = /** @type {(options: any) => Book} */ (openBook);

/** @typedef {{ name: string, fiscalYearStart: string | undefined, year: string, first: string, last: string, closing: string }} Year */

const nextDay = (/** @type {string} */ d) => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);

/** The two business years every kind is held to: the calendar year and one from April. @type {[Year, Year]} */
const YEARS = [
  { name: 'calendar year', fiscalYearStart: undefined, year: '2026', first: '2026-01-01', last: '2026-12-31', closing: '2027-05-15' },
  { name: 'year from April', fiscalYearStart: '04-01', year: '2026', first: '2026-04-01', last: '2027-03-31', closing: '2027-05-15' },
];

/** @param {Year} y @param {{ beside?: Book }} [more] */
function world(y, more = {}) {
  const b = book({ at: y.last, ...(y.fiscalYearStart === undefined ? {} : { fiscalYearStart: y.fiscalYearStart }), ...more });
  b.post(y.first, '1020', '3200', 1000);
  return b;
}

const vendor = (/** @type {Book} */ b) => b.must('create_contact', { type: 'company', name: 'Muster Lieferant GmbH', partyRole: 'vendor' }).contact.id;

/** An article with stock in the main store, received on `day`. @param {Book} b @param {string} day */
function article(b, day) {
  const itemId = b.must('create_item', { name: 'Schraube', defaultUnitPriceMinor: 1000, trackStock: true }).item.id;
  const locationId = b.must('inventory_ensure_default_location').location.id;
  b.must('inventory_move', { itemId, locationId, qty: 12, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: day });
  return { itemId, locationId };
}

/** A receipt against a sent order. @param {Book} b @param {string} day @param {{ inspectionStatus?: string, post?: boolean }} [how] */
function receipt(b, day, { inspectionStatus, post = false } = {}) {
  const { itemId, locationId } = article(b, day);
  const { poId } = b.must('po_upsert', { supplierContactId: vendor(b), lines: [{ itemId, qty: 6, unitPriceRappen: 10_000 }] });
  b.must('po_send', { poId });
  const poLineId = b.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(b.workspaceId, poId).id;
  const grId = b.must('goods_receipt_create', { poId, receivedAt: day, defaultLocationId: locationId }).goodsReceipt.id;
  b.must('goods_receipt_upsert_lines', { grId, ops: [{ op: 'add', poLineId, qty: 4, ...(inspectionStatus === undefined ? {} : { inspectionStatus }) }] });
  if (post) b.must('goods_receipt_post', { grId });
  return { grId, lineId: b.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ?').get(b.workspaceId, grId).id };
}

const bill = (/** @type {Book} */ b, /** @type {string} */ billDate, more = {}) =>
  b.must('create_vendor_bill', { vendorId: vendor(b), billDate, currency: 'CHF', amountMinor: c(120), expenseAccountId: b.acc('6500'), vendorReference: 'LG-17', ...more }).vendorBillId;

/** A claim with its lines, `[day, category]` each. @param {Book} b @param {string[][]} lines */
function claim(b, lines, submit = false) {
  b.must('settings_set', { key: 'spesen.self_approval', value: 'allow_with_reason' });
  const contactId = b.must('create_contact', { type: 'person', name: 'Muster Person', partyRole: 'vendor' }).contact.id;
  const made = b.must('hr_employee_upsert', { employee: { firstName: 'Anna', lastName: 'Muster', contactId, startsOn: '2026-01-01', employmentPct: 100 } });
  const claimId = b.must('expense_claim_create', { employeeId: made.employee?.id ?? made.employeeId, title: 'Reise' }).claimId;
  for (const [expenseDate, category] of lines) b.must('expense_line_upsert', { claimId, line: { expenseDate, category, amountMinor: 2000, description: 'Beleg' } });
  if (submit) b.must('expense_claim_submit', { claimId });
  return claimId;
}
/** An expense kind that goes to the payroll: it is never booked with the claim. */
const commute = (/** @type {Book} */ b) => b.must('expense_category_upsert', { category: { id: 'commute', label: 'Arbeitsweg', accountNumber: '6200', lohnausweisClass: 'salary' } });
const APPROVE = { confirm: true, confirmNotClaimant: true, confirmSelfApproval: true, reason: 'geprüft' };

/** An invented source with its template, and its file. @param {Book} b @param {string} system @param {string} number */
function saleSource(b, system, number) {
  const source = { system, processor: 'kasse' };
  const clearing = b.must('create_account', { number, name: `Durchlaufkonto ${system}`, type: 'asset' }).accountId;
  const kinds = { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null }, processing_fee: { action: 'book', accountId: b.acc('6500'), taxCode: null } };
  b.must('set_settlement_template', { ...source, clearingAccountId: clearing, kinds });
  const feed = (/** @type {any[]} */ ...events) =>
    b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events: events.map((e) => ({ kind: 'sale', currency: 'CHF', amount: '50.00', net: '50.00', vat: { amount: '0.00' }, ...e })) } }).events;
  return { source, feed };
}

/** A sale of `day` that came in a table beside the feed of an invented shop: it waits for a word (A43 §2a). @param {Book} b @param {string} day */
function secondReading(b, day) {
  const source = { system: 'ladenblick', processor: 'kasse' };
  const sale = (/** @type {string} */ id, /** @type {any} */ more = {}) => ({ id, kind: 'sale', day, currency: 'CHF', amount: '50.00', net: '50.00', vat: null, ...more });
  const clearing = b.must('create_account', { number: '1096', name: 'Durchlaufkonto Laden', type: 'asset' }).accountId;
  b.must('set_settlement_template', { ...source, clearingAccountId: clearing, kinds: { sale: { action: 'book', accountId: b.acc('3200'), taxCode: null } } });
  const feed = (/** @type {any[]} */ events) => b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events } });
  feed([sale('s-1')]);
  assert.equal(feed([sale('t-1', { amount: '70.00', net: '70.00', refs: { tableReading: '0123456789abcdef', tableIdRecipe: 'nummer' } })]).events[0].reason, 'reading_waits');
  return { reading: { ...source, reading: 'table:0123456789abcdef' }, id: 't-1' };
}

/**
 * One recipe or more per holding kind: make the waiting record of `day`, hand back its way out.
 * @type {Record<string, any>}
 */
const HOLDS = {
  journal_entry: {
    draft: (b, day) => {
      const { entryId } = b.must('save_draft', b.entry(day, '6000', '1020', 50));
      return () => b.must('delete_draft', { entryId });
    },
  },
  accrual: {
    draft: (b, day) => {
      const { accrual } = b.must('accrual_create', { kind: 'accrued_expense', periodEnd: day, amountMinor: c(500), contraAccount: '6500', description: 'Strom' });
      return () => b.must('accrual_discard', { accrualId: accrual.id });
    },
  },
  provision: {
    draft: (b, day) => {
      const { provision } = b.must('provision_create', { reason: 'garantie', periodEnd: day, amountMinor: c(300), provisionAccount: '2600', expenseAccount: '6500', description: 'Garantiefälle' });
      return () => b.must('provision_discard', { provisionId: provision.id });
    },
  },
  vendor_bill: {
    'by its bill date': (b, day) => {
      const vendorBillId = bill(b, day);
      return () => b.must('void_vendor_bill', { vendorBillId });
    },
    'by the day it came in': (b, day) => {
      b.must('settings_set', { key: 'bills.vat_period_date', value: 'received_date' });
      const vendorBillId = bill(b, '2026-04-02', { receivedDate: day });
      return () => b.must('void_vendor_bill', { vendorBillId });
    },
  },
  vendor_credit: {
    draft: (b, day) => {
      const correctsBillId = bill(b, '2026-04-02');
      b.must('post_vendor_bill', { vendorBillId: correctsBillId });
      const { vendorCreditId } = b.must('create_vendor_credit', { correctsBillId, creditDate: day, amountMinor: c(20) });
      return () => b.must('void_vendor_credit', { vendorCreditId });
    },
  },
  expense_claim: {
    draft: (b, day) => {
      b.must('settings_set', { key: 'spesen.posting_date', value: 'last_expense_day' });
      const claimId = claim(b, [['2026-04-02', 'meals'], [day, 'meals']]);
      return () => b.must('expense_claim_cancel', { claimId });
    },
    submitted: (b, day) => {
      b.must('settings_set', { key: 'spesen.posting_date', value: 'last_expense_day' });
      const claimId = claim(b, [[day, 'meals'], ['2026-04-02', 'meals']], true);
      return () => {
        // Handing it back is no way out: it is a draft again and still waits.
        b.must('expense_claim_return', { claimId, reason: 'Beleg fehlt' });
        assert.deepEqual(kindsOf(b.call('close_year', { year: '2026' })), ['expense_claim']);
        b.must('expense_claim_submit', { claimId });
        b.must('expense_claim_reject', { claimId });
      };
    },
  },
  inventory_valuation_run: {
    draft: (b, day) => {
      article(b, day);
      const { run } = b.must('inventory_valuation_create', { asOf: day });
      return () => b.must('inventory_valuation_discard', { runId: run.id });
    },
  },
  stocktake_session: {
    open: (b, day) => {
      article(b, day);
      const { session } = b.must('stock_stocktake_open', { frozenAt: day });
      return () => b.must('stock_stocktake_cancel', { sessionId: session.id });
    },
  },
  cycle_count_session: {
    open: (b, day) => {
      article(b, day);
      const { session } = b.must('inventory_stocktake_create', { type: 'full', freezeAt: day });
      return () => b.must('inventory_stocktake_cancel', { sessionId: session.id });
    },
    'counted, in review': (b, day) => {
      const { itemId, locationId } = article(b, day);
      const { session } = b.must('inventory_stocktake_create', { type: 'full', freezeAt: day });
      b.must('inventory_stocktake_count', { sessionId: session.id, lines: [{ itemId, locationId, countedQty: 10 }] });
      return () => b.must('inventory_stocktake_cancel', { sessionId: session.id });
    },
  },
  goods_receipt_doc: {
    draft: (b, day) => {
      const { grId } = receipt(b, day);
      return () => b.must('goods_receipt_cancel', { grId });
    },
    // A held line of a receipt that is itself a draft is counted with the receipt, not beside it.
    'draft with a held line': (b, day) => {
      const { grId } = receipt(b, day, { inspectionStatus: 'pending' });
      return () => b.must('goods_receipt_cancel', { grId });
    },
  },
  goods_receipt_doc_line: {
    'held for inspection': (b, day) => {
      const { grId, lineId } = receipt(b, day, { inspectionStatus: 'pending', post: true });
      return () => b.must('goods_receipt_reject_lines', { grId, lineIds: [lineId], reason: 'beschädigt' });
    },
  },
  supplier_return: {
    'cancelled': (b, day) => {
      const { grId, lineId } = receipt(b, day, { post: true });
      const { supplierReturn, returnId } = b.must('supplier_return_create', { grId, returnDate: day, reasonCode: 'defective', lines: [{ grLineId: lineId, qty: 1 }] });
      return () => b.must('supplier_return_cancel', { returnId: supplierReturn?.id ?? returnId });
    },
    'given another day': (b, day) => {
      const { grId, lineId } = receipt(b, day, { post: true });
      const { supplierReturn, returnId } = b.must('supplier_return_create', { grId, returnDate: day, reasonCode: 'defective', lines: [{ grLineId: lineId, qty: 1 }] });
      return () => b.must('supplier_return_update', { returnId: supplierReturn?.id ?? returnId, returnDate: '2027-05-14' });
    },
  },
  landed_cost_voucher: {
    draft: (b, day) => {
      const { lineId } = receipt(b, day, { post: true });
      const { voucher } = b.must('landed_cost_voucher_create', {
        costLines: [{ componentType: 'freight', amountMinor: 4000 }], targetGrLineIds: [lineId],
        inventoryAccountId: b.acc('1200'), clearingAccountId: b.acc('2300'), effectiveDate: day, allocationMethod: 'by_value',
      });
      return () => b.must('landed_cost_voucher_cancel', { voucherId: voucher.id });
    },
  },
  reconciliation_match: {
    'typed by hand': (b, day) => {
      const { bankAccountId } = b.must('create_bank_account', { name: 'Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: b.acc('1020') });
      const { credit } = b.must('record_incoming_credit', { bankAccountId, amountMinor: c(108), valueDate: day, payerName: 'Zahler AG' });
      return () => b.must('override_qr_match', { creditId: credit.creditId, action: 'dismiss', confirmed: true });
    },
  },
  settlement_reading_row: {
    'without a word': (b, day) => {
      const row = secondReading(b, day);
      return () => b.must('state_settlement_reading', { ...row.reading, answer: 'never' });
    },
    'with its word and not booked': (b, day) => {
      const row = secondReading(b, day);
      b.must('state_settlement_reading', { ...row.reading, answer: 'beside', book: false });
      return () => b.must('state_settlement_reading', { ...row.reading, answer: 'never' });
    },
    'taken in by hand and not booked': (b, day) => {
      const row = secondReading(b, day);
      b.must('state_settlement_reading', { ...row.reading, answer: 'never' });
      b.must('answer_settlement_rows', { ...row.reading, answer: 'take_in', ids: [row.id], book: false });
      return () => b.must('answer_settlement_rows', { ...row.reading, answer: 'seen', ids: [row.id] });
    },
  },
  settlement_feed_event: {
    'waits for a word about two sources': (b, day) => {
      saleSource(b, 'erstladen', '1097').feed({ id: 'e-1', day });
      const { source, feed } = saleSource(b, 'zweitladen', '1098');
      assert.equal(feed({ id: 'z-1', day })[0].reason, 'pair_waits');
      return () => b.must('answer_settlement_sale', { ...source, eventIds: ['z-1'], answer: 'left_out', reason: 'Doppelt gezeigt' });
    },
    'carries the number of an invoice': (b, day) => {
      b.must('vat_seed_defaults');
      b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
      b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
      const customerId = b.must('create_contact', { partyRole: 'customer', name: 'Käufer Muster AG' }).contact.id;
      const invoiceId = b.must('create_document', { type: 'invoice', contactId: customerId, currency: 'CHF', dueDate: day, lines: [{ description: 'Stuhl', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81', supplyDate: day }] }).document.id;
      b.must('issue_invoice', { invoiceId });
      const { number } = b.must('get_document', { documentId: invoiceId }).document;
      const { source, feed } = saleSource(b, 'erstladen', '1097');
      assert.equal(feed({ id: 'e-1', day, document: { type: null, number } })[0].reason, 'invoice_waits');
      return () => b.must('answer_settlement_sale', { ...source, eventIds: ['e-1'], answer: 'left_out', reason: 'Bar bezahlt' });
    },
    'a kind the template asks a person about': (b, day) => {
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      assert.equal(feed({ id: 'd-1', kind: 'other', day, amount: '-3.00', net: '-3.00', vat: null })[0].reason, 'needs_attention');
      return () => b.must('set_settlement_event_ignored', { ...source, eventId: 'd-1', ignored: true, reason: 'Schon erfasst' });
    },
    'a sale whose VAT the template has no code for': (b, day) => {
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      feed({ id: 'd-1', day, amount: '50.00', net: '46.25', vat: { amount: '3.75' } });
      return () => b.must('set_settlement_event_ignored', { ...source, eventId: 'd-1', ignored: true, reason: 'Schon erfasst' });
    },
    'a fee once ignored and taken back': (b, day) => {
      b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      const fee = { id: 'd-1:fee', kind: 'processing_fee', day, amount: '-1.00', net: '-1.00', vat: null };
      b.must('lock_period', { period: day.slice(0, 7), kind: 'soft', reason: 'zu' });
      feed(fee);
      const mark = (/** @type {boolean} */ ignored) => b.must('set_settlement_event_ignored', { ...source, eventId: 'd-1:fee', ignored, ...(ignored ? { reason: 'Schon erfasst' } : {}) });
      mark(true);
      feed(fee);
      mark(false);
      return () => mark(true);
    },
    'a sale no payout can book, its clearing account archived': (b, day) => {
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      feed({ id: 'd-1', day });
      b.must('archive_account', { accountId: b.acc('1099') });
      return () => b.must('set_settlement_event_ignored', { ...source, eventId: 'd-1', ignored: true, reason: 'Schon erfasst' });
    },
    'refused by a locked month': (b, day) => {
      b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      b.must('lock_period', { period: day.slice(0, 7), kind: 'soft', reason: 'zu' });
      assert.equal(feed({ id: 'd-1', day })[0].code, 'period_locked');
      return () => b.must('answer_settlement_sale', { ...source, eventIds: ['d-1'], answer: 'left_out', reason: 'Bar bezahlt' });
    },
    'a row of a second reading, taken in by its word and refused by a locked month': (b, day) => {
      b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
      const row = secondReading(b, day);
      b.must('lock_period', { period: day.slice(0, 7), kind: 'soft', reason: 'zu' });
      assert.equal(b.must('state_settlement_reading', { ...row.reading, answer: 'beside' }).refused[0].code, 'period_locked');
      return () => b.must('answer_settlement_sale', { system: row.reading.system, processor: row.reading.processor, eventIds: [row.id], answer: 'left_out', reason: 'Steht schon im Feed' });
    },
    'a fee refused by a locked month': (b, day) => {
      b.must('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only' });
      const { source, feed } = saleSource(b, 'drittladen', '1099');
      b.must('lock_period', { period: day.slice(0, 7), kind: 'soft', reason: 'zu' });
      assert.equal(feed({ id: 'd-1:fee', kind: 'processing_fee', day, amount: '-1.00', net: '-1.00', vat: null })[0].code, 'period_locked');
      return () => b.must('set_settlement_event_ignored', { ...source, eventId: 'd-1:fee', ignored: true, reason: 'Schon erfasst' });
    },
  },
};

const kindsOf = (/** @type {any} */ res) => (res.kinds ?? []).map((/** @type {any} */ k) => k.kind);
const VARIANTS = Object.entries(HOLDS).flatMap(([kind, ways]) => Object.entries(ways).map(([name, make]) => ({ kind, name, make })));

test('every holding kind is acted out below, and nothing else is', () => {
  assert.deepEqual(Object.keys(HOLDS), [...YEAR_DRAFT_KINDS]);
});

for (const y of YEARS) {
  for (const { kind, name, make } of VARIANTS) {
    test(`${kind} (${name}) of the last day holds the ${y.name}; its way out lets it close`, () => {
      const b = world(y);
      const out = make(b, y.last);
      b.goTo(y.closing);
      const before = b.journal();
      const refused = b.call('close_year', { year: y.year });
      assert.deepEqual(
        { error: refused.error, count: refused.count, kinds: refused.kinds, setting: refused.setting },
        { error: 'year_has_drafts', count: 1, kinds: [{ kind, count: 1, oldest: y.last, dated: y.last }], setting: 'closing.year_open_drafts' },
      );
      // The other door: a proposal of an agent is checked before it is filed.
      const asAgent = handleRest('close_year', { workspaceId: b.workspaceId, year: y.year, idempotencyKey: 'agent-1' }, { ...b.deps, actor: 'agent' });
      assert.deepEqual([asAgent.body.error, kindsOf(asAgent.body)], ['year_has_drafts', [kind]]);
      assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n, 0);
      assert.equal(b.journal(), before, 'a refusal books nothing');
      out();
      // Another sale of the same shops may wait for its payout: that is asked, and holds nothing (`payout-sales-seen.test.mjs`).
      const { payoutSales } = b.must('closing_get', { period: y.year });
      assert.equal(b.must('close_year', { year: y.year, ...(payoutSales === null ? {} : { payoutSalesSeen: payoutSales }) }).ok, true);
    });

    test(`${kind} (${name}) of the first day of the next year does not hold the ${y.name}`, () => {
      const b = world(y);
      const day = nextDay(y.last);
      b.goTo(day);
      make(b, day);
      b.goTo(y.closing);
      b.must('close_year', { year: y.year });
    });
  }
}

test('one company\'s records never hold the year of another beside it', () => {
  const y = YEARS[0];
  const full = world(y);
  const beside = world(y, { beside: full });
  // The same choice in both companies, so a claim read across the border would hold a day here too.
  beside.must('settings_set', { key: 'spesen.posting_date', value: 'last_expense_day' });
  // `expense_claim` and `vendor_bill` switch a setting of this company only.
  for (const ways of Object.values(HOLDS)) Object.values(ways)[0](full, y.last);
  full.goTo(y.closing);
  beside.goTo(y.closing);
  const before = full.journal();
  const refused = full.call('close_year', { year: y.year });
  assert.deepEqual(kindsOf(refused), [...YEAR_DRAFT_KINDS], 'every kind at once, in the order of the record');
  assert.equal(refused.count, refused.kinds.reduce((/** @type {number} */ n, /** @type {any} */ k) => n + k.count, 0));
  beside.must('close_year', { year: y.year });
  assert.equal(full.journal(), before);

  // The setting on allow: the year closes over all of them, and each still waits.
  const waiting = () => YEAR_DRAFT_KINDS.map((k) => HOLDING_RECORDS[k].waiting(full.context()).length);
  const held = waiting();
  full.must('settings_set', { key: 'closing.year_open_drafts', value: 'allow' });
  full.must('close_year', { year: y.year });
  assert.deepEqual(waiting(), held);
});

test('a payout of a second reading holds nothing: its bank line books it', () => {
  const y = YEARS[0];
  const b = world(y);
  const { reading, id } = secondReading(b, y.last);
  const to = (/** @type {string} */ n) => ({ action: 'book', accountId: b.acc(n), taxCode: null });
  b.must('set_settlement_template', { system: reading.system, processor: reading.processor, clearingAccountId: b.acc('1096'), kinds: { sale: to('3200'), bank_payout: to('1020') } });
  b.must('import_settlement', { settlement: { schema: 'till-settlement/v1', source: { system: reading.system, processor: reading.processor }, currency: 'CHF', events: [{ id: 't-p', kind: 'bank_payout', day: y.last, currency: 'CHF', amount: '-70.00', net: '-70.00', vat: null, refs: { tableReading: '0123456789abcdef', tableIdRecipe: 'nummer' } }] } });
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM settlement_reading_row WHERE workspace_id = ? AND kind = 'bank_payout' AND state = 'waiting'").get(b.workspaceId).n, 1);
  assert.deepEqual(HOLDING_RECORDS.settlement_reading_row.waiting(b.context()).length, 1, id);
});

test('the guided year: the point «Keine Entwürfe» and the seal name the same kinds, and only days inside the year count', () => {
  const y = YEARS[1];
  const b = world(y);
  const out = [HOLDS.stocktake_session.open(b, y.last), HOLDS.journal_entry.draft(b, y.first)];
  HOLDS.journal_entry.draft(b, '2026-03-31');
  b.goTo('2027-04-01');
  HOLDS.vendor_bill['by its bill date'](b, '2027-04-01');
  b.goTo(y.closing);
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: y.year });
  const point = () => b.must('checklist_get', { runId }).items.find((/** @type {any} */ i) => i.itemId === 'no_drafts');
  const kinds = [{ kind: 'journal_entry', count: 1, oldest: y.first, dated: y.first }, { kind: 'stocktake_session', count: 1, oldest: y.last, dated: y.last }];
  assert.deepEqual([point().status, point().checkResult], ['open', { key: 'no_drafts_in_year', passed: false, count: 2, detail: { kinds } }]);
  for (const way of out) way();
  assert.deepEqual([point().status, point().checkResult.count], ['done', 0]);
});

test('the seal at the end of the guided year asks too, with its point «Keine Entwürfe» set aside', () => {
  const y = YEARS[0];
  const b = world(y);
  const out = HOLDS.stocktake_session.open(b, y.last);
  b.goTo(y.closing);
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: y.year });
  const items = () => /** @type {any[]} */ (b.must('checklist_get', { runId }).items);
  const seal = () => items().find((i) => i.itemId === 'year_sealed');
  b.must('checklist_item_skip', { runId, itemId: 'no_drafts', reason: 'Probe' });
  /** The few rows nobody may set aside. @type {Record<string, () => unknown>} */
  const acts = {
    statements_signed: () => b.must('checklist_item_complete', { runId, itemId: 'statements_signed', evidence: { kind: 'statements_signoff' } }),
    soft_lock_on_year: () => b.must('lock_period', { period: y.year, kind: 'soft' }),
    gv_approved: () => b.must('checklist_item_complete', { runId, itemId: 'gv_approved', evidence: { kind: 'gv_attestation', ref: '2027-03-20' } }),
  };
  for (let round = 0; seal().blockedBy !== null; round += 1) {
    assert.ok(round < 100, `still blocked by ${seal().blockedBy}`);
    // The first open row the blocking one waits for, itself when it waits for none.
    let row = items().find((i) => i.itemId === seal().blockedBy);
    while (row.blockedBy !== null) row = items().find((i) => i.itemId === row.blockedBy);
    (acts[row.itemId] ?? (() => b.must('checklist_item_skip', { runId, itemId: row.itemId, reason: 'Probe' })))();
  }
  const refused = b.call('close_year', { year: y.year, runId });
  assert.deepEqual([refused.error, kindsOf(refused)], ['year_has_drafts', ['stocktake_session']]);
  out();
  b.must('close_year', { year: y.year, runId });
});

test('the month close keeps its own reading: journal drafts alone, everything up to the month end', () => {
  const y = YEARS[0];
  const b = world(y);
  HOLDS.stocktake_session.open(b, y.last);
  HOLDS.journal_entry.draft(b, '2026-11-30');
  b.goTo('2027-01-10');
  const { runId } = b.must('checklist_start', { templateId: 'month_close', period: '2026-12' });
  const point = b.must('checklist_get', { runId }).items.find((/** @type {any} */ i) => i.itemId === 'no_drafts');
  assert.deepEqual([point.checkResult.key, point.checkResult.count], ['no_drafts', 1]);
});

// --- a claim that waits on no day of its own ---------------------------------------------------------------------------

test('an expense claim with no line that books holds nothing, whatever its lines are dated', () => {
  const y = YEARS[0];
  const b = world(y);
  b.must('settings_set', { key: 'spesen.posting_date', value: 'last_expense_day' });
  commute(b);
  const claimId = claim(b, [[y.last, 'commute']], true);
  const classes = b.db.prepare('SELECT DISTINCT lohnausweis_class AS k FROM expense_line WHERE workspace_id = ? AND claim_id = ?').all(b.workspaceId, claimId);
  assert.deepEqual(classes.map((r) => r.k), ['salary'], 'the line goes to the payroll');
  claim(b, []);
  b.goTo(y.closing);
  b.must('close_year', { year: y.year });
});

test('an accrual of the year before holds the year its reversal falls into', () => {
  const b = book({ at: '2026-12-31' });
  b.post('2026-06-01', '1020', '3200', 1000);
  HOLDS.accrual.draft(b, '2026-12-31');
  b.goTo('2027-12-31');
  b.post('2027-06-01', '1020', '3200', 500);
  b.goTo('2028-02-01');
  b.must('settings_set', { key: 'closing.year_open_drafts', value: 'allow' });
  b.must('close_year', { year: '2026' });
  b.must('settings_set', { key: 'closing.year_open_drafts', value: 'refuse' });
  assert.deepEqual(b.call('close_year', { year: '2027' }).kinds, [{ kind: 'accrual', count: 1, oldest: '2027-01-01', dated: '2026-12-31' }]);
});

test('an accrual or a provision dated inside a month is counted by the step of that month and stands in its list, the first day too', () => {
  const y = YEARS[0];
  for (const [kind, day] of /** @type {[string, string][]} */ ([['accrual', '2026-06-15'], ['accrual', '2026-06-01'], ['provision', '2026-06-15'], ['provision', '2026-06-01']])) {
    const b = world(y);
    const beside = world(y, { beside: b });
    const out = HOLDS[kind].draft(b, day);
    HOLDS[kind].draft(b, '2026-05-31');
    HOLDS[kind].draft(b, '2026-07-01');
    HOLDS[kind].draft(beside, day);
    b.goTo(y.closing);
    const dated = b.call('close_year', { year: y.year }).kinds;
    assert.deepEqual(dated, [{ kind, count: 3, oldest: '2026-05-31', dated: '2026-05-31' }]);
    const step = () => b.must('closing_get', { period: '2026-06' }).steps.find((/** @type {any} */ s) => s.stepId === 'accruals');
    const listed = (/** @type {any} */ days) => b.must(`${kind}_list`, days)[`${kind}s`].map((/** @type {any} */ r) => r.periodEnd);
    assert.deepEqual([step().state, step().code, step().detail.drafts], ['open', 'drafts', 1], `${kind} ${day}`);
    assert.deepEqual(listed({ periodStart: '2026-06-01', periodEnd: '2026-06-30' }), [day]);
    assert.deepEqual(listed({ periodEnd: '2026-06-30' }), [], 'a period end alone stays that one day');
    assert.deepEqual(listed({ periodStart: '2026-06-01' }), ['2026-07-01', day], 'open to the end without one');
    assert.deepEqual(b.call(`${kind}_list`, { periodStart: 'Juni' }).error, 'invalid_input');
    out();
    assert.equal(step().detail.drafts, 0);
  }
});

test('the day a kind leads to is the one its first record is dated: on the 1st the day itself, not the month before', () => {
  const y = YEARS[0];
  const b = world(y);
  HOLDS.accrual.draft(b, '2026-06-01');
  b.goTo(y.closing);
  assert.deepEqual(b.call('close_year', { year: y.year }).kinds, [{ kind: 'accrual', count: 1, oldest: '2026-06-01', dated: '2026-06-01' }]);
});

test('a credit that came with a bank line is the bank line\'s, not a kind of its own', () => {
  const y = YEARS[0];
  const b = world(y);
  const { bankAccountId } = b.must('create_bank_account', { name: 'Kontokorrent', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: b.acc('1020') });
  b.must('import_camt', { bankAccountId, xml: camt({ statementId: 'S1', closingMinor: 10800, from: '2026-12-01', to: '2026-12-31', entries: [{ ref: 'C', amountMinor: 10800, cd: 'CRDT', date: '2026-12-15' }] }) });
  const open = b.db.prepare("SELECT value_date FROM reconciliation_match WHERE workspace_id = ? AND status = 'open'").all(b.workspaceId);
  assert.equal(open.length, 1, 'the import put the credit into the queue');
  b.goTo(y.closing);
  b.must('close_year', { year: y.year });
});

test('a day that carries a time counts by its calendar day', () => {
  const y = YEARS[0];
  const b = world(y);
  HOLDS.goods_receipt_doc.draft(b, y.last);
  // No verb writes one: a row from elsewhere.
  b.db.prepare("UPDATE goods_receipt_doc SET received_at = received_at || 'T18:00:00.000Z' WHERE workspace_id = ?").run(b.workspaceId);
  b.goTo(y.closing);
  assert.deepEqual(b.call('close_year', { year: y.year }).kinds, [{ kind: 'goods_receipt_doc', count: 1, oldest: y.last, dated: y.last }]);
});

test('a claim is dated by its last line, a line for the payroll included, as its approval books it', () => {
  const y = YEARS[0];
  const b = world(y);
  b.must('settings_set', { key: 'spesen.posting_date', value: 'last_expense_day' });
  commute(b);
  const claimId = claim(b, [['2026-12-01', 'meals'], ['2026-12-20', 'commute']], true);
  b.goTo(y.closing);
  assert.deepEqual(b.call('close_year', { year: y.year }).kinds, [{ kind: 'expense_claim', count: 1, oldest: '2026-12-20', dated: '2026-12-20' }]);
  const approved = b.must('expense_claim_approve', { claimId, ...APPROVE });
  assert.equal(b.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(b.workspaceId, approved.postedEntryId).date, '2026-12-20');
  b.must('close_year', { year: y.year });
});

test('a bill waits on the day that books it: the bill date, or the day it came in where the company says so', () => {
  const y = YEARS[0];
  const b = world(y);
  b.goTo('2027-01-04');
  const vendorBillId = bill(b, '2026-12-30', { receivedDate: '2027-01-04' });
  b.goTo(y.closing);
  assert.deepEqual(kindsOf(b.call('close_year', { year: y.year })), ['vendor_bill']);
  b.must('settings_set', { key: 'bills.vat_period_date', value: 'received_date' });
  b.must('close_year', { year: y.year });
  const { entryId } = b.must('post_vendor_bill', { vendorBillId });
  assert.equal(b.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(entryId).date, '2027-01-04');
});

// --- the tables that hold no year --------------------------------------------------------------------------------------

/**
 * The year closes over the record, and it is booked afterwards.
 * @type {Record<string, any>}
 */
const BOOKED_AFTER = {
  document: (b) => {
    b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const contactId = b.must('create_contact', { type: 'company', name: 'Muster Kunde AG', partyRole: 'customer' }).contact.id;
    const { document } = b.must('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-12-31', lines: [{ description: 'Beratung', unitPriceMinor: 100_000, taxCode: null }] });
    return () => b.must('issue_invoice', { invoiceId: document.id });
  },
  delivery_note: (b) => {
    const { itemId, locationId } = article(b, '2026-12-01');
    const order = b.must('sales_order_create', { lines: [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000 }] }).salesOrder.id;
    b.must('sales_order_confirm', { salesOrderId: order });
    const { deliveryNote } = b.must('delivery_note_create', { salesOrderId: order, locationId });
    return () => b.must('delivery_note_issue', { deliveryNoteId: deliveryNote.id });
  },
  dunning_run: (b) => {
    b.must('set_creditor_profile', { creditorName: 'Jahresend Muster GmbH', address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' } });
    b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    b.must('set_dunning_config', { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: b.acc('3600') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }] });
    const contactId = b.must('create_contact', { type: 'company', name: 'Muster Kunde AG', partyRole: 'customer' }).contact.id;
    b.goTo('2026-10-01');
    const { document } = b.must('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-10-31', lines: [{ description: 'Beratung', unitPriceMinor: 100_000, taxCode: null }] });
    b.must('issue_invoice', { invoiceId: document.id });
    b.goTo('2026-12-31');
    const { runId } = b.must('propose_dunning_run', {});
    return () => b.must('issue_dunning_run', { runId, confirmed: true });
  },
  asset: (b) => {
    const { assetId } = asset(b);
    return () => b.must('asset_acquire', { assetId, date: '2027-05-15', acquisitionCostRappen: 200_000, creditAccountId: b.acc('1020') });
  },
};

/** @param {Book} b */
function asset(b) {
  const { category } = b.must('asset_category_create', {
    code: 'M1', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: b.acc('1500'), glAccumDeprAccountId: b.acc('1509'), glDeprExpenseAccountId: b.acc('6800'),
  });
  return { assetId: b.must('asset_create', { categoryId: category.id, name: 'Fräse', acquisitionDate: '2026-12-01', acquisitionCostRappen: 200_000 }).asset.id };
}

test('every table answered `day_at_booking` or `replaced` is acted out below', () => {
  const named = (/** @type {string} */ reason) => [...YEAR_RECORDS].filter(([, a]) => !a.holds && a.reason === reason).map(([t]) => t);
  assert.deepEqual(named('day_at_booking'), Object.keys(BOOKED_AFTER));
  assert.deepEqual(named('replaced'), ['asset_depreciation_run']);
});

for (const [table, make] of Object.entries(BOOKED_AFTER)) {
  test(`${table}: the year closes over a waiting one, and it is booked in the new year`, () => {
    const y = YEARS[0];
    const b = world(y);
    const later = make(b);
    b.goTo(y.closing);
    b.must('close_year', { year: y.year });
    const sealedJournal = JSON.parse(b.journal());
    later();
    const after = JSON.parse(b.journal());
    assert.deepEqual(after.slice(0, sealedJournal.length), sealedJournal);
    assert.deepEqual(after.slice(sealedJournal.length).filter((/** @type {any} */ l) => l.date <= y.last), []);
    // The delivery note moves stock and books no entry; the others leave one in the new year.
    if (table === 'delivery_note') {
      const moved = b.db.prepare("SELECT substr(MAX(moved_at), 1, 10) AS day FROM stock_movement WHERE workspace_id = ? AND qty < 0").get(b.workspaceId).day;
      assert.equal(moved, y.closing);
    } else assert.ok(after.length > sealedJournal.length, 'an entry in the new year');
  });
}

test('expense_claim on the day of its approval (the default): the year closes over it, and the approval books the new year', () => {
  const y = YEARS[0];
  const b = world(y);
  const claimId = claim(b, [[y.last, 'meals']], true);
  b.goTo(y.closing);
  b.must('close_year', { year: y.year });
  const approved = b.must('expense_claim_approve', { claimId, ...APPROVE });
  assert.equal(b.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(approved.postedEntryId).date, y.closing);
});

test('asset_depreciation_run: a draft is no longer needed after the close, the next run charges its months', () => {
  const y = YEARS[0];
  const b = world(y);
  const { assetId } = asset(b);
  b.must('asset_acquire', { assetId, date: '2026-12-01', acquisitionCostRappen: 200_000, creditAccountId: b.acc('1020') });
  b.goTo(y.closing);
  const draft = b.must('asset_depreciation_run_create', { period: '2026' }).run;
  b.must('close_year', { year: y.year });
  assert.equal(b.call('asset_depreciation_run_post', { runId: draft.id }).error, 'period_locked');
  const next = b.must('asset_depreciation_run_create', { period: '2027-01' }).run;
  const months = b.db.prepare('SELECT SUM(amount_rappen) AS n FROM asset_depreciation_line WHERE run_id = ?').get(next.id).n;
  const one = b.db.prepare('SELECT SUM(amount_rappen) AS n FROM asset_depreciation_line WHERE run_id = ?').get(draft.id).n;
  assert.ok(one > 0 && months > one, `the 2026 months (${one}) are in the January run (${months})`);
  b.must('asset_depreciation_run_post', { runId: next.id });
});
