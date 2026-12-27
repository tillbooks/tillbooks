// A46 K3, the receiver's side (US-A46.3, .90, .94, .95, .97, .98): an invoice a partner company handed over is taken into
// the own Belegeingang, booked with the sender's figures and the own accounts, or sent back; and it is one bill whichever
// way it arrived. Every company, contact and amount is invented; the IBAN is the published sample.
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { call, seatPerson } from './fixture.mjs';
import { STUDIO, k2World, companyKey, accountId, rowCount } from './k2-fixture.mjs';
import { camt, MAIN_IBAN } from '../banking/bank-inbox-support.mjs';
import { changesBy } from './two-workspace.mjs';

const run = (w, company, verb, input = {}) => call(STUDIO(w.deps), verb, { workspaceId: company, ...input });
const must = (w, company, verb, input) => {
  const r = run(w, company, verb, input);
  assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
};
let n = 0;
const key = (p) => `${p}-${(n += 1)}`;
const link = (w, company, partner, extra) => {
  const r = call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: company, partnerCompanyId: partner, ...extra, idempotencyKey: key('link') });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const contact = (w, company, name, partyRole) =>
  must(w, company, 'create_contact', { partyRole, name, address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: key('c') }).contact.id;

/** P sells to S; both are registered for VAT unless `receiver` says otherwise, both know the other as a contact. */
function world({ receiver = 'effektiv' } = {}) {
  const w = k2World({ n: 3, depth: 'intercompany' });
  for (const [company, method] of [[w.P, 'effektiv'], [w.S, receiver]]) {
    must(w, company, 'vat_seed_defaults', {});
    must(w, company, 'vat_configure', method === 'none' ? { method, timing: 'soll', registered: false, idempotencyKey: key('v') } : { method, timing: 'soll', registered: true, idempotencyKey: key('v') });
  }
  must(w, w.P, 'set_creditor_profile', { creditorName: 'Muster Holding AG', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  w.customer = contact(w, w.P, 'Muster Service GmbH', 'customer');
  w.vendor = contact(w, w.S, 'Muster Holding AG', 'vendor');
  link(w, w.P, w.S, { contactId: w.customer });
  link(w, w.S, w.P, { contactId: w.vendor, defaultExpenseAccount: '6500' });
  companyKey(w.deps, w.P, 'group.ic_mirror', 'draft');
  return w;
}

const TWO_RATES = [
  { description: 'Konzernleistung', unitPriceMinor: 100000, taxCode: 'UST81' },
  { description: 'Fachbuch', unitPriceMinor: 5000, taxCode: 'UST26' },
];
const ONE_RATE = [{ description: 'Miete', unitPriceMinor: 48003, taxCode: 'UST81' }];
/** P issues to S; the item in S's inbox. */
function send(w, lines = ONE_RATE, more = {}) {
  const id = must(w, w.P, 'create_document', { type: 'invoice', contactId: w.customer, currency: 'CHF', lines, ...more, idempotencyKey: key('d') }).document.id;
  const r = must(w, w.P, 'issue_invoice', { invoiceId: id, idempotencyKey: key('i') });
  assert.equal(r.icMirror?.state, 'sent', JSON.stringify(r));
  return { id, itemId: r.icMirror.itemId, document: must(w, w.S, 'ic_document_get', { direction: 'received', itemId: r.icMirror.itemId }).document };
}
const take = (w, itemId, k = key('t'), vendorBillId) => run(w, w.S, 'ic_document_take', { itemId, ...(vendorBillId === undefined ? {} : { vendorBillId }), idempotencyKey: k });
const taken = (w, itemId) => {
  const r = take(w, itemId);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.captureId;
};
const commit = (w, captureId, more = {}, target = {}) => run(w, w.S, 'capture_commit', { captureId, target: { kind: 'vendor_bill', ...target }, idempotencyKey: key('k'), ...more });
const reject = (w, itemId, more = {}) => run(w, w.S, 'ic_document_reject', { itemId, idempotencyKey: key('r'), ...more });
const state = (w, itemId, company = w.S, direction = 'received') => must(w, company, 'ic_document_get', { direction, itemId }).item.state;
const bill = (w, id) => w.deps.store.db.prepare('SELECT * FROM vendor_bill WHERE id = ?').get(id);
const fieldsOf = (w, captureId) => Object.fromEntries(must(w, w.S, 'get_capture', { captureId }).fields.filter((f) => !f.superseded).map((f) => [f.key, f.value]));
const typed = (w, d, more = {}) =>
  run(w, w.S, 'create_vendor_bill', { vendorId: w.vendor, billDate: d.issueDate, vendorReference: d.number, amountMinor: d.totalMinor, currency: 'CHF', taxCode: 'VST-M', expenseAccountId: accountId(w.deps, w.S, '6500'), idempotencyKey: key('vb'), ...more });

test('US-A46.3: taking makes one draft in the own book with the paper and the figures; the sender reads «taken», nothing is posted', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const entries = rowCount(w.deps, 'journal_entry');
  const { result, changes } = changesBy(w.deps, [w.P, w.H], () => take(w, itemId));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(changes, [], 'no row of the sender or of a third member');
  assert.equal(result.possibleDuplicateOf, undefined);
  const f = fieldsOf(w, result.captureId);
  assert.deepEqual(f.amount, { minor: d.totalMinor, currency: 'CHF' });
  assert.deepEqual([f.invoice_no, f.invoice_date, f.reference, f.reference_type, f.vendor_contact_id, f.tax_code], [d.number, d.issueDate, d.payment.reference, 'QRR', w.vendor, 'VST-M']);
  assert.equal(f.expense_account_id, accountId(w.deps, w.S, '6500'), 'the default account of the partner');
  assert.deepEqual([state(w, itemId), state(w, itemId, w.P, 'sent')], ['taken', 'taken']);
  const read = must(w, w.S, 'get_capture', { captureId: result.captureId });
  assert.deepEqual([read.icItem.itemId, read.icItem.partnerCompanyId], [itemId, w.P]);
  const paper = must(w, w.S, 'files_get_content', { fileId: read.documentId });
  assert.equal(paper.contentBase64, must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64);
  assert.equal(rowCount(w.deps, 'journal_entry'), entries);
  assert.equal(must(w, w.S, 'ic_mirror_status', { direction: 'received' }).items[0].captureId, result.captureId);
  assert.equal(must(w, w.P, 'ic_mirror_status', { direction: 'sent' }).items[0].captureId, undefined, 'the sender hears nothing of the draft');
});

test('taken once: another key, the same key; the sender cannot cancel any more', () => {
  const w = world();
  const { id, itemId } = send(w);
  const first = take(w, itemId, 'same');
  const again = take(w, itemId);
  assert.deepEqual([again.captureId, again.alreadyTaken], [first.captureId, true]);
  assert.deepEqual(take(w, itemId, 'same'), first);
  assert.equal(rowCount(w.deps, 'captures', 'workspace_id = ?', w.S), 1);
  assert.equal(run(w, w.P, 'transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'x' }).error, 'ic_item_taken');
});

test('US-A46.94: the bill carries the sender\'s figures, two rates under the own codes, and the sender reads «booked»', () => {
  const w = world();
  const { itemId, document: d } = send(w, TWO_RATES);
  const captureId = taken(w, itemId);
  const { result: r, changes } = changesBy(w.deps, [w.P, w.H], () => commit(w, captureId));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(changes, []);
  const b = bill(w, r.targetId);
  assert.deepEqual([b.gross_minor, b.tax_amount_minor, b.net_minor, b.currency, b.bill_date, b.contact_id, b.status], [d.totalMinor, d.taxMinor, d.subtotalMinor, 'CHF', d.issueDate, w.vendor, 'draft']);
  assert.deepEqual([b.vendor_reference, b.payment_reference], [d.number, d.payment.reference]);
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
  const posted = must(w, w.S, 'post_vendor_bill', { vendorBillId: r.targetId, idempotencyKey: 'post' });
  const vat = w.deps.store.db.prepare('SELECT tax_code AS code, SUM(tax_base_minor) AS net, SUM(tax_amount_minor) AS tax FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL GROUP BY tax_code ORDER BY tax_code').all(posted.entryId ?? bill(w, r.targetId).entry_id);
  assert.deepEqual(vat, [{ code: 'VST-M', net: 100000, tax: 8100 }, { code: 'VST-M26', net: 5000, tax: 130 }]);
  assert.equal(commit(w, captureId).error, 'invalid_state');
  assert.equal(reject(w, itemId).error, 'already_booked');
});

test('US-A46.94: what the sender fixed cannot be changed, by a correction, a target or a later edit; account and cost centre can', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const captureId = taken(w, itemId);
  const other = contact(w, w.S, 'Beispiel Garten GmbH', 'vendor');
  const tries = [
    ['amount', { corrections: [{ key: 'amount', value: { minor: d.totalMinor - 1, currency: 'CHF' } }] }, {}],
    ['billDate', {}, { billDate: '2026-01-02' }],
    ['supplyDate', {}, { supplyDate: '2026-01-02' }],
    ['vendorId', {}, { vendorId: other }],
    ['vat', {}, { taxCode: 'VST-M26' }],
  ];
  for (const [field, more, target] of tries) {
    const r = commit(w, captureId, more, target);
    assert.deepEqual([r.error, r.field, r.wayOut], ['fixed_by_sender', field, 'ic_document_reject'], `${field}: ${JSON.stringify(r)}`);
  }
  assert.equal(rowCount(w.deps, 'vendor_bill', 'workspace_id = ?', w.S), 0, 'a refusal leaves nothing');
  assert.equal(state(w, itemId), 'taken');
  assert.deepEqual([commit(w, captureId, {}, { kind: 'expense_line', category: 'other' }).reason], ['partner_invoice']);
  const r = commit(w, captureId, {}, { expenseAccountId: accountId(w.deps, w.S, '6000'), taxCode: 'VST-I' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([bill(w, r.targetId).expense_account_id, bill(w, r.targetId).tax_code], [accountId(w.deps, w.S, '6000'), 'VST-I']);
  const edit = (input) => run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: r.targetId, idempotencyKey: key('e'), ...input });
  assert.deepEqual([edit({ amountMinor: 100 }).error, edit({ billDate: '2026-01-02' }).field], ['fixed_by_sender', 'billDate']);
  assert.equal(edit({ title: 'Miete Juli', expenseAccountId: accountId(w.deps, w.S, '6500') }).ok, true);
});

test('the VAT comes out to the Rappen as invoiced, whatever the amounts', () => {
  const w = world();
  for (let k = 0; k < 25; k += 1) {
    const lines = [1, 2, 3].map((x) => ({ description: `Teil ${x}`, quantityMilli: 1000 * (1 + ((k + x) % 4)), unitPriceMinor: 37 + k * 131 * x + x * 7, taxCode: x === 2 ? 'UST26' : 'UST81' }));
    const { itemId, document: d } = send(w, lines);
    const r = commit(w, taken(w, itemId));
    assert.equal(r.ok, true, `${k}: ${JSON.stringify(r)}`);
    assert.deepEqual([bill(w, r.targetId).gross_minor, bill(w, r.targetId).tax_amount_minor], [d.totalMinor, d.taxMinor]);
  }
});

test('a line without tax stands beside the taxed ones; a company without VAT books the gross', () => {
  const w = world();
  const mixed = send(w, [...ONE_RATE, { description: 'Ausfuhr', unitPriceMinor: 700, taxCode: 'EXPORT0' }]);
  const r = commit(w, taken(w, mixed.itemId));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([bill(w, r.targetId).gross_minor, bill(w, r.targetId).tax_amount_minor], [mixed.document.totalMinor, mixed.document.taxMinor]);
  const v = world({ receiver: 'none' });
  const { itemId, document: d } = send(v, TWO_RATES);
  const b = commit(v, taken(v, itemId));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.deepEqual([bill(v, b.targetId).gross_minor, bill(v, b.targetId).tax_amount_minor, bill(v, b.targetId).net_minor], [d.totalMinor, 0, d.totalMinor]);
});

test('a company without VAT claims no input tax on one rate either, alone or beside a line without tax', () => {
  for (const lines of [ONE_RATE, [...ONE_RATE, { description: 'Ausfuhr', unitPriceMinor: 700, taxCode: 'EXPORT0' }]]) {
    const w = world({ receiver: 'none' });
    const { itemId, document: d } = send(w, lines);
    const captureId = taken(w, itemId);
    assert.equal(fieldsOf(w, captureId).tax_code, undefined, 'no code is proposed');
    const r = commit(w, captureId);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([bill(w, r.targetId).net_minor, bill(w, r.targetId).tax_amount_minor], [d.totalMinor, 0]);
    must(w, w.S, 'post_vendor_bill', { vendorBillId: r.targetId, idempotencyKey: 'p' });
    const legs = w.deps.store.db.prepare('SELECT a.number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number').all(bill(w, r.targetId).entry_id);
    assert.deepEqual(legs.map((l) => [l.number, l.debit, l.credit]), [['2000', 0, d.totalMinor], ['6500', d.totalMinor, 0]]);
    assert.ok(legs.every((l) => l.code === null || l.code === 'none'), JSON.stringify(legs));
  }
});

test('lines at the rates of two periods: one bill has one supply day, so it says that and books nothing', () => {
  const w = world();
  const { itemId } = send(w, [{ description: 'Dezember', unitPriceMinor: 10000, taxCode: 'UST81', supplyDate: '2023-12-01' }, { description: 'Januar', unitPriceMinor: 10000, taxCode: 'UST81' }]);
  const r = commit(w, taken(w, itemId));
  assert.deepEqual([r.error, r.reason, r.wayOut], ['invalid_state', 'rates_of_two_periods', 'create_vendor_bill'], JSON.stringify(r));
  assert.equal(rowCount(w.deps, 'vendor_bill', 'workspace_id = ?', w.S), 0);
});

test('the VAT stays at its rate: a later edit cannot move it from 2.6 to 8.1 under the same sum', () => {
  const w = world();
  const { itemId, document: d } = send(w, [{ description: 'Dienst', unitPriceMinor: 100000, taxCode: 'UST81' }, { description: 'Buch', unitPriceMinor: 50000, taxCode: 'UST26' }]);
  const id = commit(w, taken(w, itemId)).targetId;
  const account = accountId(w.deps, w.S, '6500');
  const gross = Math.round((d.taxMinor * 10810) / 810);
  const r = run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, lines: [{ amountMinor: gross, taxCode: 'VST-M', accountId: account }, { amountMinor: d.totalMinor - gross, taxCode: 'none', accountId: account }], idempotencyKey: 'e' });
  assert.deepEqual([r.error, r.field], ['fixed_by_sender', 'vat'], JSON.stringify(r));
  assert.equal(must(w, w.S, 'post_vendor_bill', { vendorBillId: id, idempotencyKey: 'p' }).ok, true);
});

test('the link to the partner ends after the take: supplier and duplicate stay guarded, and the invoice can be booked', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const captureId = taken(w, itemId);
  link(w, w.S, w.P, { contactId: null });
  const other = contact(w, w.S, 'Beispiel Garten GmbH', 'vendor');
  const wrong = commit(w, captureId, {}, { vendorId: other });
  assert.deepEqual([wrong.error, wrong.field], ['fixed_by_sender', 'vendorId'], JSON.stringify(wrong));
  const r = commit(w, captureId);
  assert.equal(r.ok, true, JSON.stringify(r));
  const second = typed(w, d);
  assert.deepEqual([second.error, second.duplicateOf], ['possible_duplicate', [r.targetId]], JSON.stringify(second));
});

test('a bill made from the mailed paper with a wrong amount: the take says so, it does not post, and corrected it is «booked»', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const pdf = must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64;
  const early = must(w, w.S, 'capture_document', { contentBase64: pdf, mime: 'application/pdf', filename: 'mail.pdf', idempotencyKey: 'm' }).captureId;
  const booked = commit(w, early, { corrections: [{ key: 'amount', value: { minor: d.totalMinor - 100, currency: 'CHF' } }, { key: 'invoice_no', value: d.number }] }, { vendorId: w.vendor, billDate: d.issueDate, expenseAccountId: accountId(w.deps, w.S, '6500'), taxCode: 'VST-M' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  const r = take(w, itemId);
  assert.deepEqual([r.ok, r.billDiffers], [true, { vendorBillId: booked.targetId, field: 'amount', expected: d.totalMinor, given: d.totalMinor - 100 }], JSON.stringify(r));
  const early2 = run(w, w.S, 'post_vendor_bill', { vendorBillId: booked.targetId, idempotencyKey: 'p' });
  assert.deepEqual([early2.error, early2.field], ['fixed_by_sender', 'amount'], JSON.stringify(early2));
  assert.equal(state(w, itemId, w.P, 'sent'), 'taken');
  must(w, w.S, 'update_vendor_bill_draft', { vendorBillId: booked.targetId, amountMinor: d.totalMinor, idempotencyKey: 'e' });
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
  must(w, w.S, 'post_vendor_bill', { vendorBillId: booked.targetId, idempotencyKey: 'p' });
});

test('a booked bill corrected through correct_vendor_bill: its copy stands for the item and is held to the sender\'s figures', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const first = commit(w, taken(w, itemId)).targetId;
  must(w, w.S, 'post_vendor_bill', { vendorBillId: first, idempotencyKey: 'p1' });
  must(w, w.S, 'settings_set', { key: 'bills.correct_booked', value: 'booking_day', reason: 'Test', idempotencyKey: 'cb' });
  const copy = must(w, w.S, 'correct_vendor_bill', { vendorBillId: first, idempotencyKey: 'fix' }).vendorBillId;
  assert.deepEqual([bill(w, first).status, bill(w, copy).status], ['void', 'draft']);
  must(w, w.S, 'correct_vendor_bill', { vendorBillId: first, idempotencyKey: 'fix' });
  assert.equal(w.deps.store.db.prepare('SELECT vendor_bill_id AS id FROM ic_inbox_link WHERE workspace_id = ? AND outbox_id = ?').get(w.S, itemId).id, copy);
  const other = run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: copy, amountMinor: d.totalMinor - 500, idempotencyKey: 'u1' });
  assert.deepEqual([other.error, other.field, other.expected], ['fixed_by_sender', 'amount', d.totalMinor], JSON.stringify(other));
  must(w, w.S, 'update_vendor_bill_draft', { vendorBillId: copy, expenseAccountId: accountId(w.deps, w.S, '6000'), idempotencyKey: 'u2' });
  must(w, w.S, 'post_vendor_bill', { vendorBillId: copy, idempotencyKey: 'p2' });
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
  assert.equal(take(w, itemId, key('t'), copy).alreadyTaken, true);
});

test('the month of the invoice is locked here: the bill is booked on a later day, the supply day and the figures stay', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const first = commit(w, taken(w, itemId)).targetId;
  const move = (id, billDate) => run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, billDate, idempotencyKey: key('u') });
  const [, month] = /^(\d{4}-\d{2})/.exec(d.issueDate);
  const later = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 3)).toISOString().slice(0, 10);
  assert.deepEqual([move(first, later).error, move(first, later).field], ['fixed_by_sender', 'billDate']);
  must(w, w.S, 'post_vendor_bill', { vendorBillId: first, idempotencyKey: 'p1' });
  must(w, w.S, 'settings_set', { key: 'bills.correct_booked', value: 'booking_day', reason: 'Test', idempotencyKey: 'cb' });
  must(w, w.S, 'lock_period', { period: month, kind: 'hard', idempotencyKey: 'lock' });
  w.deps.clock.now = () => `${later}T10:00:00.000Z`;
  const fixed = must(w, w.S, 'correct_vendor_bill', { vendorBillId: first, idempotencyKey: 'fix' });
  assert.equal(fixed.bookingDayLocked, d.issueDate);
  assert.equal(run(w, w.S, 'post_vendor_bill', { vendorBillId: fixed.vendorBillId, idempotencyKey: 'p2' }).error, 'period_locked');
  const early = move(fixed.vendorBillId, '2020-01-05');
  assert.deepEqual([early.error, early.field], ['fixed_by_sender', 'billDate']);
  const moved = move(fixed.vendorBillId, later);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  must(w, w.S, 'post_vendor_bill', { vendorBillId: fixed.vendorBillId, idempotencyKey: 'p3' });
  const b = bill(w, fixed.vendorBillId);
  assert.deepEqual([b.bill_date, b.supply_date, b.gross_minor, b.status], [later, d.issueDate, d.totalMinor, 'posted']);
});

test('the VAT return of the month is filed or ready: a bill that touches VAT here is booked later, one that does not keeps the day', () => {
  const FREE = [{ description: 'Ohne', unitPriceMinor: 10000, taxCode: 'EXPORT0' }];
  const cases = [
    ['Bezugsteuer', FREE, { taxCode: 'BEZUG' }, 'soll', 'filed', true],
    ['on payments', FREE, {}, 'ist', 'filed', true],
    ['with VAT, return ready', ONE_RATE, {}, 'soll', 'ready', true],
    ['no VAT at all', FREE, {}, 'soll', 'filed', false],
  ];
  for (const [name, lines, target, timing, how, moves] of cases) {
    const w = world();
    must(w, w.S, 'vat_configure', { method: 'effektiv', timing, registered: true, idempotencyKey: 'cfg' });
    const { itemId, document: d } = send(w, lines);
    const [year, m] = d.issueDate.split('-').map(Number);
    const q = Math.ceil(m / 3);
    const later = new Date(Date.UTC(year, q * 3, 20)).toISOString().slice(0, 10);
    w.deps.clock = { now: () => `${later}T10:00:00.000Z` };
    if (how === 'filed') must(w, w.S, 'vat_mark_filed', { period: `${year}-Q${q}`, reductionsLine: 'in_200', idempotencyKey: 'filed' });
    else {
      must(w, w.S, 'settings_set', { key: 'vat.ready_period_booking', value: 'refuse', idempotencyKey: 'ready' });
      const { db } = w.deps.store;
      const put = (table, row) => {
        for (const c of db.pragma(`table_info(${table})`)) if (!(c.name in row) && c.notnull === 1 && c.dflt_value === null) row[c.name] = c.type === 'INTEGER' ? 0 : 'x';
        db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
      };
      db.pragma('foreign_keys = OFF');
      const [start, end] = [new Date(Date.UTC(year, q * 3 - 3, 1)), new Date(Date.UTC(year, q * 3, 0))].map((x) => x.toISOString().slice(0, 10));
      put('checklist_run', { id: 'run1', workspace_id: w.S, template_id: 'vat_period', status: 'open', period_label: `${year}-Q${q}`, period_start: start, period_end: end, created_at: later });
      put('checklist_run_item', { id: 'ri1', run_id: 'run1', workspace_id: w.S, item_id: 'eportal_filed', status: 'done', completed_at: later });
      db.pragma('foreign_keys = ON');
    }
    const captureId = taken(w, itemId);
    const id = must(w, w.S, 'capture_commit', { captureId, target: { kind: 'vendor_bill', ...target }, idempotencyKey: key('k') }).targetId;
    const post = () => run(w, w.S, 'post_vendor_bill', { vendorBillId: id, idempotencyKey: key('p') });
    const move = () => run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, billDate: later, idempotencyKey: key('u') });
    if (moves) {
      assert.equal(post().ok, false, name);
      const moved = move();
      assert.equal(moved.ok, true, `${name}: ${JSON.stringify(moved)}`);
    } else assert.equal(move().error, 'fixed_by_sender', name);
    const posted = post();
    assert.equal(posted.ok, true, `${name}: ${JSON.stringify(posted)}`);
    assert.deepEqual([bill(w, id).bill_date, bill(w, id).supply_date ?? bill(w, id).bill_date], [moves ? later : d.issueDate, d.issueDate], name);
  }
});

test('an invoice for a supply of 2023, dated on its lines: the old rates under the own codes, on that day', () => {
  const old = (description, taxCode, minor = 10000) => ({ description, unitPriceMinor: minor, taxCode, supplyDate: '2023-12-01' });
  for (const [lines, expected] of [
    [[old('Dezember', 'UST81')], [['VST-M', 770]]],
    [[old('Dezember', 'UST81'), old('Buch', 'UST26')], [['VST-M', 770], ['VST-M26', 250]]],
  ]) {
    const w = world();
    const { itemId, document: d } = send(w, lines);
    const r = commit(w, taken(w, itemId));
    assert.equal(r.ok, true, JSON.stringify(r));
    const b = bill(w, r.targetId);
    assert.deepEqual([b.gross_minor, b.tax_amount_minor, b.supply_date], [d.totalMinor, d.taxMinor, '2023-12-01']);
    must(w, w.S, 'post_vendor_bill', { vendorBillId: r.targetId, idempotencyKey: 'p' });
    const vat = w.deps.store.db.prepare('SELECT tax_code AS code, SUM(tax_amount_minor) AS tax FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL GROUP BY 1 ORDER BY 1').all(bill(w, r.targetId).entry_id);
    assert.deepEqual(vat.map((x) => [x.code, x.tax]), expected);
  }
});

test('one line split over two accounts keeps its place although the Rappen round apart; more than rounding does not', () => {
  const w = world();
  const { itemId, document: d } = send(w, [{ description: 'Dienst', unitPriceMinor: 10085, taxCode: 'UST81' }]);
  const id = commit(w, taken(w, itemId)).targetId;
  const [one, two] = ['6500', '6000'].map((number) => accountId(w.deps, w.S, number));
  let apart = 0;
  for (let part = 3630; part < 3640; part += 1) {
    must(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, lines: [{ amountMinor: part, taxCode: 'VST-M', accountId: one }, { amountMinor: d.totalMinor - part, taxCode: 'VST-M', accountId: two }], idempotencyKey: key('s') });
    if (bill(w, id).tax_amount_minor !== d.taxMinor) apart += 1;
  }
  assert.ok(apart > 0, 'the case is there: one split rounds to another Rappen');
  // Two lines may round one Rappen apart, never two: 25 Rappen without VAT take two away.
  const two2 = run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, lines: [{ amountMinor: 26, taxCode: 'none', accountId: one }, { amountMinor: 4000, taxCode: 'VST-M', accountId: one }, { amountMinor: d.totalMinor - 4026, taxCode: 'VST-M', accountId: two }], idempotencyKey: key('s') });
  assert.deepEqual([two2.error, two2.field, Math.abs(two2.given - d.taxMinor)], ['fixed_by_sender', 'vat', 2], JSON.stringify(two2));
  const less = run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: id, lines: [{ amountMinor: 3634, taxCode: 'none', accountId: one }, { amountMinor: d.totalMinor - 3634, taxCode: 'VST-M', accountId: two }], idempotencyKey: key('s') });
  assert.deepEqual([less.error, less.field], ['fixed_by_sender', 'vat'], JSON.stringify(less));
});

test('an invoice without VAT may carry the receiver\'s own Bezugsteuer; a company without VAT keeps a code a person names', () => {
  const w = world();
  const { itemId, document: d } = send(w, [{ description: 'Dienst aus dem Ausland', unitPriceMinor: 10000, taxCode: 'EXPORT0' }]);
  const r = commit(w, taken(w, itemId), {}, { taxCode: 'BEZUG' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const b = bill(w, r.targetId);
  assert.deepEqual([b.tax_code, b.payable_minor, b.tax_amount_minor], ['BEZUG', d.totalMinor, 810], 'the partner is owed its invoice, the own tax comes on top');
  must(w, w.S, 'post_vendor_bill', { vendorBillId: r.targetId, idempotencyKey: 'p' });
  assert.equal(typed(w, d, { amountIsGross: false, taxCode: 'BEZUG' }).error, 'possible_duplicate');
  const goods = send(w, [{ description: 'Ware', unitPriceMinor: 20000, taxCode: 'EXPORT0' }]);
  const captureId = taken(w, goods.itemId);
  assert.equal(commit(w, captureId, {}, { taxCode: 'IMPORT' }).reason, 'import_by_assessment');
  const plain = commit(w, captureId);
  const account = accountId(w.deps, w.S, '6500');
  const edit = (more) => run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: plain.targetId, idempotencyKey: key('e'), ...more });
  assert.equal(edit({ lines: [{ amountMinor: 5000, taxCode: 'none', accountId: account }, { amountMinor: 15000, taxCode: 'IMPORT', accountId: account }] }).reason, 'import_by_assessment');
  assert.match(edit({ taxCode: 'BEZUG' }).hint, /amountIsGross:false/);
  assert.equal(edit({ taxCode: 'BEZUG', amountIsGross: false }).ok, true);
  const taxed = send(w);
  assert.equal(commit(w, taken(w, taxed.itemId), {}, { taxCode: 'BEZUG' }).reason, 'partner_charged_vat');
  const v = world({ receiver: 'none' });
  const x = send(v);
  const named = commit(v, taken(v, x.itemId), {}, { taxCode: 'VST-M' });
  assert.equal(bill(v, named.targetId).tax_amount_minor, x.document.taxMinor);
});

test('US-A46.97: the partner gets another contact here: its invoice is still one bill, whichever contact carries it', () => {
  const w = world();
  const first = send(w);
  const a = typed(w, first.document);
  must(w, w.S, 'post_vendor_bill', { vendorBillId: a.vendorBillId, idempotencyKey: 'pa' });
  const second = send(w);
  const moved = contact(w, w.S, 'Muster Holding AG Zürich', 'vendor');
  link(w, w.S, w.P, { contactId: moved, defaultExpenseAccount: '6500' });

  const late = take(w, first.itemId);
  assert.deepEqual(late.possibleDuplicateOf, [a.vendorBillId], JSON.stringify(late));
  assert.equal(commit(w, late.captureId).error, 'possible_duplicate');
  assert.equal(must(w, w.S, 'capture_discard', { captureId: late.captureId, idempotencyKey: 'dd' }).ok, true);

  const r = commit(w, taken(w, second.itemId));
  assert.equal(bill(w, r.targetId).contact_id, moved);
  assert.equal(typed(w, second.document).error, 'possible_duplicate', 'under the old contact');
  assert.equal(typed(w, second.document, { vendorId: moved }).error, 'possible_duplicate', 'under the new one');
});

test('a wrong bill of the mailed paper, posted and voided: the right one by hand is «booked», and nothing says «sent back» beside it', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const pdf = must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64;
  const early = must(w, w.S, 'capture_document', { contentBase64: pdf, mime: 'application/pdf', filename: 'mail.pdf', idempotencyKey: 'm' }).captureId;
  const wrong = commit(w, early, { corrections: [{ key: 'amount', value: { minor: d.totalMinor - 7, currency: 'CHF' } }, { key: 'invoice_no', value: d.number }] }, { vendorId: w.vendor, billDate: d.issueDate, expenseAccountId: accountId(w.deps, w.S, '6500'), taxCode: 'VST-M' });
  must(w, w.S, 'post_vendor_bill', { vendorBillId: wrong.targetId, idempotencyKey: 'p' });
  assert.equal(take(w, itemId).billDiffers.field, 'amount');
  must(w, w.S, 'void_vendor_bill', { vendorBillId: wrong.targetId, reason: 'falscher Betrag', idempotencyKey: 'v' });
  const again = take(w, itemId);
  assert.deepEqual([again.alreadyTaken, again.billVoid], [true, true]);
  const right = typed(w, d);
  assert.equal(right.ok, true, JSON.stringify(right));
  assert.equal(state(w, itemId, w.P, 'sent'), 'taken', 'a bill nobody named tells nothing');
  assert.deepEqual([reject(w, itemId).error, reject(w, itemId).duplicateOf], ['possible_duplicate', [right.vendorBillId]]);
  const named = take(w, itemId, 'n', right.vendorBillId);
  assert.deepEqual([named.ok, named.vendorBillId, named.alreadyTaken], [true, right.vendorBillId, false], JSON.stringify(named));
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
  assert.equal(reject(w, itemId).error, 'already_booked');
});

test('a bill entered by hand is named for the item: the open draft goes, the partner reads «booked», the figures stay the sender\'s', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const first = typed(w, d);
  const captureId = taken(w, itemId);
  const off = typed(w, d, { amountMinor: d.totalMinor - 100 });
  assert.deepEqual([take(w, itemId, key('t'), off.vendorBillId).error, take(w, itemId, key('t'), 'vbill_x').error], ['fixed_by_sender', 'not_found']);
  const r = take(w, itemId, key('t'), first.vendorBillId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(must(w, w.S, 'get_capture', { captureId }).capture.status, 'discarded');
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
  assert.equal(run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: first.vendorBillId, amountMinor: 100, idempotencyKey: 'e' }).error, 'fixed_by_sender');
  assert.equal(typed(w, d).error, 'possible_duplicate');
  const live = typed(w, d, { confirmDuplicate: true });
  assert.deepEqual([take(w, itemId, key('t'), live.vendorBillId).error, take(w, itemId, key('t'), first.vendorBillId).alreadyTaken], ['already_booked', true], 'one live bill per item');
  const x = send(w);
  assert.equal(take(w, x.itemId, key('t'), first.vendorBillId).reason, 'bill_of_another_item');
  assert.equal(state(w, x.itemId), 'sent');
});

test('a bill with the number of another invoice of the partner asks before it is named; booked, the way back is a credit note', () => {
  const w = world();
  const a = send(w);
  const b = send(w);
  const billA = typed(w, a.document);
  const asked = take(w, b.itemId, key('t'), billA.vendorBillId);
  assert.deepEqual([asked.error, asked.otherItemId], ['possible_duplicate', a.itemId], JSON.stringify(asked));
  assert.equal(state(w, b.itemId), 'sent');
  assert.equal(take(w, a.itemId, key('t'), billA.vendorBillId).ok, true);
  const refused = run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: billA.vendorBillId, amountMinor: 100, idempotencyKey: 'e' });
  assert.deepEqual([refused.wayOut, /credit note/.test(refused.hint)], [undefined, true], JSON.stringify(refused));
  const back = reject(w, a.itemId);
  assert.deepEqual([back.error, /credit note/.test(back.hint)], ['already_booked', true], JSON.stringify(back));
  const off = typed(w, b.document, { amountMinor: b.document.totalMinor - 1 });
  assert.equal(take(w, b.itemId, key('t'), off.vendorBillId).wayOut, 'update_vendor_bill_draft');
});

const paperOf = (w, captureId) => must(w, w.S, 'get_capture', { captureId }).documentId;
const pdfOf = (w, itemId) => must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64;
const mailed = (w, itemId) => must(w, w.S, 'capture_document', { contentBase64: pdfOf(w, itemId), mime: 'application/pdf', filename: 'mail.pdf', idempotencyKey: key('m') }).captureId;
const reads = (w, itemId) => state(w, itemId, w.P, 'sent');
const audited = (w, entityId) => w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'ic_duplicate_override'").get(entityId).n;

/** The four records that can take the paper of a draft, each by its public verb. Answers what the paper lies on. */
const FILERS = {
  bank_txn: (w, d, captureId) => {
    const bankAccountId = must(w, w.S, 'create_bank_account', { name: 'Konto', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: accountId(w.deps, w.S, '1020'), idempotencyKey: key('ba') }).bankAccountId;
    must(w, w.S, 'import_camt', { bankAccountId, xml: camt({ statementId: 's1', entries: [{ ref: 'r1', amountMinor: d.totalMinor, cd: 'DBIT', name: 'Muster Holding AG' }] }), idempotencyKey: key('im') });
    const bankTxnId = w.deps.store.db.prepare('SELECT id FROM bank_txn').get().id;
    must(w, w.S, 'book_bank_line', { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: accountId(w.deps, w.S, '6500'), amountMinor: d.totalMinor }] }, attach: [{ fileId: paperOf(w, captureId) }], idempotencyKey: key('bb') });
    return bankTxnId;
  },
  journal_entry: (w, d, captureId) =>
    must(w, w.S, 'post_entry', { date: d.issueDate, description: 'Miete', source: 'manual', lines: [{ account: accountId(w.deps, w.S, '6500'), debit: d.totalMinor }, { account: accountId(w.deps, w.S, '2000'), credit: d.totalMinor }], attach: [{ fileId: paperOf(w, captureId) }], idempotencyKey: key('pe') }).entryId,
  // Typed without its number, so nothing but the paper says which invoice it is.
  vendor_bill: (w, d, captureId) => {
    const r = typed(w, d, { vendorReference: undefined, attach: [{ fileId: paperOf(w, captureId) }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.vendorBillId;
  },
  expense_claim: (w, d, captureId) => {
    const e = must(w, w.S, 'hr_employee_upsert', { employee: { firstName: 'Mia', lastName: 'Muster', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') });
    const r = commit(w, captureId, { corrections: [{ key: 'amount', value: { minor: d.totalMinor, currency: 'CHF' } }] }, { kind: 'expense_line', category: 'other', employeeId: e.employeeId ?? e.employee.id, expenseDate: d.issueDate, description: 'Miete', expenseAccountId: accountId(w.deps, w.S, '6500'), taxCode: 'none' });
    assert.equal(r.ok, true, JSON.stringify(r));
    return w.deps.store.db.prepare('SELECT claim_id FROM expense_line').get().claim_id;
  },
};

for (const [kind, file] of Object.entries(FILERS)) {
  for (const first of ['mail', 'take']) {
    // A draft of the take commits into no claim of an employee, so that paper came by mail.
    if (kind === 'expense_claim' && first === 'take') continue;
    test(`the paper lies on another record (${kind}, ${first} first): it is named, asked about, and both ways on stay open`, () => {
      for (const way of ['name', 'reject']) {
        const w = world();
        const { itemId, document: d } = send(w);
        const captureId = first === 'mail' ? mailed(w, itemId) : taken(w, itemId);
        const entityId = file(w, d, captureId);
        const again = take(w, itemId);
        assert.equal(again.ok, true, JSON.stringify(again));
        assert.deepEqual(again.filedOn, [{ entityKind: kind, entityId }]);
        assert.match(again.next, /ic_document_reject/);
        assert.deepEqual([reads(w, itemId), rowCount(w.deps, 'ic_inbox_link')], ['taken', 1]);
        if (way === 'reject') {
          const asked = reject(w, itemId);
          assert.deepEqual([asked.error, asked.filedOn], ['possible_duplicate', [{ entityKind: kind, entityId }]], JSON.stringify(asked));
          assert.equal(reads(w, itemId), 'taken');
          assert.equal(reject(w, itemId, { confirmDuplicate: true }).ok, true);
          assert.deepEqual([reads(w, itemId), audited(w, captureId)], ['rejected', 1]);
          continue;
        }
        if (kind === 'vendor_bill') {
          // The bill the paper lies on: no question.
          assert.equal(take(w, itemId, key('t'), entityId).ok, true);
        } else {
          const second = typed(w, d);
          assert.equal(second.error, 'possible_duplicate');
          assert.deepEqual(second.filedOn, [{ entityKind: kind, entityId }]);
          const bill2 = typed(w, d, { confirmDuplicate: true }).vendorBillId;
          const asked = take(w, itemId, key('t'), bill2);
          assert.deepEqual([asked.error, asked.filedOn], ['possible_duplicate', [{ entityKind: kind, entityId }]], JSON.stringify(asked));
          const named = run(w, w.S, 'ic_document_take', { itemId, vendorBillId: bill2, confirmDuplicate: true, idempotencyKey: key('t') });
          assert.equal(named.ok, true, JSON.stringify(named));
          assert.ok(audited(w, bill2) >= 1);
        }
        assert.equal(reads(w, itemId), 'booked');
      }
    });
  }
}

test('the paper of a typed bill that is voided asks nothing any more: the right bill is named, or it goes back', () => {
  for (const way of ['name', 'reject']) {
    const w = world();
    const { itemId, document: d } = send(w);
    const wrong = FILERS.vendor_bill(w, d, taken(w, itemId));
    must(w, w.S, 'post_vendor_bill', { vendorBillId: wrong, idempotencyKey: key('p') });
    must(w, w.S, 'void_vendor_bill', { vendorBillId: wrong, reason: 'falsch', idempotencyKey: key('vv') });
    if (way === 'reject') assert.equal(reject(w, itemId).ok, true);
    else {
      const again = take(w, itemId);
      assert.deepEqual([again.filedOn, /^create_vendor_bill/.test(again.next)], [undefined, true]);
      const right = typed(w, d);
      assert.equal(right.ok, true, JSON.stringify(right));
      assert.equal(take(w, itemId, key('t'), right.vendorBillId).ok, true);
    }
    assert.equal(reads(w, itemId), way === 'name' ? 'booked' : 'rejected');
  }
});

for (const kind of ['bank_txn', 'journal_entry']) {
  test(`a named bill that is voided does not hide the paper on its ${kind}: no second booking without a question`, () => {
    const w = world();
    const { itemId, document: d } = send(w);
    const entityId = FILERS[kind](w, d, taken(w, itemId));
    const filedOn = [{ entityKind: kind, entityId }];
    const x = typed(w, d, { confirmDuplicate: true }).vendorBillId;
    assert.equal(run(w, w.S, 'ic_document_take', { itemId, vendorBillId: x, confirmDuplicate: true, idempotencyKey: key('t') }).ok, true);
    must(w, w.S, 'post_vendor_bill', { vendorBillId: x, idempotencyKey: key('p') });
    must(w, w.S, 'void_vendor_bill', { vendorBillId: x, reason: 'schon gebucht', idempotencyKey: key('vv') });
    const again = take(w, itemId);
    assert.deepEqual(again.filedOn, filedOn);
    assert.match(again.next, /^look at filedOn first/);
    const y = typed(w, d);
    assert.deepEqual([y.error, y.filedOn], ['possible_duplicate', filedOn]);
    const unnumbered = typed(w, d, { vendorReference: undefined });
    assert.deepEqual(take(w, itemId, key('t'), unnumbered.vendorBillId).filedOn, filedOn);
    if (kind === 'journal_entry') {
      must(w, w.S, 'reverse_entry', { entryId: entityId, date: d.issueDate, reason: 'falsch', idempotencyKey: key('rv') });
      // Reversed, the entry is no booking any more and asks nothing.
      assert.equal(take(w, itemId, key('t'), unnumbered.vendorBillId).ok, true);
    }
  });
}

for (const how of ['by hand', 'keep']) {
  test(`the draft stays open while its paper is on a posted bill (${how}): sending back asks, the bill can be named`, () => {
    for (const way of ['name', 'reject']) {
      const w = world();
      const { itemId, document: d } = send(w);
      const captureId = taken(w, itemId);
      let billId;
      if (how === 'keep') {
        companyKey(w.deps, w.S, 'files.capture_on_attach', 'keep');
        billId = FILERS.vendor_bill(w, d, captureId);
      } else {
        billId = typed(w, d, { vendorReference: undefined }).vendorBillId;
        must(w, w.S, 'files_link', { fileId: paperOf(w, captureId), entityKind: 'vendor_bill', entityId: billId, idempotencyKey: key('fl') });
      }
      // Its own number asks nothing of the bill that carries its paper.
      must(w, w.S, 'update_vendor_bill_draft', { vendorBillId: billId, vendorReference: d.number, idempotencyKey: key('ub') });
      must(w, w.S, 'post_vendor_bill', { vendorBillId: billId, idempotencyKey: key('p') });
      assert.deepEqual(take(w, itemId).filedOn, [{ entityKind: 'vendor_bill', entityId: billId }]);
      if (way === 'name') assert.equal(take(w, itemId, key('t'), billId).ok, true);
      else {
        const asked = reject(w, itemId);
        assert.deepEqual([asked.error, asked.filedOn], ['possible_duplicate', [{ entityKind: 'vendor_bill', entityId: billId }]]);
        assert.equal(reject(w, itemId, { confirmDuplicate: true }).ok, true);
      }
      assert.equal(reads(w, itemId), way === 'name' ? 'booked' : 'rejected');
    }
  });
}

test('one refusal names every open question, for a naming and for sending back, and the success says them again', () => {
  const w = world();
  const a = send(w);
  const b = send(w);
  const filedOn = [{ entityKind: 'bank_txn', entityId: FILERS.bank_txn(w, a.document, mailed(w, a.itemId)) }];
  // Bill x has the sum of the first invoice and the number of the second; z looks like the first one.
  const x = typed(w, a.document, { vendorReference: b.document.number, confirmDuplicate: true }).vendorBillId;
  const z = typed(w, a.document, { confirmDuplicate: true }).vendorBillId;
  const asked = take(w, a.itemId, key('t'), x);
  assert.deepEqual([asked.error, asked.otherItemId, asked.duplicateOf, asked.filedOn], ['possible_duplicate', b.itemId, [z], filedOn]);
  for (const word of ['otherItemId', 'duplicateOf', 'filedOn']) assert.match(asked.hint, new RegExp(word));
  const back = reject(w, a.itemId);
  assert.deepEqual([back.error, back.duplicateOf, back.filedOn], ['possible_duplicate', [z], filedOn]);
  const done = run(w, w.S, 'ic_document_take', { itemId: a.itemId, vendorBillId: x, confirmDuplicate: true, idempotencyKey: key('t') });
  assert.deepEqual([done.ok, done.otherItemId, done.possibleDuplicateOf, done.filedOn], [true, b.itemId, [z], filedOn], JSON.stringify(done));
});

test('the supplier check and the partner check ask together, at every door that enters a bill', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const filedOn = [{ entityKind: 'bank_txn', entityId: FILERS.bank_txn(w, d, mailed(w, itemId)) }];
  const small = typed(w, d, { amountMinor: 777 }).vendorBillId;
  companyKey(w.deps, w.S, 'bills.duplicate_check', 'refuse');
  const bill2 = { vendorId: w.vendor, billDate: d.issueDate, vendorReference: d.number, amountMinor: d.totalMinor, currency: 'CHF', taxCode: 'VST-M', expenseAccountId: accountId(w.deps, w.S, '6500') };
  const edited = typed(w, d, { vendorReference: undefined }).vendorBillId;
  for (const asked of [
    typed(w, d),
    run(w, w.S, 'record_expense', { ...bill2, idempotencyKey: key('re') }),
    run(w, w.S, 'update_vendor_bill_draft', { vendorBillId: edited, vendorReference: d.number, idempotencyKey: key('ub') }),
  ]) {
    assert.deepEqual([asked.error, asked.duplicateOf, asked.icItem?.itemId, asked.filedOn], ['possible_duplicate', [small], itemId, filedOn], JSON.stringify(asked));
    assert.match(asked.hint, /this supplier already sent.*filedOn/);
  }
});

test('a bill that only carries the paper is named as that, never as a look-alike', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const other = typed(w, d, { vendorReference: 'ZZ-9', amountMinor: 777, attach: [{ fileId: paperOf(w, mailed(w, itemId)) }] }).vendorBillId;
  const asked = reject(w, itemId);
  assert.deepEqual([asked.error, asked.duplicateOf, asked.filedOn], ['possible_duplicate', undefined, [{ entityKind: 'vendor_bill', entityId: other }]]);
  assert.doesNotMatch(asked.hint, /number and sum/);
});

test('a bank line reopened gives the draft back, and it is booked like any other', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const captureId = taken(w, itemId);
  const bankTxnId = FILERS.bank_txn(w, d, captureId);
  must(w, w.S, 'reopen_bank_line', { bankTxnId, reason: 'falsch', idempotencyKey: key('ro') });
  assert.equal(commit(w, captureId).ok, true);
  assert.equal(reads(w, itemId), 'booked');
});

test('an agent proposes to send back, a person takes the invoice: the approval asks again and the draft stays', () => {
  const w = world();
  const { itemId } = send(w);
  const drafted = handleRest('ic_document_reject', { workspaceId: w.S, itemId, reason: 'nicht bestellt', idempotencyKey: 'a' }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(typeof drafted.actionId, 'string', JSON.stringify(drafted));
  const captureId = taken(w, itemId);
  const approved = run(w, w.S, 'approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(approved.ok, false, JSON.stringify(approved));
  assert.notEqual(approved.error, 'invalid_request');
  assert.match(JSON.stringify(approved), /changed|stale/);
  assert.deepEqual([state(w, itemId), must(w, w.S, 'get_capture', { captureId }).capture.status], ['taken', 'needs_review']);
});

test('under warn, sending back names the bill that looks like it and goes through; a bill linked to another item is not asked about', () => {
  const w = world();
  companyKey(w.deps, w.S, 'group.ic_duplicate_check', 'warn');
  const a = send(w);
  const like = typed(w, a.document);
  assert.deepEqual([reject(w, a.itemId).ok, reject(w, a.itemId).alreadyRejected], [true, true]);
  const b = send(w);
  const b1 = typed(w, b.document);
  const gone = reject(w, b.itemId);
  assert.deepEqual([gone.ok, gone.possibleDuplicateOf], [true, [b1.vendorBillId]]);
  assert.ok(like.ok);
  companyKey(w.deps, w.S, 'group.ic_duplicate_check', 'refuse');
  // Named for c, then renumbered to d: it looks like d, but it is c.
  const c = send(w);
  const d = send(w);
  const billC = typed(w, c.document);
  assert.equal(take(w, c.itemId, key('t'), billC.vendorBillId).ok, true);
  must(w, w.S, 'update_vendor_bill_reference', { vendorBillId: billC.vendorBillId, vendorReference: d.document.number, idempotencyKey: 'ref' });
  assert.equal(commit(w, taken(w, d.itemId)).ok, true);
});

test('a bill that only looks like the item asks and never acts: another company\'s invoice under a contact once linked to the partner', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  // The contact stood for the partner by mistake; now another one does, and the first supplier bills the same number and sum.
  link(w, w.S, w.P, { contactId: contact(w, w.S, 'Muster Holding AG Zürich', 'vendor') });
  const captureId = taken(w, itemId);
  must(w, w.S, 'capture_discard', { captureId, idempotencyKey: 'd' });
  const other = typed(w, d);
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(state(w, itemId, w.P, 'sent'), 'taken');
  assert.equal(reject(w, itemId).error, 'possible_duplicate');
  assert.equal(reject(w, itemId, { confirmDuplicate: true }).ok, true);
  assert.equal(state(w, itemId, w.P, 'sent'), 'rejected');
  assert.equal(rowCount(w.deps, 'audit_log', "workspace_id = ? AND action = 'ic_duplicate_override' AND entity_id = ?", w.S, other.vendorBillId), 1);
});

test('Bezugsteuer with a retention, posted: the bill is still found by its sum', () => {
  const w = world();
  const { itemId, document: d } = send(w, [{ description: 'Werk', unitPriceMinor: 10007, taxCode: 'EXPORT0' }]);
  must(w, w.S, 'create_account', { number: '2009', name: 'Garantierückbehalt', type: 'liability', idempotencyKey: 'acc' });
  companyKey(w.deps, w.S, 'bills.retention_account', '2009');
  const b = typed(w, d, { taxCode: 'BEZUG', amountIsGross: false, retentionMinor: 1000, retentionDueDate: '2027-07-01' });
  assert.equal(b.ok, true, JSON.stringify(b));
  must(w, w.S, 'post_vendor_bill', { vendorBillId: b.vendorBillId, idempotencyKey: 'p' });
  const r = take(w, itemId);
  assert.deepEqual(r.possibleDuplicateOf, [b.vendorBillId], JSON.stringify(r));
  assert.equal(commit(w, r.captureId, {}, { taxCode: 'BEZUG' }).error, 'possible_duplicate');
  assert.equal(take(w, itemId, 'n', b.vendorBillId).ok, true);
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
});

test('who may not book tells no «booked»: the take links, the next step of a booker tells', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const pdf = must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64;
  const early = must(w, w.S, 'capture_document', { contentBase64: pdf, mime: 'application/pdf', filename: 'mail.pdf', idempotencyKey: 'm' }).captureId;
  const booked = commit(w, early, { corrections: [{ key: 'amount', value: { minor: d.totalMinor, currency: 'CHF' } }, { key: 'invoice_no', value: d.number }] }, { vendorId: w.vendor, billDate: d.issueDate, expenseAccountId: accountId(w.deps, w.S, '6500'), taxCode: 'VST-M' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  const role = must(w, w.S, 'define_role', { name: 'Ablage', capabilities: ['read_master_data', 'read_books', 'manage_files'], idempotencyKey: 'role' });
  seatPerson(w.deps, w.S, 'mia', 'mia@muster.example', role.roleId);
  const mia = (input) => call({ ...w.deps, actor: 'mia' }, 'ic_document_take', { workspaceId: w.S, itemId, idempotencyKey: key('m'), ...input });
  const r = mia({});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(state(w, itemId, w.P, 'sent'), 'taken');
  assert.equal(mia({ vendorBillId: booked.targetId }).error, 'permission_denied');
  must(w, w.S, 'post_vendor_bill', { vendorBillId: booked.targetId, idempotencyKey: 'p' });
  assert.equal(state(w, itemId, w.P, 'sent'), 'booked');
});

test('§H-TENANT: the contact another company has for the partner is never proposed or matched here', () => {
  const w = world();
  const { itemId, document: d } = send(w);
  const foreign = contact(w, w.H, 'Muster Holding AG', 'vendor');
  link(w, w.H, w.P, { contactId: foreign });
  // Its row is the newer one, so a look-up without the company would answer it first.
  const row = w.deps.store.db.prepare('SELECT * FROM ic_partner WHERE company_workspace_id = ? AND contact_id = ?').get(w.H, foreign);
  w.deps.store.db.prepare('INSERT INTO ic_partner (group_id, company_workspace_id, partner_company_id, seq, contact_id, default_expense_account, set_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(row.group_id, w.H, w.P, row.seq + 1, foreign, null, row.set_by, '2099-01-01T00:00:00.000Z');
  const captureId = taken(w, itemId);
  assert.equal(fieldsOf(w, captureId).vendor_contact_id, w.vendor);
  const r = commit(w, captureId);
  assert.equal(bill(w, r.targetId).contact_id, w.vendor);
  must(w, w.H, 'vat_seed_defaults', {});
  const other = run(w, w.H, 'create_vendor_bill', { vendorId: foreign, billDate: d.issueDate, vendorReference: d.number, amountMinor: d.totalMinor, currency: 'CHF', taxCode: 'none', expenseAccountId: accountId(w.deps, w.H, '6500'), idempotencyKey: 'h' });
  assert.deepEqual([other.ok, other.icItem], [true, undefined], JSON.stringify(other));
});

test('US-A46.91: the own map names the input code; a rate with no code is asked for, never guessed', () => {
  const w = world();
  must(w, w.S, 'ic_vat_map_set', { partnerCompanyId: w.P, senderCode: 'UST81', senderRateBp: 810, receiverCode: 'VST-I', idempotencyKey: 'map' });
  const r = commit(w, taken(w, send(w).itemId));
  assert.equal(bill(w, r.targetId).tax_code, 'VST-I');
  assert.equal(commit(w, taken(w, send(w, TWO_RATES).itemId), {}, { taxCode: 'VST-M' }).reason, 'several_rates');
  w.deps.store.db.prepare("UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND rate_bp = 260 AND kind = 'input'").run(w.S);
  const asked = commit(w, taken(w, send(w, TWO_RATES).itemId));
  assert.deepEqual([asked.error, asked.senderCode, asked.senderRateBp], ['needs_input_tax_code', 'UST26', 260]);
});

test('US-A46.98: sent back with a reason: the draft is discarded, the sender reads it and may cancel; it is final', () => {
  const w = world();
  const { id, itemId } = send(w);
  const captureId = taken(w, itemId);
  const { result: r, changes } = changesBy(w.deps, [w.P, w.H], () => reject(w, itemId, { reason: 'Nicht bestellt' }));
  assert.deepEqual([r.ok, r.state, r.alreadyRejected], [true, 'rejected', false]);
  assert.deepEqual(changes, []);
  assert.equal(must(w, w.S, 'get_capture', { captureId }).capture.status, 'discarded');
  assert.equal(must(w, w.P, 'ic_document_get', { direction: 'sent', itemId }).history.at(-1).reason, 'Nicht bestellt');
  assert.equal(reject(w, itemId, { reason: 'anders' }).alreadyRejected, true);
  assert.deepEqual([take(w, itemId).error, commit(w, captureId).error], ['already_closed', 'invalid_state']);
  assert.equal(must(w, w.P, 'transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'x' }).ok, true);
  const direct = send(w);
  assert.equal(reject(w, direct.itemId).state, 'rejected', 'also before it was taken');
});

test('a discarded draft keeps the item taken; taking again makes one new draft and moves the link', () => {
  const w = world();
  const { itemId } = send(w);
  const first = taken(w, itemId);
  must(w, w.S, 'capture_discard', { captureId: first, idempotencyKey: 'dis' });
  assert.equal(state(w, itemId), 'taken');
  const second = taken(w, itemId);
  assert.notEqual(second, first);
  assert.equal(rowCount(w.deps, 'ic_inbox_link'), 1);
  assert.equal(rowCount(w.deps, 'ic_outbox', "kind = 'receipt_taken'"), 1);
  assert.equal(commit(w, second).ok, true);
  assert.throws(() => w.deps.store.db.prepare('UPDATE ic_inbox_link SET capture_id = ?').run('x'), /append_only/, 'never away from a live draft');
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM ic_inbox_link').run(), /append_only/);
});

test('US-A46.97: typed after the take, taken after it was typed: the second is refused and names the first', () => {
  const w = world();
  const a = send(w);
  const captureId = taken(w, a.itemId);
  const typedSecond = typed(w, a.document, { vendorReference: ` ${a.document.number.toLowerCase()} ` });
  assert.deepEqual([typedSecond.error, typedSecond.icItem?.itemId, typedSecond.icDraft], ['possible_duplicate', a.itemId, captureId], JSON.stringify(typedSecond));
  const expense = run(w, w.S, 'record_expense', { vendorId: w.vendor, billDate: a.document.issueDate, vendorReference: a.document.number, amountMinor: a.document.totalMinor, currency: 'CHF', taxCode: 'VST-M', expenseAccountId: accountId(w.deps, w.S, '6500'), idempotencyKey: key('re') });
  assert.equal(expense.error, 'possible_duplicate');
  assert.equal(commit(w, captureId).ok, true, 'the draft of the item itself is no second one');
  assert.equal(typed(w, a.document).error, 'possible_duplicate');

  const b = send(w);
  const plain = typed(w, b.document);
  assert.deepEqual([plain.ok, plain.icItem?.state], [true, 'sent'], 'the first one goes through and names the open item');
  const late = take(w, b.itemId);
  assert.deepEqual(late.possibleDuplicateOf, [plain.vendorBillId]);
  const refused = commit(w, late.captureId);
  assert.deepEqual([refused.error, refused.duplicateOf], ['possible_duplicate', [plain.vendorBillId]]);
  assert.equal(state(w, b.itemId), 'taken');
});

test('US-A46.97: a confirmed second bill books once and stands in the change log; warn names, off is silent, a void frees', () => {
  const w = world();
  const a = send(w);
  const first = commit(w, taken(w, a.itemId));
  const second = typed(w, a.document, { confirmDuplicate: true });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(rowCount(w.deps, 'audit_log', "action = 'ic_duplicate_override' AND entity_id = ?", second.vendorBillId), 1);
  assert.equal(must(w, w.S, 'update_vendor_bill_draft', { vendorBillId: second.vendorBillId, title: 'Zweite', idempotencyKey: 'ed' }).ok, true, 'an edit asks nothing again');
  assert.equal(typed(w, a.document).error, 'possible_duplicate');
  for (const id of [first.targetId, second.vendorBillId]) {
    must(w, w.S, 'post_vendor_bill', { vendorBillId: id, idempotencyKey: `p-${id}` });
    must(w, w.S, 'void_vendor_bill', { vendorBillId: id, reason: 'Test', idempotencyKey: `v-${id}` });
  }
  assert.equal(typed(w, a.document).ok, true, 'after the voids one booking is possible');
  assert.equal(typed(w, a.document).error, 'possible_duplicate', 'and the next is refused again');
  companyKey(w.deps, w.S, 'bills.duplicate_check', 'off');
  companyKey(w.deps, w.S, 'group.ic_duplicate_check', 'warn');
  const warned = typed(w, a.document);
  assert.deepEqual([warned.ok, warned.icItem?.itemId, warned.possibleDuplicateOf?.length], [true, a.itemId, 1]);
  companyKey(w.deps, w.S, 'group.ic_duplicate_check', 'off');
  const silent = typed(w, a.document);
  assert.deepEqual([silent.ok, silent.icItem, silent.possibleDuplicateOf], [true, undefined, undefined]);
});

test('a rejected or cancelled item is no hindrance to a bill, only a word', () => {
  const w = world();
  const a = send(w);
  assert.equal(reject(w, a.itemId).ok, true);
  assert.deepEqual([typed(w, a.document).icItem?.state], ['rejected']);
  const b = send(w);
  must(w, w.P, 'transition_document', { documentId: b.id, to: 'cancelled', idempotencyKey: 'x' });
  assert.equal(take(w, b.itemId).error, 'already_closed');
  assert.deepEqual([typed(w, b.document).icItem?.state], ['cancelled']);
});

test('the same paper came by e-mail first: that draft stands for the item, and a bill already made from it too', () => {
  const w = world();
  const paper = (itemId) => must(w, w.S, 'ic_document_get', { direction: 'received', itemId, includePdf: true }).pdfBase64;
  const a = send(w);
  const mailed = must(w, w.S, 'capture_document', { contentBase64: paper(a.itemId), mime: 'application/pdf', filename: 'mail.pdf', idempotencyKey: 'm1' }).captureId;
  const r = take(w, a.itemId);
  assert.deepEqual([r.captureId, r.linkedExisting], [mailed, true]);
  assert.equal(commit(w, mailed).ok, true);

  const b = send(w);
  const early = must(w, w.S, 'capture_document', { contentBase64: paper(b.itemId), mime: 'application/pdf', filename: 'mail2.pdf', idempotencyKey: 'm2' }).captureId;
  const booked = commit(w, early, { corrections: [{ key: 'amount', value: { minor: b.document.totalMinor, currency: 'CHF' } }, { key: 'invoice_no', value: b.document.number }] }, { vendorId: w.vendor, billDate: b.document.issueDate, expenseAccountId: accountId(w.deps, w.S, '6500'), taxCode: 'VST-M' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  const late = take(w, b.itemId);
  assert.deepEqual([late.ok, late.possibleDuplicateOf], [true, [booked.targetId]], JSON.stringify(late));
  assert.equal(state(w, b.itemId, w.P, 'sent'), 'booked');
});

test('§H-TENANT and rights: only the addressee takes or rejects, with the right of its Belegeingang', () => {
  const w = world();
  const { itemId } = send(w);
  for (const company of [w.P, w.H]) {
    for (const verb of ['ic_document_take', 'ic_document_reject']) assert.equal(run(w, company, verb, { itemId, idempotencyKey: key('h') }).error, 'not_found', `${company} ${verb}`);
  }
  const reader = must(w, w.S, 'define_role', { name: 'Leserin', capabilities: ['read_master_data', 'read_books'], idempotencyKey: 'role' });
  seatPerson(w.deps, w.S, 'mia', 'mia@muster.example', reader.roleId);
  for (const verb of ['ic_document_take', 'ic_document_reject']) assert.equal(call({ ...w.deps, actor: 'mia' }, verb, { workspaceId: w.S, itemId, idempotencyKey: key('m') }).error, 'permission_denied');
  assert.equal(state(w, itemId), 'sent');
  assert.equal(rowCount(w.deps, 'captures'), 0);
});

test('a Gutschrift is not taken as an invoice, and can be sent back', () => {
  const w = world();
  const { id } = send(w);
  const d = must(w, w.P, 'create_credit_note', { fromInvoiceId: id, mode: 'full', idempotencyKey: 'cn' });
  const r = must(w, w.P, 'issue_credit_note', { creditNoteId: d.creditNoteId ?? d.document?.id ?? d.creditNote?.id, idempotencyKey: 'ci' });
  const itemId = r.icMirror.itemId;
  assert.deepEqual([take(w, itemId).reason, take(w, itemId).wayOut], ['credit_note_by_hand', 'create_vendor_credit']);
  assert.equal(reject(w, itemId).state, 'rejected');
});
