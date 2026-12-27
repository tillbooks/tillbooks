/**
 * A00 §12 (US-A00.7, row sales-terms): HOW the days of a Zahlungsfrist are counted, `days`, `month_end_days` or
 * `days_month_end`, on the company, a contact, an order and a purchase order. Held here:
 *
 *  1. the arithmetic, against dates worked out by hand and against a second calculation that shares no line with it;
 *  2. OFF IS TODAY: a contact with days and no rule keeps its due date whatever the company's rule is, and no answer
 *     names a rule nobody set;
 *  3. every path derives through it: issue, order, bill, bill from a purchase order, recurring, import, migration;
 *  4. what is printed and what the QR-bill states stay true to the two dates;
 *  5. an issued due date never moves, refusals write nothing, and one company never reads another's rule.
 *
 * Synthetic by construction: invented parties, amounts and dates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveDueDate, dueDateByRule, getCompanyProfile, PAYMENT_TERMS_MAX_DAYS, PAYMENT_TERMS_RULES } from '../../dist/core/setup/index.js';
import { getAction } from '../../dist/api/registry.js';
import { buildQrBill } from '../../dist/core/sales/index.js';
import { book } from './so-w0-support.mjs';

const LINE = { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const at = (day) => `${day}T09:00:00.000Z`;

/** A second calculation, by counting single days on a calendar written out here: no Date object, no month arithmetic. */
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const lengthOf = (y, m) => (m === 2 ? (leap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
function stepDays(iso, n) {
  let [y, m, d] = iso.split('-').map(Number);
  for (let i = 0; i < n; i++) {
    d++;
    if (d > lengthOf(y, m)) {
      d = 1;
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
const endOf = (iso) => {
  const [y, m] = iso.split('-').map(Number);
  return `${y}-${String(m).padStart(2, '0')}-${lengthOf(y, m)}`;
};
const counted = {
  days: (day, n) => stepDays(day, n),
  month_end_days: (day, n) => stepDays(endOf(day), n),
  days_month_end: (day, n) => endOf(stepDays(day, n)),
};

function invoice(w, input = {}) {
  const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [LINE], idempotencyKey: w.key('d'), ...input });
  return d.document.id;
}
const issued = (w, id) => w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }) && w.must('get_document', { documentId: id }).document;
const contact = (w, input) => w.must('create_contact', { partyRole: 'customer', name: `Kunde ${w.key('n')}`, idempotencyKey: w.key('c'), ...input }).contact;
const setCompany = (w, days, rule) => w.must('update_company_profile', { defaultPaymentTermsDays: days, ...(rule === undefined ? {} : { defaultPaymentTermsRule: rule }) });

// --- 1. The arithmetic ----------------------------------------------------------------------------------------

test('the three rules on dates worked out by hand: 28, 29, 30 and 31 days, the 31st, a year end, the longest term', () => {
  const grid = [
    // [document date, days, month_end_days, days_month_end]
    ['2026-01-15', 30, '2026-03-02', '2026-02-28'],
    ['2026-01-31', 0, '2026-01-31', '2026-01-31'],
    ['2026-01-31', 30, '2026-03-02', '2026-03-31'],
    ['2026-01-01', 0, '2026-01-31', '2026-01-31'],
    ['2026-02-10', 0, '2026-02-28', '2026-02-28'],
    ['2028-02-10', 0, '2028-02-29', '2028-02-29'],
    ['2028-01-31', 30, '2028-03-01', '2028-03-31'],
    ['2028-01-30', 30, '2028-03-01', '2028-02-29'],
    ['2026-04-30', 30, '2026-05-30', '2026-05-31'],
    ['2026-04-05', 10, '2026-05-10', '2026-04-30'],
    ['2026-12-31', 0, '2026-12-31', '2026-12-31'],
    ['2026-12-15', 30, '2027-01-30', '2027-01-31'],
    ['2026-12-01', 60, '2027-03-01', '2027-01-31'],
    ['2026-01-31', 365, '2027-01-31', '2027-01-31'],
    ['2027-03-01', 365, '2028-03-30', '2028-02-29'],
  ];
  for (const [day, days, monthEnd, daysMonthEnd] of grid) {
    assert.equal(dueDateByRule(day, days, 'month_end_days'), monthEnd, `${day} + ${days} from the month end`);
    assert.equal(dueDateByRule(day, days, 'days_month_end'), daysMonthEnd, `${day} + ${days}, then the month end`);
  }
});

test('every day of a leap year and of the year after it, over the usual terms, agrees with counting on a calendar', () => {
  let day = '2028-01-01';
  for (let i = 0; i < 731; i++) {
    for (const days of [0, 1, 10, 28, 30, 31, 45, 60, 90, PAYMENT_TERMS_MAX_DAYS]) {
      for (const rule of PAYMENT_TERMS_RULES) assert.equal(dueDateByRule(day, days, rule), counted[rule](day, days), `${day} ${days} ${rule}`);
    }
    day = stepDays(day, 1);
  }
  assert.equal(day, '2030-01-01');
});

test('a date that cannot be read comes back as it was given, and an unknown stored rule counts plain days', () => {
  assert.equal(dueDateByRule('kein Datum', 30, 'month_end_days'), 'kein Datum');
  assert.deepEqual(deriveDueDate({ documentDate: '2026-01-15', contactTermsDays: 30, contactTermsRule: 'quarter_end' }), { dueDate: '2026-02-14', source: 'contact', days: 30 });
});

// --- 2. Off is today ------------------------------------------------------------------------------------------

test('days and rule come from ONE step: a contact with days and no rule never takes the rule of the company', () => {
  const doc = '2026-01-15';
  assert.deepEqual(deriveDueDate({ documentDate: doc, contactTermsDays: 30, workspaceDefaultDays: 10, workspaceDefaultRule: 'month_end_days' }), { dueDate: '2026-02-14', source: 'contact', days: 30 });
  assert.deepEqual(deriveDueDate({ documentDate: doc, contactTermsDays: 0, workspaceDefaultDays: 10, workspaceDefaultRule: 'month_end_days' }), { dueDate: doc, source: 'contact', days: 0 });
  // A rule without its days is no terms at all, so the next step decides, with its own rule.
  assert.deepEqual(deriveDueDate({ documentDate: doc, contactTermsDays: null, contactTermsRule: 'month_end_days', workspaceDefaultDays: 10 }), { dueDate: '2026-01-25', source: 'workspace', days: 10 });
  assert.deepEqual(deriveDueDate({ documentDate: doc, contactTermsDays: null, contactTermsRule: 'month_end_days' }), { dueDate: doc, source: 'document_date', days: 0 });
  assert.deepEqual(deriveDueDate({ documentDate: doc, workspaceDefaultDays: 30, workspaceDefaultRule: 'days_month_end' }), { dueDate: '2026-02-28', source: 'workspace', days: 30, rule: 'days_month_end' });
});

test('a book that never sets a rule answers without the word, stores NULL, and an old contact keeps its date under a company rule', () => {
  const w = book({ at: at('2026-01-15') });
  const own = contact(w, { paymentTermsDays: 30 });
  assert.equal('paymentTermsRule' in own, false);
  assert.equal('defaultPaymentTermsRule' in getCompanyProfile(w.ctx).profile, false);
  const order = w.must('sales_order_create', { contactId: own.id, lines: [LINE], paymentTermsDays: 10, idempotencyKey: w.key('o') }).salesOrder;
  assert.equal('paymentTermsRule' in order, false);
  const set = w.store.db.prepare('SELECT (SELECT COUNT(*) FROM contact WHERE payment_terms_rule IS NOT NULL) + (SELECT COUNT(*) FROM workspace WHERE default_payment_terms_rule IS NOT NULL) AS n').get();
  assert.equal(set.n, 0);

  setCompany(w, 10, 'month_end_days');
  assert.equal(issued(w, invoice(w, { contactId: own.id })).dueDate, '2026-02-14', 'its own 30 days, counted as before');
  // Naming plain days is the same as naming nothing: it is stored as NULL and not answered.
  const plain = contact(w, { paymentTermsDays: 30, paymentTermsRule: 'days' });
  assert.equal('paymentTermsRule' in plain, false);
  assert.equal(w.store.db.prepare('SELECT payment_terms_rule AS r FROM contact WHERE id = ?').get(plain.id).r, null);
});

// --- 3. Every path --------------------------------------------------------------------------------------------

test('an invoice falls due by the contact\'s rule, else by the company\'s, and the date on it never moves again', () => {
  const w = book({ at: at('2026-01-15') });
  const own = contact(w, { paymentTermsDays: 30, paymentTermsRule: 'month_end_days' });
  assert.equal(own.paymentTermsRule, 'month_end_days');
  const none = contact(w, {});
  setCompany(w, 30, 'days_month_end');
  assert.equal(getCompanyProfile(w.ctx).profile.defaultPaymentTermsRule, 'days_month_end');
  const a = invoice(w, { contactId: own.id });
  const b = invoice(w, { contactId: none.id });
  assert.equal(issued(w, a).dueDate, '2026-03-02');
  assert.equal(issued(w, b).dueDate, '2026-02-28');
  // A date the person typed wins.
  assert.equal(issued(w, invoice(w, { contactId: own.id, dueDate: '2026-02-01' })).dueDate, '2026-02-01');

  w.must('update_contact', { contactId: own.id, patch: { paymentTermsRule: null } });
  setCompany(w, null);
  assert.equal(w.must('get_document', { documentId: a }).document.dueDate, '2026-03-02');
  assert.equal(w.must('get_document', { documentId: b }).document.dueDate, '2026-02-28');
});

test('the draft\'s sheet shows the date its issue will store', () => {
  const w = book({ at: at('2026-01-31') });
  const own = contact(w, { paymentTermsDays: 0, paymentTermsRule: 'month_end_days' });
  setCompany(w, 30, 'month_end_days');
  const words = (id) => JSON.stringify(w.must('document_sheet', { documentId: id }));
  assert.ok(words(invoice(w, { contactId: own.id })).includes('31.01.2026'));
  assert.ok(words(invoice(w, { contactId: contact(w, {}).id })).includes('02.03.2026'));
});

test('an order carries its rule onto its invoice, frozen there with the days', () => {
  const w = book({ at: at('2026-01-15') });
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], paymentTermsDays: 10, paymentTermsRule: 'month_end_days', idempotencyKey: w.key('o') }).salesOrder;
  assert.equal(o.paymentTermsRule, 'month_end_days');
  w.must('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: w.key('k') });
  const inv = w.must('sales_order_invoice', { salesOrderId: o.id, idempotencyKey: w.key('i') }).invoiceId;
  const held = w.must('get_document', { documentId: inv }).document;
  assert.deepEqual([held.paymentTermsDays, held.paymentTermsRule], [10, 'month_end_days'], 'the draft says the terms its issue counts with');
  // The contact and the company say other things: the order's own terms win.
  w.must('update_contact', { contactId: w.contactId, patch: { paymentTermsRule: 'days_month_end' } });
  assert.equal(issued(w, inv).dueDate, '2026-02-10');

  // An order with days of its own and no rule counts plain days, whatever the contact's rule is.
  const plain = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], paymentTermsDays: 10, idempotencyKey: w.key('o') }).salesOrder;
  w.must('sales_order_confirm', { salesOrderId: plain.id, idempotencyKey: w.key('k') });
  assert.equal(issued(w, w.must('sales_order_invoice', { salesOrderId: plain.id, idempotencyKey: w.key('i') }).invoiceId).dueDate, '2026-01-25');

  assert.equal('paymentTermsDays' in w.must('get_document', { documentId: invoice(w) }).document, false, 'without an order, none of its own');

  // Editing the rule alone keeps the days; clearing the days clears both.
  const draft = w.must('sales_order_create', { contactId: w.contactId, lines: [LINE], paymentTermsDays: 10, idempotencyKey: w.key('o') }).salesOrder;
  const ruled = w.must('sales_order_update', { salesOrderId: draft.id, paymentTermsRule: 'days_month_end', idempotencyKey: w.key('u') }).salesOrder;
  assert.deepEqual([ruled.paymentTermsDays, ruled.paymentTermsRule], [10, 'days_month_end']);
  const cleared = w.must('sales_order_update', { salesOrderId: draft.id, paymentTermsDays: null, idempotencyKey: w.key('u') }).salesOrder;
  assert.deepEqual([cleared.paymentTermsDays, 'paymentTermsRule' in cleared], [null, false]);
  assert.equal(w.run('sales_order_update', { salesOrderId: draft.id, paymentTermsRule: 'month_end_days', idempotencyKey: w.key('u') }).reason, 'needs_days');
  // A copy of an order takes its terms, the rule with the days.
  const copy = w.must('sales_order_duplicate', { salesOrderId: o.id, idempotencyKey: w.key('dup') }).salesOrder;
  assert.deepEqual([copy.paymentTermsDays, copy.paymentTermsRule], [10, 'month_end_days']);
});

test('a supplier bill without a due date falls due by the supplier\'s rule', () => {
  const w = book({ at: at('2026-01-31') });
  const vendor = contact(w, { partyRole: 'vendor', paymentTermsDays: 30, paymentTermsRule: 'days_month_end' });
  const expense = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(w.workspaceId).id;
  const bill = w.must('create_vendor_bill', { vendorId: vendor.id, billDate: '2026-01-31', amountMinor: 10810, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: expense, idempotencyKey: w.key('b') });
  assert.equal(w.store.db.prepare('SELECT due_date AS d FROM vendor_bill WHERE id = ?').get(bill.vendorBillId).d, '2026-03-31');
});

test('a purchase order takes the supplier\'s days AND rule, prints them in words, and bills by them', () => {
  const w = book({ at: at('2026-01-15') });
  const vendor = contact(w, { partyRole: 'vendor', paymentTermsDays: 30, paymentTermsRule: 'month_end_days' });
  const lines = [{ description: 'Papier', qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M' }];
  const po = w.must('po_upsert', { supplierContactId: vendor.id, lines, idempotencyKey: w.key('po') });
  const read = () => w.must('po_get', { poId: po.poId }).po;
  assert.deepEqual([read().paymentTermsDays, read().paymentTermsRule], [30, 'month_end_days']);
  // Days the caller states never take the supplier's rule.
  const typed = w.must('po_upsert', { supplierContactId: vendor.id, lines, paymentTermsDays: 10, idempotencyKey: w.key('po') });
  assert.equal('paymentTermsRule' in w.must('po_get', { poId: typed.poId }).po, false);

  const pdf = (poId, language) => {
    w.must('po_upsert', { poId, language, idempotencyKey: w.key('po') });
    return Buffer.from(w.must('po_render', { poId }).contentBase64, 'base64').toString('latin1');
  };
  assert.ok(pdf(po.poId, 'de-CH').includes('Zahlungsfrist: 30 Tage ab Monatsende'));
  assert.ok(pdf(po.poId, 'en').includes('Payment terms: 30 days after the end of the month'));
  assert.ok(pdf(typed.poId, 'de-CH').includes('Zahlungsfrist: 10 Tage)'), 'plain days print as before');

  w.must('po_send', { poId: po.poId, idempotencyKey: w.key('s') });
  w.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'purchasing.bill_control', '\"ordered\"', ?, 'owner')")
    .run(w.workspaceId, at('2026-01-15'));
  const drafted = w.must('po_bill_draft', { poId: po.poId, billDate: '2026-01-15', idempotencyKey: w.key('b') });
  assert.equal(w.store.db.prepare('SELECT due_date AS d FROM vendor_bill WHERE id = ?').get(drafted.bills[0].vendorBillId).d, '2026-03-02');
});

test('contacts_import and the payment-terms step of a migration take the rule, and judge it before the first write', () => {
  const w = book({ at: at('2026-01-15') });
  const ok = w.must('contacts_import', { rows: [{ name: 'Import Eins AG', paymentTermsDays: 30, paymentTermsRule: 'month_end_days' }], idempotencyKey: w.key('im') });
  assert.equal(w.must('get_contact', { contactId: ok.createdIds[0] }).contact.paymentTermsRule, 'month_end_days');
  const before = w.store.db.prepare('SELECT COUNT(*) AS n FROM contact').get().n;
  const bad = w.run('contacts_import', { rows: [{ name: 'Import Zwei AG' }, { name: 'Import Drei AG', paymentTermsDays: 30, paymentTermsRule: 'ende' }], idempotencyKey: w.key('im') });
  assert.deepEqual([bad.error, bad.row, bad.field, bad.allowed], ['invalid_import_row', 1, 'paymentTermsRule', [...PAYMENT_TERMS_RULES]]);
  const alone = w.run('contacts_import', { rows: [{ name: 'Import Vier AG', paymentTermsRule: 'month_end_days' }], idempotencyKey: w.key('im') });
  assert.deepEqual([alone.error, alone.field, alone.reason], ['invalid_import_row', 'paymentTermsRule', 'needs_days']);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM contact').get().n, before);
});

// --- 4. What the paper and the QR-bill state ------------------------------------------------------------------

test('the Swico condition states the days between the two dates, so a reader works out the same due date', () => {
  const w = book({ at: at('2026-01-15') });
  w.must('set_creditor_profile', { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '9999', town: 'Musterstadt', country: 'CH' }, iban: 'CH4431999123000889012' });
  const own = contact(w, { paymentTermsDays: 30, paymentTermsRule: 'month_end_days', address: { street: 'Beispielgasse', houseNo: '2', zip: '9998', city: 'Beispielwil', country: 'CH' } });
  const doc = issued(w, invoice(w, { contactId: own.id }));
  const qr = buildQrBill(w.ctx, doc.id);
  assert.equal(qr.ok, true, JSON.stringify(qr));
  const days = Number(/\/40\/0:(\d+)/.exec(JSON.stringify(qr))?.[1]);
  assert.equal(days, 46, '15.01. to 02.03.2026');
  assert.equal(stepDays('2026-01-15', days), doc.dueDate);
});

// --- 5. Refusals, patches, tenancy ----------------------------------------------------------------------------

test('a rule that is unknown or has no days is refused, and nothing of that call is stored', () => {
  const w = book();
  const c = contact(w, {});
  const row = () => ({ ...w.store.db.prepare('SELECT * FROM contact WHERE id = ?').get(c.id) });
  const before = row();
  const unknown = w.run('update_contact', { contactId: c.id, patch: { name: 'Anders AG', paymentTermsDays: 30, paymentTermsRule: 'ultimo' } });
  assert.deepEqual([unknown.error, unknown.field, unknown.allowed], ['invalid_payment_terms_rule', 'paymentTermsRule', [...PAYMENT_TERMS_RULES]]);
  const alone = w.run('update_contact', { contactId: c.id, patch: { name: 'Anders AG', paymentTermsRule: 'month_end_days' } });
  assert.deepEqual([alone.error, alone.reason], ['invalid_payment_terms_rule', 'needs_days']);
  assert.deepEqual(row(), before);
  assert.equal(w.run('create_contact', { partyRole: 'customer', name: 'Neu AG', paymentTermsRule: 'month_end_days', idempotencyKey: w.key('c') }).reason, 'needs_days');

  setCompany(w, null);
  const company = w.run('update_company_profile', { name: 'Anders GmbH', defaultPaymentTermsRule: 'days_month_end' });
  assert.deepEqual([company.error, company.field, company.reason], ['invalid_payment_terms_rule', 'defaultPaymentTermsRule', 'needs_days']);
  assert.equal(getCompanyProfile(w.ctx).profile.name, 'Atelier Feldmann GmbH');
});

test('a patch of the days keeps the rule, a patch of the rule keeps the days, and cleared days take the rule with them', () => {
  const w = book();
  const c = contact(w, { paymentTermsDays: 30, paymentTermsRule: 'month_end_days' });
  const patch = (p) => {
    const r = w.must('update_contact', { contactId: c.id, patch: p }).contact;
    return [r.paymentTermsDays, r.paymentTermsRule ?? null];
  };
  assert.deepEqual(patch({ paymentTermsDays: 10 }), [10, 'month_end_days']);
  assert.deepEqual(patch({ paymentTermsRule: 'days_month_end' }), [10, 'days_month_end']);
  assert.deepEqual(patch({ name: 'Umbenannt AG' }), [10, 'days_month_end']);
  assert.deepEqual(patch({ paymentTermsRule: 'days' }), [10, null]);
  patch({ paymentTermsRule: 'month_end_days' });
  assert.deepEqual(patch({ paymentTermsDays: null }), [null, null]);
  assert.deepEqual(patch({ paymentTermsDays: 5 }), [5, null], 'the cleared rule does not come back with new days');
});

test('a new company takes the rule at its creation, and one company never reads the other\'s', () => {
  const w = book({ at: at('2026-01-15') });
  const deps = { ...w.ctx, origin: undefined };
  const made = getAction('create_workspace').run(deps, { name: 'Nachbar AG', defaultPaymentTermsRule: 'month_end_days', idempotencyKey: 'ws-2' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const theirs = getAction('get_company_profile').run(deps, { workspaceId: made.workspaceId });
  assert.deepEqual([theirs.profile.defaultPaymentTermsDays, theirs.profile.defaultPaymentTermsRule], [30, 'month_end_days']);
  assert.equal('defaultPaymentTermsRule' in getCompanyProfile(w.ctx).profile, false);
  assert.equal(issued(w, invoice(w, { contactId: contact(w, {}).id })).dueDate, '2026-02-14', 'this company counts plain days');
  assert.equal(getAction('create_workspace').run(deps, { name: 'Dritte AG', defaultPaymentTermsDays: null, defaultPaymentTermsRule: 'month_end_days', idempotencyKey: 'ws-3' }).reason, 'needs_days');
});

// --- What other reads say of the terms -------------------------------------------------------------------------

/** The due dates the Liquiditätsplan works with for a Serie and a Mandat of one contact that name no days of their own. */
function forecastDays({ own, company }) {
  const w = book({ at: at('2026-01-05') });
  if (company !== undefined) setCompany(w, ...company);
  const c = contact(w, own ?? {});
  w.must('create_bank_account', { name: 'Kantonalbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id, idempotencyKey: w.key('b') });
  w.must('create_recurring_schedule', { contactId: c.id, interval: 'yearly', anchorDate: '2026-01-15', lines: [{ description: 'Wartung', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('r') });
  w.must('retainer_create', { contactId: c.id, period: 'monthly', feeRappen: 150000, includedHours: 10, startsOn: '2026-02-01', feeTiming: 'advance', taxCode: 'UST81' });
  const f = w.must('liquidity_forecast', {});
  const day = (hit) => f.flows.filter((x) => x.kind === 'recurring' && hit(String(x.ref))).map((x) => x.date);
  return { serie: day((ref) => !ref.startsWith('retainer:')), mandateOfFebruary: day((ref) => ref.startsWith('retainer:') && ref.endsWith('@2026-02')) };
}

test('the Liquiditätsplan expects a Serie and a Mandat on the day the rule gives, and under plain days where it did', () => {
  // 15.01. and 01.02. plus the 30 days the plan assumes: 14.02. (a Saturday) and 03.03.
  const before = { serie: ['2026-02-16'], mandateOfFebruary: ['2026-03-03'] };
  assert.deepEqual(forecastDays({}), before);
  assert.deepEqual(forecastDays({ own: { paymentTermsDays: 10 } }), before, 'plain days move nothing');
  // The end of January plus 30 days is 02.03., the end of February plus 30 days is 30.03.
  const ruled = { serie: ['2026-03-02'], mandateOfFebruary: ['2026-03-30'] };
  assert.deepEqual(forecastDays({ own: { paymentTermsDays: 30, paymentTermsRule: 'month_end_days' } }), ruled);
  assert.deepEqual(forecastDays({ company: [30, 'month_end_days'] }), ruled, 'the rule of the company');
  assert.deepEqual(forecastDays({ own: { paymentTermsDays: 30 }, company: [30, 'month_end_days'] }), before, 'its own plain days stand before it');
});

test('the setup hub and the contacts report carry the rule beside the days, and say nothing of it under plain days', () => {
  const w = book();
  const shown = () => w.must('setup_status', {}).steps.find((s) => s.id === 'V7').evidence;
  setCompany(w, 30);
  assert.deepEqual(shown(), { count: 30 });
  setCompany(w, 30, 'month_end_days');
  assert.deepEqual(shown(), { count: 30, value: 'month_end_days' });

  const plain = contact(w, { paymentTermsDays: 30 });
  const ruled = contact(w, { paymentTermsDays: 30, paymentTermsRule: 'days_month_end' });
  const rows = w.must('reports_preview', { source: 'contacts', columns: ['name', 'paymentTermsDays', 'paymentTermsRule'] }).rows;
  const of = (c) => rows.find((r) => r.name === c.name);
  assert.deepEqual([of(ruled).paymentTermsDays, of(ruled).paymentTermsRule], [30, 'days_month_end']);
  assert.deepEqual([of(plain).paymentTermsDays, of(plain).paymentTermsRule ?? null], [30, null]);
});
