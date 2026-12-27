// @ts-nocheck
/**
 * D346, A11 US-A11.30 and .31: what is asked before an invoice goes out: dates that look wrong, the same invoice twice.
 * Every question is off by default and then the answer is what it was. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { issueQuestions } from '../../dist/core/sales/issueChecks.js';
import { book } from './so-w0-support.mjs';
import { transitionDocument } from '../../dist/core/sales/index.js';

/** What the checks said; what the paper lacks (`vat_number_missing` and the like) is another matter. */
const said = (r) => (r.warnings ?? []).filter((x) => x.setting !== undefined);
const codes = (r) => said(r).map((x) => x.code);

function world(settings = {}) {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  for (const [key, value] of Object.entries(settings)) setting(key, value);
  const draft = (more = {}) =>
    w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81' }], ...more, idempotencyKey: w.key('d') }).document.id;
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
  return { w, setting, draft, issue };
}
/** The answer without what every document has of its own. */
const shape = (r) => JSON.stringify(r, (k, v) => (['id', 'documentId', 'postedEntryId', 'reference', 'swissQrPayload', 'number', 'messages', 'message', 'unstructuredMessage'].includes(k) ? '·' : v));

test('S2: due before the issue date is named under warn, silent when off, and due on the day is right', () => {
  const off = world();
  const on = world({ 'invoices.date_check': 'warn' });
  const late = { dueDate: '2025-01-14' };
  const quiet = off.issue(off.draft(late));
  assert.deepEqual([quiet.ok, said(quiet)], [true, []], 'today: issued without a word');
  const told = on.issue(on.draft(late));
  assert.deepEqual([told.ok, said(told)], [true, [{ code: 'due_before_issue', setting: 'invoices.date_check', issueDate: '2026-07-16', dueDate: '2025-01-14' }]]);
  assert.deepEqual(codes(on.issue(on.draft({ dueDate: '2026-07-16' }))), []);
  assert.deepEqual(codes(on.issue(on.draft())), [], 'a due date the terms give is never early');
});

test('S6: a supply date more than a year away is named with every place that says it; a year to the day is right', () => {
  const { w, draft, issue } = world({ 'invoices.date_check': 'warn' });
  const line = (more) => ({ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81', ...more });
  const far = issue(draft({ supplyDate: '2036-07-16', lines: [line({}), line({ supplyDate: '2025-07-15' }), line({ supplyDate: '2026-07-01', supplyPeriodEnd: '2027-07-17' })] }));
  assert.equal(far.ok, true, JSON.stringify(far));
  assert.deepEqual(said(far)[0], {
    code: 'supply_date_far',
    setting: 'invoices.date_check',
    issueDate: '2026-07-16',
    dates: [
      { position: null, field: 'supplyDate', date: '2036-07-16' },
      { position: 2, field: 'supplyDate', date: '2025-07-15' },
      { position: 3, field: 'supplyPeriodEnd', date: '2027-07-17' },
    ],
    count: 3,
  });
  for (const supplyDate of ['2025-07-16', '2027-07-16']) assert.deepEqual(codes(issue(draft({ supplyDate }))), [], supplyDate);
  // 29.02. has no day in the year before: 28.02. is the edge.
  const leap = (supplyDate) => {
    const id = draft({ supplyDate });
    return transitionDocument(w.ctx, { documentId: id, to: 'issued' }, { at: '2024-02-29T10:00:00.000Z' });
  };
  assert.deepEqual([codes(leap('2023-02-28')), codes(leap('2023-02-27'))], [[], ['supply_date_far']]);
});

test('S6, repaired without a setting: a supply date before the first known rate names itself and the first day', () => {
  const { draft, issue } = world();
  const r = issue(draft({ supplyDate: '2016-07-16' }));
  assert.deepEqual([r.ok, r.error, r.line, r.reason, r.field, r.supplyDate, r.earliestKnownDay], [false, 'vat_build_failed', 1, 'rate_era_unknown', 'supplyDate', '2016-07-16', '2018-01-01']);
});

test('S11: the same net amount in another currency is another invoice', () => {
  const { w, setting, draft, issue } = world();
  issue(draft({ reference: 'Bestellung 4711' }));
  setting('invoices.duplicate_check', 'warn');
  const row = { ...w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(draft({ reference: 'Bestellung 4711' })) };
  const asked = (currency) => issueQuestions(w.ctx, { ...row, currency }, { issueDay: () => '2026-07-16', dueDate: () => null }).map((q) => q.code);
  assert.deepEqual([asked('CHF'), asked('EUR')], [['possible_duplicate'], []]);
});

test('S11: the same reference, net amount and currency for the same customer is named with the earlier invoice', () => {
  const { w, setting, draft, issue } = world();
  const bill = (more = {}) => ({ reference: 'Bestellung 4711', ...more });
  const first = issue(draft(bill())).document;
  assert.deepEqual(codes(issue(draft(bill()))), [], 'off: nothing is compared');
  setting('invoices.duplicate_check', 'warn');
  const again = issue(draft(bill({ reference: ' bestellung 4711 ' })));
  assert.deepEqual([again.ok, said(again)[0].code, said(again)[0].count, said(again)[0].documents.at(-1)], [true, 'possible_duplicate', 2, { documentId: first.id, number: first.number, issueDate: '2026-07-16' }]);
  const line = (unitPriceMinor) => [{ description: 'Regal', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' }];
  assert.deepEqual(codes(issue(draft(bill({ lines: line(25001) })))), [], 'another amount');
  assert.deepEqual(codes(issue(draft(bill({ reference: 'Bestellung 4712' })))), [], 'another reference');
  assert.deepEqual(codes(issue(draft())), [], 'no reference, nothing to compare');
  // US-A10.34: a reference put right after the issue. The customer may order by either.
  setting('documents.edit_after_issue', 'on');
  const right = issue(draft(bill({ reference: 'Bestellung 5000' }))).document;
  w.must('issued_document_edit', { documentId: right.id, fields: { reference: 'Bestellung 5001' }, idempotencyKey: 'put-right' });
  for (const reference of ['Bestellung 5001', 'Bestellung 5000']) {
    const asked = said(issue(draft(bill({ reference }))))[0];
    assert.deepEqual([asked?.code, asked?.documents.at(-1).documentId], ['possible_duplicate', right.id], reference);
  }
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Schreinerei Lindt', idempotencyKey: 'o' }).contact.id;
  assert.deepEqual(codes(issue(draft(bill({ contactId: other })))), [], 'another customer');
});

test('S11: contacts merged into one are one customer, a cancelled invoice and a draft do not count, and another book is not read', () => {
  const o = world({ 'invoices.duplicate_check': 'warn' });
  const twin = o.w.must('create_contact', { partyRole: 'customer', name: 'Bäckerei Moser', idempotencyKey: 't' }).contact.id;
  const mine = o.issue(o.draft({ contactId: twin, reference: 'PO 9' })).document.id;
  o.w.must('contacts_merge', { targetId: o.w.contactId, sourceId: twin, idempotencyKey: 'm' });
  o.draft({ reference: 'PO 9' });
  const r = o.issue(o.draft({ reference: 'PO 9' }));
  assert.deepEqual(said(r)[0].documents.map((d) => d.documentId), [mine]);
  for (const documentId of [mine, r.document.id]) o.w.must('transition_document', { documentId, to: 'cancelled', idempotencyKey: o.w.key('c') });
  assert.deepEqual(codes(o.issue(o.draft({ reference: 'PO 9' }))), [], 'both are cancelled, the draft never counted');
  // The same store, another book, the same customer row by value.
  const theirs = book({ store: o.w.store, ids: o.w.ids, name: 'Zweites Buch AG' });
  theirs.must('settings_set', { key: 'invoices.duplicate_check', value: 'warn', idempotencyKey: 's' });
  const d = theirs.must('create_document', { type: 'invoice', contactId: theirs.contactId, reference: 'PO 9', lines: [{ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81' }], idempotencyKey: 'd' }).document.id;
  assert.deepEqual(codes(theirs.run('issue_invoice', { invoiceId: d, idempotencyKey: 'i' })), []);
});

test('off is today: an issue that every question would name answers the same bytes as before, and a warning never blocks a retry', () => {
  const make = (settings) => {
    const o = world(settings);
    const id = o.draft({ dueDate: '2025-01-14', reference: 'PO 1' });
    return { o, id, r: o.w.run('issue_invoice', { invoiceId: id, idempotencyKey: 'one' }) };
  };
  const off = make({});
  const on = make({ 'invoices.date_check': 'warn' });
  assert.equal(codes(on.r).length, 1);
  assert.equal(shape({ ...on.r, warnings: on.r.warnings.filter((x) => x.setting === undefined) }), shape(off.r), 'the warning is all that differs');
  assert.deepEqual(on.o.w.run('issue_invoice', { invoiceId: on.id, idempotencyKey: 'one' }), on.r, 'a retry repeats it');
});
