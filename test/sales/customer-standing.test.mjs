// @ts-nocheck
/**
 * D343 (C00 US-C00.34 to US-C00.36): a customer who is blocked, paused, no longer active or late, on every way a sales
 * document comes into being.
 *
 *  1. THE WALK: every statement that inserts a sales document or a sales order, and every caller of the four functions
 *     that hold them, is named here with whether it asks. A new one fails until somebody decides.
 *  2. Each way asked for real: refused with every reason named and nothing written, let through with a reason that is
 *     written down once, a replay included.
 *  3. What is never asked: a credit note, a payment, a reminder, a cancellation, a migrated document.
 *  4. The days are the book's own (time.zone), and nothing set means nothing changes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMigratedDocument } from '../../dist/core/sales/index.js';
import { world, codes, told, refused } from './customer-standing-support.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const FILES = sourceFiles(join(ROOT, 'src')).map((p) => ({ rel: relative(ROOT, p), text: readFileSync(p, 'utf8') }));

test('the walk: a sales document and a sales order are inserted in four places, three of which ask', () => {
  const found = {};
  for (const { rel, text } of FILES) {
    const n = [...text.matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:document|sales_order)\s*\(/gi)].length;
    if (n > 0) found[rel] = n;
  }
  // document.ts: createDocument and convertDocument ask, createMigratedDocument does not (it records what happened).
  // salesOrders.ts: createSalesOrder asks.
  assert.deepEqual(found, { 'src/core/sales/document.ts': 3, 'src/core/sales/salesOrders.ts': 1 });
});

test('the walk: every caller that makes a document is known, with what it is asked', () => {
  // `ask`: refused for a stop, late and over the limit follow their settings. `tell`: refused for a stop, the rest is
  // only told, because the work is done or nobody sits there. `never`: a credit note, or a rolled book.
  const KNOWN = {
    'src/api/registry.ts': 'ask', // create_document, convert_document, duplicate_document
    'src/api/sales-order-actions.ts': 'ask',
    'src/core/cash/pos/sale.ts': 'ask', // a sale on account
    'src/core/sales/document.ts': 'ask', // duplicateDocument
    'src/core/sales/quotes.ts': 'ask', // quotes_create, quotes_convert; quotes_revise tells
    'src/core/sales/salesOrders.ts': 'ask', // from a quote, a copy; the invoice of an order tells
    'src/core/sales/salesAgreements.ts': 'ask', // a call-off makes its order through createSalesOrder
    'src/core/billing/timeBilling.ts': 'tell',
    'src/core/retainers/draws.ts': 'tell',
    'src/core/sales/creditNote.ts': 'never',
    'src/core/onboarding/demo.ts': 'ask', // the demo company: nobody in it is blocked
  };
  const found = new Set();
  for (const { rel, text } of FILES) {
    for (const m of text.matchAll(/(function\s+)?\b(createDocument|convertDocument|duplicateDocument|createSalesOrder)\(/g)) if (m[1] === undefined) found.add(rel);
  }
  assert.deepEqual([...found].sort(), Object.keys(KNOWN).sort());
  // The recurring run dispatches the verbs, so it is named by the verb: unattended, so it is told and never asked.
  const byVerb = FILES.filter(({ rel, text }) => rel.startsWith('src/core/') && /['"]create_document['"],\s*\n?\s*\{/.test(text)).map((f) => f.rel);
  assert.deepEqual(byVerb, ['src/core/recurring/recurring.ts']);
  assert.match(FILES.find((f) => f.rel === 'src/core/recurring/recurring.ts').text, /\[UNATTENDED\]: true/);
});

test('nothing set: every document answers as before and nothing is written about a customer', () => {
  const w = world();
  const contactId = w.customer();
  w.late(contactId, 200);
  const d = w.must('create_document', w.doc('invoice', contactId));
  assert.deepEqual(told(d), []);
  w.must('issue_invoice', { invoiceId: d.document.id, idempotencyKey: 'i' });
  const o = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o' });
  assert.deepEqual(told(o), []);
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'oc' });
  assert.equal(w.rows.overrides().length, 0);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM contact_standing'), 0);
  const standing = w.must('contacts_standing', { contactId, documentType: 'invoice' });
  assert.equal(standing.state, 'active');
  assert.deepEqual(standing.newDocument.reasons, []);
});

test('the reach of a block: orders, invoices, all', () => {
  const EXPECT = { orders: { quote: true, order: false, invoice: true }, invoices: { quote: true, order: false, invoice: false }, all: { quote: false, order: false, invoice: false } };
  for (const [scope, allowed] of Object.entries(EXPECT)) {
    const w = world();
    const contactId = w.customer();
    w.block(contactId, scope);
    for (const [type, goes] of Object.entries(allowed)) {
      const r = w.run('create_document', w.doc(type, contactId));
      assert.equal(r.ok, goes, `${scope} ${type}: ${JSON.stringify(r)}`);
      if (!goes) assert.equal(r.error, 'customer_blocked');
      const asked = w.must('contacts_standing', { contactId, documentType: type });
      assert.equal(asked.newDocument.needsReason, !goes, 'the read says what the create will say');
    }
    assert.equal(w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' }).ok, false);
  }
});

test('every reason that holds is named, a reason lets the document through once, and it is written down', () => {
  const w = world();
  w.set('contacts.late_notice', 'reason');
  const contactId = w.customer();
  w.late(contactId, 40);
  w.block(contactId, 'all', 'Gerichtsfall');
  w.must('contacts_set_standing', { contactId, activeUntil: '2026-06-30', pausedFrom: '2026-07-01', pausedTo: '2026-07-31', remark: 'Betriebsferien', idempotencyKey: 'days' });
  w.must('archive_contact', { contactId });
  const before = w.rows.documents();
  const input = w.doc('invoice', contactId);
  const no = refused(w.run('create_document', input), 'customer_blocked');
  assert.deepEqual(codes(no), ['customer_blocked', 'customer_inactive', 'customer_paused', 'customer_late', 'contact_archived']);
  assert.equal(no.overrideWith, 'overrideReason');
  assert.equal(no.reasons[0].reason, 'Gerichtsfall');
  assert.equal(no.reasons[3].count, 1);
  assert.equal(no.reasons[3].oldestDays, 40);
  assert.equal(w.rows.documents(), before, 'nothing written');

  // A refusal is no act, so the same key carries the call that has the reason.
  const act = { ...input, overrideReason: ' Vorauszahlung ist da ' };
  const yes = w.must('create_document', act);
  assert.deepEqual(yes.warnings.map((x) => x.code), ['contact_archived', 'customer_blocked', 'customer_inactive', 'customer_paused', 'customer_late']);
  const replay = w.must('create_document', act);
  assert.equal(replay.document.id, yes.document.id);
  assert.equal(w.rows.documents(), before + 1);
  const [row, ...more] = w.rows.overrides();
  assert.equal(more.length, 0, 'one row for one act, the replay writes none');
  assert.deepEqual([row.entity_kind, row.entity_id, row.reason, row.actor], ['document', yes.document.id, 'Vorauszahlung ist da', 'user_1']);
  assert.deepEqual(JSON.parse(row.codes), ['customer_blocked', 'customer_inactive', 'customer_paused', 'customer_late']);
  assert.equal(w.rows.audit('customer_standing_override').length, 1);
  assert.ok(w.rows.notes(contactId).some((n) => n.body.includes('Grund: Vorauszahlung ist da')));
});

test('an archived contact alone is refused exactly as before', () => {
  const w = world();
  const contactId = w.customer();
  w.must('archive_contact', { contactId });
  const r = w.run('create_document', w.doc('invoice', contactId));
  assert.deepEqual(r, { ok: false, error: 'contact_archived', field: 'contactId', contactId, warning: true, overrideWith: 'overrideReason' });
  assert.equal(w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' }).ok, true, 'an order never asked about it');
});

test('who may give the reason: anyone, only a person, nobody', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId);
  const agent = w.as('agent');
  const ask = (run, key) => run('create_document', { ...w.doc('invoice', contactId), overrideReason: 'Ausnahme', idempotencyKey: key });
  assert.equal(ask(agent, 'a1').ok, true, 'with_reason, the default');
  w.set('contacts.override_standing', 'person');
  const r = refused(ask(agent, 'a2'), 'customer_blocked');
  assert.deepEqual([r.override, r.setting, r.overrideWith], ['person_only', 'contacts.override_standing', undefined]);
  assert.equal(ask(w.run, 'a3').ok, true);
  w.set('contacts.override_standing', 'never');
  assert.equal(refused(ask(w.run, 'a4'), 'customer_blocked').override, 'never');
  assert.equal(w.must('contacts_standing', { contactId, documentType: 'invoice' }).newDocument.refused, true);
});

test('a long reason is refused, not cut', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId);
  assert.equal(refused(w.run('create_document', w.doc('invoice', contactId, { overrideReason: 'x'.repeat(501) })), 'invalid_input').field, 'overrideReason');
});

test('the days are the calendar days of the book (time.zone), not of the clock', () => {
  const w = world();
  const until = w.customer('Pension Sonnegg GmbH');
  const paused = w.customer('Bootswerft Ahorn GmbH');
  w.must('contacts_set_standing', { contactId: until, activeUntil: '2026-07-16', idempotencyKey: 'u' });
  w.must('contacts_set_standing', { contactId: paused, pausedFrom: '2026-07-17', pausedTo: '2026-07-20', idempotencyKey: 'p' });
  // 21:30 UTC is still the 16th in Zurich, 22:30 UTC is the 17th there.
  const before = w.as('user_1', '2026-07-16T21:30:00.000Z');
  const after = w.as('user_1', '2026-07-16T22:30:00.000Z');
  assert.equal(before('create_document', w.doc('invoice', until)).ok, true);
  assert.equal(before('create_document', w.doc('invoice', paused)).ok, true);
  assert.equal(after('create_document', w.doc('invoice', until)).error, 'customer_inactive');
  assert.equal(after('create_document', w.doc('invoice', paused)).error, 'customer_paused');
  assert.equal(w.as('user_1', '2026-07-20T21:30:00.000Z')('create_document', w.doc('quote', paused)).error, 'customer_paused', 'the last day counts');
  assert.equal(w.as('user_1', '2026-07-20T22:30:00.000Z')('create_document', w.doc('quote', paused)).ok, true);
  assert.equal(after('contacts_standing', { contactId: until }).state, 'inactive');
});

test('a late customer: off says nothing, warn tells, reason asks; the days setting and a covered invoice', () => {
  const w = world();
  const contactId = w.customer();
  const late = w.late(contactId, 20);
  const make = (type = 'quote', extra = {}) => w.run('create_document', w.doc(type, contactId, extra));
  assert.deepEqual(told(make()), []);
  w.set('contacts.late_notice', 'warn');
  for (const type of ['quote', 'order', 'invoice']) assert.deepEqual(told(make(type)), ['customer_late'], type);
  assert.deepEqual(told(w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' })), ['customer_late']);
  assert.deepEqual(told(w.run('quotes_create', { contactId, lines: [w.line()], idempotencyKey: 'q' })), ['customer_late']);
  assert.equal(w.rows.overrides().length, 0, 'a notice is no exception');
  w.set('contacts.late_after_days', 20);
  assert.deepEqual(told(make()), [], '20 days is not more than 20');
  w.set('contacts.late_after_days', 19);
  assert.deepEqual(told(make()), ['customer_late']);
  w.set('contacts.late_notice', 'reason');
  const r = refused(make(), 'customer_late');
  assert.deepEqual([r.reasons[0].documentIds, r.reasons[0].openMinor], [[late], 108100]);
  assert.deepEqual(told(make('quote', { overrideReason: 'Zahlt morgen' })), ['customer_late']);
  const credit = w.must('create_credit_note', { fromInvoiceId: late, idempotencyKey: 'cn' });
  w.must('issue_credit_note', { creditNoteId: credit.document.id, idempotencyKey: 'cni' });
  assert.deepEqual(told(make()), [], 'an invoice a credit note covers is not late');
  const half = w.late(contactId, 20, 200000);
  const part = w.must('create_credit_note', { fromInvoiceId: half, mode: 'partial', amountMinor: 50000, idempotencyKey: 'cn-part' });
  w.must('issue_credit_note', { creditNoteId: part.document.id, idempotencyKey: 'cni-part' });
  assert.equal(make('quote', { overrideReason: 'Zahlt morgen' }).warnings.find((x) => x.code === 'customer_late').openMinor, 216200 - w.count('SELECT total_minor AS n FROM document WHERE id = ?', part.document.id), 'a part credited comes off what is late');
});

test('a credit note, a payment and a reminder go to a blocked customer', () => {
  const w = world();
  const contactId = w.customer();
  const a = w.late(contactId, 60);
  const b = w.late(contactId, 60);
  w.block(contactId, 'all');
  w.set('contacts.override_standing', 'never');
  const credit = w.must('create_credit_note', { fromInvoiceId: a, idempotencyKey: 'cn' });
  w.must('issue_credit_note', { creditNoteId: credit.document.id, idempotencyKey: 'cni' });
  w.pay(contactId, 50000, [{ documentId: b, amountMinor: 50000 }]);
  const run = w.must('propose_dunning_run', { idempotencyKey: 'run' });
  assert.ok(JSON.stringify(run).includes(b), 'the reminder run still lists the invoice');
});

test('a draft from before the block: asked again at the issue, unless the setting says new documents only', () => {
  const w = world();
  const contactId = w.customer();
  const d = w.must('create_document', w.doc('invoice', contactId)).document.id;
  const later = w.must('create_document', w.doc('invoice', contactId)).document.id;
  const order = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.block(contactId);
  const entries = w.rows.entries();
  assert.equal(refused(w.run('issue_invoice', { invoiceId: d, idempotencyKey: 'i1' }), 'customer_blocked').overrideWith, 'overrideCustomer, overrideReason');
  // A reason alone answers another question on this verb (a price that differs from the order).
  refused(w.run('issue_invoice', { invoiceId: d, overrideReason: 'Preis stimmt', idempotencyKey: 'i2' }), 'customer_blocked');
  refused(w.run('transition_document', { documentId: d, to: 'issued', idempotencyKey: 'i3' }), 'customer_blocked');
  refused(w.run('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'c1' }), 'customer_blocked');
  assert.equal(w.rows.entries(), entries, 'nothing posted, no number used');
  const yes = w.must('issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: 'Letzte Lieferung', idempotencyKey: 'i1' });
  assert.deepEqual(told(yes), ['customer_blocked']);
  assert.equal(w.rows.entries(), entries + 1);
  w.must('issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: 'Letzte Lieferung', idempotencyKey: 'i1' });
  assert.equal(w.rows.entries(), entries + 1, 'the replay posts nothing');
  assert.equal(w.rows.overrides().length, 1);
  w.must('sales_order_confirm', { salesOrderId: order, overrideCustomer: true, overrideReason: 'Material ist zugeschnitten', idempotencyKey: 'c2' });
  assert.equal(w.rows.overrides()[1].entity_kind, 'sales_order');
  w.set('contacts.block_reach', 'new_only');
  w.must('issue_invoice', { invoiceId: later, idempotencyKey: 'i4' });
});

test('a document let through once is not asked again, unless the block is newer than the reason', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId);
  const d = w.must('create_document', w.doc('invoice', contactId, { overrideReason: 'Bar bezahlt' })).document.id;
  const e = w.must('create_document', w.doc('invoice', contactId, { overrideReason: 'Bar bezahlt' })).document.id;
  w.must('issue_invoice', { invoiceId: d, idempotencyKey: 'i1' });
  const tomorrow = w.as('user_1', '2026-07-17T08:00:00.000Z');
  assert.equal(tomorrow('contacts_set_standing', { contactId, blockScope: 'all', blockReason: 'Konkurs', idempotencyKey: 'b2' }).ok, true);
  assert.equal(tomorrow('issue_invoice', { invoiceId: e, idempotencyKey: 'i2' }).error, 'customer_blocked');
});

test('a pause and an end day leave drafts to be finished', () => {
  const w = world();
  const contactId = w.customer();
  const d = w.must('create_document', w.doc('invoice', contactId)).document.id;
  w.must('contacts_set_standing', { contactId, activeUntil: '2026-07-01', idempotencyKey: 's' });
  w.must('update_document', { documentId: d, patch: { notes: 'Danke' }, idempotencyKey: 'u' });
  w.must('issue_invoice', { invoiceId: d, idempotencyKey: 'i' });
});

test('a draft that gets a blocked customer is judged like a new one; saving its own customer asks nothing', () => {
  const w = world();
  const free = w.customer('Hotel Birkenhof AG');
  const blocked = w.customer('Gasthof Krone Talbach');
  const d = w.must('create_document', w.doc('invoice', free)).document.id;
  const o = w.must('sales_order_create', { contactId: free, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  const q = w.must('quotes_create', { contactId: free, lines: [w.line()], idempotencyKey: 'q' }).document.id;
  w.block(blocked, 'all');
  const contactOf = (id) => w.store.db.prepare('SELECT contact_id AS c FROM document WHERE id = ?').get(id).c;
  refused(w.run('update_document', { documentId: d, patch: { contactId: blocked }, idempotencyKey: 'u1' }), 'customer_blocked');
  refused(w.run('document_edit', { documentId: d, ops: [{ op: 'set', fields: { contactId: blocked } }], idempotencyKey: 'e1' }), 'customer_blocked');
  refused(w.run('quotes_update', { quoteId: q, patch: { contactId: blocked }, idempotencyKey: 'q1' }), 'customer_blocked');
  refused(w.run('sales_order_update', { salesOrderId: o, contactId: blocked, idempotencyKey: 'o1' }), 'customer_blocked');
  assert.equal(contactOf(d), free);
  const e = w.must('document_edit', { documentId: d, ops: [{ op: 'set', fields: { contactId: blocked } }], overrideReason: 'Neuer Pächter', idempotencyKey: 'e2' });
  assert.deepEqual(told(e), ['customer_blocked']);
  assert.deepEqual(told(w.must('quotes_update', { quoteId: q, patch: { contactId: blocked }, overrideReason: 'Neuer Pächter', idempotencyKey: 'q2' })), ['customer_blocked']);
  assert.deepEqual(told(w.must('sales_order_update', { salesOrderId: o, contactId: blocked, overrideReason: 'Neuer Pächter', idempotencyKey: 'o2' })), ['customer_blocked']);
  assert.equal(w.rows.overrides().length, 3);
  assert.deepEqual(told(w.must('update_document', { documentId: d, patch: { contactId: blocked, notes: 'x' }, idempotencyKey: 'u3' })), []);
  // Taking the change back and doing it again is no new document.
  const newest = w.must('document_history', { documentId: d }).undoable;
  w.must('document_undo', { documentId: d, revisionId: newest, idempotencyKey: 'un' });
  assert.equal(w.rows.overrides().length, 3);
});

test('converting, copying and revising ask; the way out of a quote needs its own reason', () => {
  const w = world();
  const contactId = w.customer();
  const accepted = (key) => {
    const q = w.must('quotes_create', { contactId, lines: [w.line()], idempotencyKey: `q${key}` }).document.id;
    w.must('quotes_send', { quoteId: q, idempotencyKey: `s${key}` });
    w.must('quotes_accept', { quoteId: q, idempotencyKey: `a${key}` });
    return q;
  };
  const [a, b] = [accepted(1), accepted(2)];
  const sent = w.must('quotes_create', { contactId, lines: [w.line()], idempotencyKey: 'q3' }).document.id;
  w.must('quotes_send', { quoteId: sent, idempotencyKey: 's3' });
  const inv = w.must('create_document', w.doc('invoice', contactId)).document.id;
  const so = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.block(contactId, 'all');
  const [docs, orders] = [w.rows.documents(), w.rows.orders()];
  const tries = [
    ['quotes_convert', { quoteId: a, to: 'invoice' }],
    ['convert_document', { documentId: a, toType: 'order' }],
    ['sales_order_from_quote', { quoteId: b }],
    ['quotes_revise', { quoteId: sent }],
    ['duplicate_document', { documentId: inv }],
    ['sales_order_duplicate', { salesOrderId: so }],
  ];
  tries.forEach(([verb, input], i) => refused(w.run(verb, { ...input, idempotencyKey: `n${i}` }), 'customer_blocked'));
  assert.deepEqual([w.rows.documents(), w.rows.orders()], [docs, orders], 'nothing written');
  assert.equal(w.store.db.prepare('SELECT status FROM document WHERE id = ?').get(a).status, 'accepted', 'the quote did not move');
  for (const [verb, input] of tries.filter((_, i) => i !== 1)) {
    const r = w.must(verb, { ...input, overrideReason: 'Abgemacht', idempotencyKey: `y-${verb}` });
    assert.deepEqual(told(r), ['customer_blocked'], verb);
  }
  assert.equal(w.rows.overrides().length, 5);
});

test('the invoice of an order: a block stops it, a late customer is only told, because the goods are out', () => {
  const w = world();
  w.set('contacts.late_notice', 'reason');
  const contactId = w.customer();
  const so = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' });
  w.late(contactId, 30);
  w.block(contactId, 'orders');
  const r = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i' });
  assert.deepEqual(told(r), ['customer_late']);
  w.must('transition_document', { documentId: r.invoiceId, to: 'cancelled', idempotencyKey: 'x' });
  w.block(contactId, 'invoices');
  refused(w.run('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i2' }), 'customer_blocked');
  w.must('sales_order_invoice', { salesOrderId: so, overrideReason: 'Schon geliefert', idempotencyKey: 'i3' });
});

test('the recurring run: a stop fails the run where people see it, a late customer is billed and noted', () => {
  const w = world();
  w.set('contacts.late_notice', 'reason');
  const schedule = (contactId, key) =>
    w.must('create_recurring_schedule', { contactId, lines: [w.line()], interval: 'monthly', anchorDate: '2026-07-16', autoIssue: true, idempotencyKey: key }).schedule.id;
  const stopped = w.customer('Gasthof Krone Talbach');
  const late = w.customer('Hotel Birkenhof AG');
  const [s1, s2] = [schedule(stopped, 's1'), schedule(late, 's2')];
  w.block(stopped);
  w.late(late, 30);
  w.must('run_due_recurring', {});
  const run = (id) => w.store.db.prepare('SELECT * FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? ORDER BY rowid').all(w.workspaceId, id);
  assert.deepEqual(run(s1).map((r) => [r.outcome, r.error, r.document_id]), [['failed', 'customer_blocked', null]]);
  const [billed] = run(s2);
  assert.equal(billed.outcome, 'issued');
  assert.deepEqual(told(JSON.parse(billed.note)), ['customer_late']);
  const list = w.must('attention_list', {});
  assert.ok(JSON.stringify(list).includes(s1), '«Zu erledigen» names the schedule that stopped');
  // Lifted, the same period is billed by the next run, once.
  w.must('contacts_set_standing', { contactId: stopped, blockScope: null, idempotencyKey: 'open' });
  w.must('run_due_recurring', {});
  w.must('run_due_recurring', {});
  assert.equal(run(s1).filter((r) => r.outcome === 'issued').length, 1);
});

test('no outside caller can call itself unattended', () => {
  const w = world();
  w.set('contacts.late_notice', 'reason');
  const contactId = w.customer();
  w.late(contactId, 30);
  for (const key of ['unattended', 'till.sales.unattended', 'Symbol(till.sales.unattended)', 'tellOnly', 'continuation']) {
    assert.equal(w.run('create_document', { ...w.doc('invoice', contactId), [key]: true }).ok, false, key);
  }
});

test('a migrated document is what happened, not a new sale', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId, 'all');
  assert.match(String(createMigratedDocument), /INSERT INTO document/);
  assert.doesNotMatch(String(createMigratedDocument), /contactDocumentGuard|judgeCustomer/);
});

test('setting the standing: a block needs a reason, a pause both days, null clears, the same again writes nothing', () => {
  const w = world();
  const contactId = w.customer();
  const set = (input) => w.run('contacts_set_standing', { contactId, idempotencyKey: w.key('s'), ...input });
  refused(set({ blockScope: 'all' }), 'block_reason_required');
  refused(set({ blockScope: 'some', blockReason: 'x' }), 'invalid_input');
  refused(set({ blockReason: 'x' }), 'invalid_input');
  assert.equal(refused(set({ pausedFrom: '2026-07-01' }), 'invalid_input').field, 'pausedTo');
  assert.equal(refused(set({ pausedFrom: '2026-07-10', pausedTo: '2026-07-01' }), 'invalid_input').field, 'pausedTo');
  assert.equal(refused(set({ activeUntil: '2026-02-30' }), 'invalid_input').field, 'activeUntil');
  refused(set({ contactId: 'contact_nobody' }), 'not_found');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM contact_standing'), 0);
  const r = w.must('contacts_set_standing', { contactId, blockScope: 'orders', blockReason: 'Zahlt nicht', idempotencyKey: 'b' });
  assert.deepEqual(r.block, { scope: 'orders', reason: 'Zahlt nicht', by: 'user_1', at: '2026-07-16T00:00:00.000Z' });
  const notes = w.rows.notes(contactId).length;
  assert.equal(set({ blockScope: 'orders', blockReason: 'Zahlt nicht' }).changed, false);
  assert.equal(w.rows.notes(contactId).length, notes);
  assert.equal(w.rows.audit('customer_block').length, 1);
  assert.equal(set({ blockScope: null, blockReason: 'Alles bezahlt' }).block, null);
  assert.equal(w.rows.audit('customer_unblock').length, 1);
  assert.ok(w.rows.notes(contactId).some((n) => n.body === 'Sperre aufgehoben. Grund: Alles bezahlt'));
});

test('another company sees and moves nothing', () => {
  const w = world();
  const other = world({ store: w.store, ids: w.ids, name: 'Nachbar Bau GmbH' });
  const contactId = w.customer();
  w.block(contactId, 'all');
  for (const [verb, input] of [['contacts_standing', { contactId }], ['contacts_exposure', { contactId }], ['contacts_set_standing', { contactId, blockScope: null, idempotencyKey: 'x' }], ['contacts_set_credit_limit', { contactId, limitMinor: 1, idempotencyKey: 'y' }]]) {
    refused(other.run(verb, input), 'not_found');
  }
  assert.equal(w.must('contacts_standing', { contactId }).state, 'blocked');
});

test('a merge keeps the stricter word, an erasure keeps no word about the person', () => {
  const w = world();
  const source = w.customer('Hotel Birkenhof');
  const target = w.customer('Hotel Birkenhof AG');
  w.block(source, 'all', 'Betreibung läuft');
  w.block(target, 'orders', 'Zahlt spät');
  w.must('contacts_set_standing', { contactId: source, activeUntil: '2026-12-31', remark: 'Frau Muster geht', idempotencyKey: 'd' });
  const m = w.must('contacts_merge', { sourceId: source, targetId: target, idempotencyKey: 'm' });
  assert.equal(m.merged.standing.block, 'source');
  assert.equal(m.merged.standing.daysNotMoved.activeUntil, '2026-12-31');
  const s = w.must('contacts_standing', { contactId: source });
  assert.deepEqual([s.contactId, s.block.scope, s.block.reason, s.activeUntil], [target, 'all', 'Betreibung läuft', null]);
  refused(w.run('contacts_set_standing', { contactId: source, blockScope: null, idempotencyKey: 'x' }), 'contact_merged');
  w.must('contacts_set_standing', { contactId: target, remark: 'Frau Muster ist krank', idempotencyKey: 'r' });
  w.must('contacts_anonymise', { contactId: target, idempotencyKey: 'e' });
  const rows = JSON.stringify([w.store.db.prepare('SELECT * FROM contact_standing').all(), w.store.db.prepare('SELECT * FROM customer_override').all(), w.rows.notes(target), w.rows.notes(source)]);
  assert.doesNotMatch(rows, /Muster|Betreibung/);
});

// --- how far a reason carries -----------------------------------------------------------------------

const SURE = { overrideCustomer: true, overrideReason: 'Bank bürgt' };
const limitTo = (w, contactId, limitMinor) => w.must('contacts_set_credit_limit', { contactId, limitMinor, idempotencyKey: w.key('limit') });
const issue = (w, invoiceId, extra = {}) => w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('ii'), ...extra });

test('a reason given for one customer says nothing about the next one the draft gets', () => {
  const w = world();
  w.set('contacts.limit_notice', 'reason');
  const [a, b] = [w.customer(), w.customer('Pension Seeblick')];
  limitTo(w, a, 0);
  limitTo(w, b, 150000);
  const d = w.must('create_document', w.doc('invoice', a, { overrideReason: 'Bank bürgt' })).document.id;
  assert.ok(w.run('update_document', { documentId: d, patch: { contactId: b }, idempotencyKey: 'mv' }).ok, 'within the limit of the new one');
  w.invoice(b);
  const no = refused(issue(w, d), 'customer_over_limit');
  assert.equal(no.contactId, b);
  assert.ok(issue(w, d, SURE).ok);

  const o = w.must('sales_order_create', { contactId: w.customer('Kiosk Linde'), lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  const first = w.store.db.prepare('SELECT contact_id AS c FROM sales_order WHERE id = ?').get(o).c;
  w.block(first, 'orders');
  const c = w.customer('Gasthof Sonne');
  w.must('sales_order_update', { salesOrderId: o, contactId: c, idempotencyKey: 'to-c' });
  w.must('sales_order_update', { salesOrderId: o, contactId: first, overrideReason: 'Rest vom Frühling', idempotencyKey: 'back' });
  w.must('sales_order_update', { salesOrderId: o, contactId: c, idempotencyKey: 'to-c-2' });
  w.block(c, 'orders');
  refused(w.run('sales_order_confirm', { salesOrderId: o, idempotencyKey: 'c' }), 'customer_blocked');
});

test('a limit reason holds for the amount over the limit it was given for, and for no more', () => {
  const w = world();
  w.set('contacts.limit_notice', 'reason');
  const contactId = w.customer();
  limitTo(w, contactId, 100000);
  const d = w.must('create_document', w.doc('invoice', contactId, { overrideReason: 'Bank bürgt' })).document.id;
  assert.deepEqual(w.rows.overrides().map((r) => [r.amount_minor, r.over_minor]), [[108100, 8100]]);
  limitTo(w, contactId, 99999);
  assert.equal(refused(issue(w, d), 'customer_over_limit').reasons[0].overMinor, 8101, 'the limit fell by a Rappen');
  limitTo(w, contactId, 100000);
  w.set('contacts.limit_notice', 'warn');
  const other = w.invoice(contactId, 1000);
  w.set('contacts.limit_notice', 'reason');
  assert.equal(refused(issue(w, d), 'customer_over_limit').reasons[0].overMinor, 8100 + 1081, 'other debt grew');
  w.pay(contactId, 1081, [{ documentId: other, amountMinor: 1081 }]);
  const line = w.must('get_document', { documentId: d }).lines[0];
  const price = (unitPriceMinor) => w.must('update_document', { documentId: d, patch: { lines: [{ ...w.line(unitPriceMinor), id: line.id }] }, idempotencyKey: w.key('u') });
  price(100100);
  refused(issue(w, d), 'customer_over_limit');
  price(100000);
  const done = issue(w, d);
  assert.deepEqual([done.ok, told(done)], [true, ['customer_over_limit']], 'what the reason was given for is told, not asked again');
  assert.equal(w.rows.overrides().length, 1);
});

test('a reason on the issue is recorded with how far over it carries, once', () => {
  const w = world();
  w.set('contacts.limit_notice', 'reason');
  const contactId = w.customer();
  const d = w.must('create_document', w.doc('invoice', contactId)).document.id;
  limitTo(w, contactId, 100000);
  refused(issue(w, d), 'customer_over_limit');
  refused(issue(w, d, { overrideReason: 'Bank bürgt' }), 'customer_over_limit');
  assert.ok(issue(w, d, { ...SURE, idempotencyKey: 'once' }).ok);
  assert.ok(issue(w, d, { ...SURE, idempotencyKey: 'once' }).ok);
  assert.deepEqual(w.rows.overrides().map((r) => [r.contact_id, r.over_minor]), [[contactId, 8100]]);
});

test('«never» and «person» also answer for a reason given earlier', () => {
  const w = world();
  const contactId = w.customer();
  w.block(contactId, 'all');
  const mine = w.must('create_document', w.doc('invoice', contactId, { overrideReason: 'Letzte Lieferung' })).document.id;
  const agents = w.as('agent')('create_document', w.doc('invoice', contactId, { overrideReason: 'Letzte Lieferung' })).document.id;
  w.set('contacts.override_standing', 'never');
  assert.equal(refused(issue(w, mine), 'customer_blocked').override, 'never');
  w.set('contacts.override_standing', 'person');
  refused(issue(w, agents), 'customer_blocked');
  for (const who of ['agent', 'token:abc']) assert.equal(refused(w.as(who)('create_document', w.doc('invoice', contactId, { overrideReason: 'r' })), 'customer_blocked').override, 'person_only');
  assert.ok(issue(w, mine).ok, 'a person gave this one');
});

test('a block that comes with a merge is as old as the merge', () => {
  const w = world();
  const [keep, gone] = [w.customer(), w.customer('Hotel Birkenhof (alt)')];
  const on = (day) => w.as('user_1', `2026-07-${day}T08:00:00.000Z`);
  w.block(keep, 'orders', 'klein');
  assert.ok(on(17)('contacts_set_standing', { contactId: gone, blockScope: 'all', blockReason: 'Konkurs', idempotencyKey: 'k' }).ok);
  const o = on(18)('sales_order_create', { contactId: keep, lines: [w.line()], overrideReason: 'Kleine Bestellung', idempotencyKey: 'o' }).salesOrder.id;
  assert.ok(on(19)('contacts_merge', { sourceId: gone, targetId: keep, idempotencyKey: 'm' }).ok);
  const block = w.must('contacts_standing', { contactId: keep }).block;
  assert.deepEqual([block.scope, block.reason, block.at], ['all', 'Konkurs', '2026-07-19T08:00:00.000Z']);
  refused(on(20)('sales_order_confirm', { salesOrderId: o, idempotencyKey: 'c' }), 'customer_blocked');
});

test('refusals leave no gap in any number, and the same key works afterwards', () => {
  const w = world();
  const contactId = w.customer();
  const d = w.must('create_document', w.doc('invoice', contactId)).document.id;
  const o = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o1' }).salesOrder;
  w.block(contactId, 'all');
  for (let i = 0; i < 3; i += 1) {
    refused(w.run('issue_invoice', { invoiceId: d, idempotencyKey: 'issue' }), 'customer_blocked');
    refused(w.run('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: 'confirm' }), 'customer_blocked');
    refused(w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o2' }), 'customer_blocked');
    refused(w.run('create_document', w.doc('invoice', contactId, { idempotencyKey: 'd2' })), 'customer_blocked');
  }
  assert.deepEqual([w.rows.documents(), w.rows.orders(), w.rows.entries(), w.rows.overrides().length], [1, 1, 0, 0]);
  w.must('contacts_set_standing', { contactId, blockScope: null, idempotencyKey: 'lift' });
  assert.equal(w.must('issue_invoice', { invoiceId: d, idempotencyKey: 'issue' }).document.number, 'R-2026-0001');
  assert.ok(w.must('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: 'confirm' }));
  assert.deepEqual([o.number, w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o2' }).salesOrder.number], ['AU-2026-0001', 'AU-2026-0002']);
  assert.ok(w.must('create_document', w.doc('invoice', contactId, { idempotencyKey: 'd2' })));
});

test('a run that a block stops writes no document however often it runs, and bills the period once when it is lifted', () => {
  const w = world();
  const contactId = w.customer();
  w.must('create_recurring_schedule', { contactId, lines: [w.line()], interval: 'monthly', anchorDate: '2026-07-16', autoIssue: true, idempotencyKey: 'k' });
  w.block(contactId);
  for (let i = 0; i < 4; i += 1) w.must('run_due_recurring', {});
  assert.deepEqual([w.rows.documents(), w.rows.entries()], [0, 0]);
  const waiting = w.must('attention_list', {});
  assert.equal(JSON.stringify(waiting).split('recurringRunFailed.title').length - 1, 1, 'one item, not one per run');
  w.must('contacts_set_standing', { contactId, blockScope: null, idempotencyKey: 'lift' });
  for (let i = 0; i < 3; i += 1) w.must('run_due_recurring', {});
  assert.deepEqual([w.rows.documents(), w.rows.entries()], [1, 1]);
});

test('two documents at once: the second is judged with what the first one booked', () => {
  const w = world();
  w.set('contacts.limit_notice', 'reason');
  const contactId = w.customer();
  limitTo(w, contactId, 150000);
  const [one, two] = [1, 2].map(() => w.must('create_document', w.doc('invoice', contactId)).document.id);
  // Another process commits right before this one gets the write lock: after every read outside a transaction.
  const before = (act, run) => {
    const { store } = w;
    const real = store.rememberIdempotent;
    let done = false;
    store.rememberIdempotent = function (...a) {
      if (!done && !store.db.inTransaction) {
        done = true;
        store.rememberIdempotent = real;
        act();
      }
      return real.apply(this, a);
    };
    try {
      return run();
    } finally {
      store.rememberIdempotent = real;
      assert.ok(done, 'the other process did its part');
    }
  };
  const created = before(() => assert.ok(issue(w, one).ok), () => w.run('create_document', w.doc('invoice', contactId, { idempotencyKey: 'late-create' })));
  assert.equal(refused(created, 'customer_over_limit').reasons[0].exposureMinor, 108100);
  refused(issue(w, two), 'customer_over_limit');
  assert.equal(w.rows.documents(), 2);
  assert.ok(w.run('create_document', w.doc('invoice', contactId, { overrideReason: 'Bank bürgt' })).ok);

  const x = w.customer('Pension Seeblick');
  const blocked = before(() => w.block(x, 'all'), () => w.run('create_document', w.doc('quote', x, { idempotencyKey: 'late-quote' })));
  refused(blocked, 'customer_blocked');
});
