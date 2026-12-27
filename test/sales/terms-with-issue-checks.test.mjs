// @ts-nocheck
/**
 * Two rows on one invoice: how a Zahlungsfrist is counted (A00 §12) and what is asked before an invoice goes out (D346).
 *
 *  1. a due date the terms give is never early, under every rule; an own date before the issue is asked about all the same;
 *  2. the preview of the booking names the due date the issue then writes, for terms of the contact, the company and an order;
 *  3. a template for new customers never holds the reference mark, and says so when asked to;
 *  4. an import and a merge carry the terms, their rule and the mark together, or refuse the file whole;
 *  5. an approval of the issue holds the rule AND the cost centre it was drafted with.
 *
 * Synthetic by construction: invented parties, amounts and dates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { dueDateByRule } from '../../dist/core/setup/index.js';
import { book } from './so-w0-support.mjs';

const TODAY = '2026-07-16';
const LINE = { description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81' };
const RULES = { days: '2026-07-26', month_end_days: '2026-08-10', days_month_end: '2026-07-31' };

function world(settings = {}) {
  const w = book();
  for (const [key, value] of Object.entries(settings)) w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const customer = (more = {}) => w.must('create_contact', { partyRole: 'customer', name: `Kunde ${w.key('n')}`, ...more, idempotencyKey: w.key('c') }).contact;
  const draft = (contactId, more = {}) => w.must('create_document', { type: 'invoice', contactId, lines: [LINE], ...more, idempotencyKey: w.key('d') }).document.id;
  const issue = (documentId, more = {}) => w.run('transition_document', { documentId, to: 'issued', ...more, idempotencyKey: w.key('is') });
  const doc = (documentId) => w.must('get_document', { documentId }).document;
  const company = (days, rule) => w.must('update_company_profile', { defaultPaymentTermsDays: days, defaultPaymentTermsRule: rule });
  return { ...w, customer, draft, issue, doc, company };
}
const early = (r) => [...(r.warnings ?? []), ...(r.refusals ?? []), r].filter((x) => x.code === 'due_before_issue' || x.error === 'due_before_issue');

for (const [rule, due] of Object.entries(RULES)) {
  test(`the due date by ${rule}: the preview names it, the issue writes it, and no question calls it early`, () => {
    const w = world({ 'invoices.date_check': 'warn' });
    const own = w.customer({ paymentTermsDays: 10, paymentTermsRule: rule });
    const bare = w.customer();
    w.company(10, rule);
    const order = w.must('sales_order_create', { contactId: bare.id, lines: [LINE], paymentTermsDays: 10, paymentTermsRule: rule, idempotencyKey: 'o' }).salesOrder;
    w.must('sales_order_confirm', { salesOrderId: order.id, idempotencyKey: 'k' });
    const fromOrder = w.must('sales_order_invoice', { salesOrderId: order.id, idempotencyKey: 'i' }).invoiceId;
    const [ofContact, ofCompany] = [w.draft(own.id), w.draft(bare.id)];
    // The order's own terms stand when the company says other days.
    for (const id of [ofContact, ofCompany, fromOrder]) {
      if (id === fromOrder) w.company(90, 'days');
      const seen = w.must('issue_preview', { documentId: id });
      assert.deepEqual([seen.issuable, seen.issueDate, seen.dueDate, early(seen)], [true, TODAY, due, []], JSON.stringify(seen));
      assert.equal(w.doc(id).dueDate ?? null, null, 'the preview wrote no date');
      const done = w.issue(id);
      assert.deepEqual([done.ok, early(done)], [true, []], JSON.stringify(done));
      assert.equal(w.doc(id).dueDate, seen.dueDate);
    }
  });
}

test('days 0 under a rule fall on a day that is never before the issue; an own date before it is named whatever the rule', () => {
  const w = world({ 'invoices.date_check': 'warn' });
  for (const rule of Object.keys(RULES)) {
    const c = w.customer({ paymentTermsDays: 0, paymentTermsRule: rule });
    const id = w.draft(c.id);
    const seen = w.must('issue_preview', { documentId: id });
    assert.deepEqual([seen.issuable, seen.dueDate, early(seen)], [true, dueDateByRule(TODAY, 0, rule), []]);
    assert.ok(seen.dueDate >= TODAY);

    const past = w.draft(c.id, { dueDate: '2026-07-15' });
    const told = w.must('issue_preview', { documentId: past });
    assert.deepEqual([told.dueDate, early(told).length], ['2026-07-15', 1], JSON.stringify(told));
    const done = w.issue(past);
    assert.deepEqual([done.ok, early(done).length, w.doc(past).dueDate], [true, 1, '2026-07-15'], JSON.stringify(done));
  }
});

test('a template never holds the reference mark: refused by name, not copied from a contact, kept when the caller states it', () => {
  const w = world({ 'invoices.reference_required': 'warn' });
  const marked = w.customer({ paymentTermsDays: 30, paymentTermsRule: 'month_end_days', requiresReference: true });
  const refused = w.run('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 30, requiresReference: true }, idempotencyKey: 't0' });
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'values.requiresReference', 'not_a_template_field'], JSON.stringify(refused));
  const made = w.must('contact_template_save', { name: 'Grosskunde', fromContactId: marked.id, idempotencyKey: 't1' }).template;
  assert.equal('requiresReference' in made.values, false);
  assert.deepEqual([made.values.paymentTermsDays, made.values.paymentTermsRule], [30, 'month_end_days']);

  const plain = w.customer({ templateId: made.id });
  assert.deepEqual([plain.paymentTermsRule, 'requiresReference' in plain], ['month_end_days', false]);
  for (const requiresReference of [true, false]) {
    const c = w.customer({ templateId: made.id, requiresReference });
    assert.deepEqual([c.paymentTermsDays, c.paymentTermsRule, c.requiresReference], [30, 'month_end_days', requiresReference]);
  }
});

test('an import carries days, rule and mark together, or writes nothing of the file', () => {
  const w = world({ 'invoices.reference_required': 'warn' });
  const count = () => w.store.db.prepare('SELECT COUNT(*) FROM contact WHERE workspace_id = ?').pluck().get(w.workspaceId);
  const good = { name: 'Import Eins AG', paymentTermsDays: 10, paymentTermsRule: 'days_month_end', requiresReference: true };
  const file = w.must('contacts_import', { rows: [good], idempotencyKey: 'im1' });
  const { contact } = w.must('get_contact', { contactId: file.createdIds[0] });
  assert.deepEqual([contact.paymentTermsDays, contact.paymentTermsRule, contact.requiresReference], [10, 'days_month_end', true]);
  assert.equal(w.must('issue_preview', { documentId: w.draft(contact.id) }).dueDate, RULES.days_month_end);

  const before = count();
  const other = { ...good, name: 'Import Zwei AG' };
  for (const bad of [{ paymentTermsRule: 'erfunden' }, { paymentTermsDays: undefined }, { requiresReference: 'ja' }]) {
    const r = w.run('contacts_import', { rows: [other, { ...good, name: 'Import Drei AG', ...bad }], idempotencyKey: w.key('im') });
    assert.equal(r.ok, false, JSON.stringify([bad, r]));
    assert.equal(count(), before, JSON.stringify(bad));
  }
  // A mark TILL does not read yet refuses the file too, with its rule beside it.
  w.must('settings_set', { key: 'invoices.reference_required', value: 'off', idempotencyKey: 'off' });
  assert.equal(w.run('contacts_import', { rows: [other], idempotencyKey: 'im-off' }).ok, false);
  assert.equal(count(), before);
});

test('a merge leaves the survivor its own terms and rule, and gives it the mark it does not have', () => {
  const w = world({ 'invoices.reference_required': 'warn' });
  const source = w.customer({ paymentTermsDays: 60, paymentTermsRule: 'month_end_days', requiresReference: true });
  const target = w.customer({ paymentTermsDays: 10, paymentTermsRule: 'days_month_end' });
  const draft = w.draft(source.id);
  assert.equal(w.must('issue_preview', { documentId: draft }).dueDate, '2026-09-29');
  const kept = w.must('contacts_merge', { sourceId: source.id, targetId: target.id, idempotencyKey: 'm' }).contact;
  assert.deepEqual([kept.paymentTermsDays, kept.paymentTermsRule, kept.requiresReference], [10, 'days_month_end', true]);
  const seen = w.must('issue_preview', { documentId: draft });
  assert.deepEqual([seen.dueDate, seen.warnings.some((x) => x.code === 'reference_missing')], [RULES.days_month_end, true], JSON.stringify(seen.warnings));
});

test('an approval of the issue holds the rule and the cost centre it was drafted with', () => {
  const act = {
    'the rule changed': (w, c) => w.must('update_contact', { contactId: c.id, patch: { paymentTermsRule: 'days_month_end' }, idempotencyKey: 'x' }),
    'the cost centre changed': (w, _c, id, other) => w.must('document_edit', { documentId: id, ops: [{ op: 'set', fields: { costCenterId: other } }], idempotencyKey: 'x' }),
    'nothing changed': () => undefined,
  };
  for (const [what, change] of Object.entries(act)) {
    const w = world();
    const [one, other] = ['NORD', 'SUED'].map((code) => w.must('create_cost_center', { code, name: `Filiale ${code}` }).costCenterId);
    const c = w.customer({ paymentTermsDays: 10, paymentTermsRule: 'month_end_days' });
    const id = w.draft(c.id, { costCenterId: one });
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids };
    const asked = JSON.parse(callTool({ ...deps, actor: 'agent' }, 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: id, idempotencyKey: 'a' }).content[0].text);
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    change(w, c, id, other);
    const r = getAction('approve_drafted_action').run({ ...deps, actor: 'studio', embedder: true }, { workspaceId: w.workspaceId, actionId: asked.actionId });
    if (what === 'nothing changed') {
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(w.doc(id).dueDate, RULES.month_end_days);
    } else {
      assert.equal(r.error, 'vorschlag_stale', `${what}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.equal(w.doc(id).status, 'draft');
    }
  }
});
