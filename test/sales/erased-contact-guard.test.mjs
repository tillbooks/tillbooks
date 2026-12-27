// @ts-nocheck
// C00 US-C00.6, after the erasure: nothing new hangs on an erased contact, and what the law makes a company keep, pay
// and correct still works. Invented names and amounts only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { ERASED_CONTACT_MAY, NAMED_ALREADY, erasedContactInInput } from '../../dist/core/sales/erasedContacts.js';
import { refused, world } from './customer-standing-support.mjs';

const erase = (w, contactId) => w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('erase') });
/** Everything a book holds, so a refusal can be shown to have written nothing. */
const fingerprint = (w) =>
  JSON.stringify(
    w.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'agent_call%'")
      .all()
      .map(({ name }) => [name, w.store.db.prepare(`SELECT * FROM "${name}"`).all()]),
  );

const CONTACT_FIELD = /(contact|customer|vendor|supplier|counterparty|payee|creditor|debtor|signer|entity|person)(Person)?Ids?$/i;
/** The smallest input of a verb with `id` in every field that takes a contact, and whether there was one. */
function naming(schema, id, name = '') {
  if (schema.properties !== undefined) {
    const out = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      if (k === 'expected') continue;
      if (CONTACT_FIELD.test(k)) out[k] = v.type === 'array' ? [id] : id;
      else if (v.properties !== undefined || v.items?.properties !== undefined || (schema.required ?? []).includes(k)) out[k] = naming(v, id, k);
    }
    if ('entityId' in out) out.entityKind = 'contact';
    return out;
  }
  if (schema.type === 'array') return schema.items === undefined ? [] : [naming(schema.items, id, name)];
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.type === 'integer' || schema.type === 'number') return 1;
  return schema.type === 'boolean' ? true : 'x';
}

test('every write that names an erased contact is refused with contact_erased and writes nothing, except the register', () => {
  const w = world();
  const id = w.customer('Muster Erasa');
  erase(w, id);
  const before = fingerprint(w);
  const held = [];
  for (const action of ACTIONS) {
    // A group verb names a group and no company here; ic-outbox.test.mjs has its refusal.
    if (action.kind !== 'write' || ERASED_CONTACT_MAY[action.name] !== undefined || action.name === 'ic_partner_set') continue;
    const input = { ...naming(action.inputSchema, id), workspaceId: w.workspaceId, idempotencyKey: w.key('sweep') };
    if (!JSON.stringify(input).includes(`"${id}"`)) continue;
    const r = action.run({ ...w.ctx, origin: undefined }, input);
    assert.equal(r.error, 'contact_erased', `${action.name}: ${JSON.stringify(r)}`);
    assert.equal(r.contactId, id);
    held.push(action.name);
  }
  assert.equal(fingerprint(w), before);
  for (const verb of ['update_contact', 'tasks_create', 'quotes_create', 'project_create', 'po_upsert', 'contacts_tag', 'contacts_import']) assert.ok(held.includes(verb), verb);
  for (const verb of Object.keys(ERASED_CONTACT_MAY)) assert.equal(getAction(verb)?.kind, 'write', `${verb} is a write verb`);
});

test('a contact merged into an erased one is erased too, another contact and another book are not touched', () => {
  const w = world();
  const [twin, main, other] = ['Muster Zwilling', 'Muster Haupt', 'Hotel Birkenhof AG'].map((n) => w.customer(n));
  w.must('contacts_merge', { sourceId: twin, targetId: main, idempotencyKey: 'm' });
  erase(w, main);
  for (const id of [twin, main]) refused(w.run('create_document', w.doc('invoice', id)), 'contact_erased');
  assert.ok(w.must('create_document', w.doc('invoice', other)));
  assert.ok(w.must('update_contact', { contactId: other, patch: { name: 'Hotel Birkenhof' }, idempotencyKey: 'u' }));
  // The question is asked inside one book: the other book answers as if the contact did not exist.
  const next = world({ name: 'Malerei Seeblick GmbH', store: w.store, ids: w.ids });
  assert.equal(erasedContactInInput(next.ctx, 'create_document', { type: 'invoice', contactId: main }), null);
  assert.notEqual(next.run('create_document', next.doc('invoice', main)).error, 'contact_erased');
});

test('no reason opens it, for an invoice, a quote and an order', () => {
  const w = world();
  const id = w.customer();
  erase(w, id);
  const more = { overrideReason: 'Der Kunde ist doch noch da', overrideCustomer: true };
  refused(w.run('create_document', w.doc('invoice', id, more)), 'contact_erased');
  refused(w.run('create_document', w.doc('quote', id, more)), 'contact_erased');
  refused(w.run('sales_order_create', { contactId: id, lines: [w.line()], idempotencyKey: 'o', ...more }), 'contact_erased');
});

test('a copy, a project and a deal take the contact from a record, and are held as well', () => {
  const w = world();
  const id = w.customer();
  const other = w.customer('Hotel Birkenhof AG');
  const invoice = w.invoice(id);
  w.pay(id, w.store.db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(invoice).n, [{ documentId: invoice, amountMinor: w.store.db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(invoice).n }]);
  const project = w.must('project_create', { contactId: id, name: 'Umbau', idempotencyKey: 'p' });
  const projectId = project.project?.id ?? project.projectId;
  const deal = w.must('deals_create', { contactId: id, title: 'Empfang', valueMinor: 100000, idempotencyKey: 'd' });
  const dealId = deal.deal?.id ?? deal.dealId;
  // A draft that named the contact and was handed to another one before: the erasure took that way back with it.
  const draft = w.must('create_document', w.doc('invoice', id)).document.id;
  w.must('update_document', { documentId: draft, patch: { contactId: other }, idempotencyKey: 'move' });
  const revisionId = w.must('document_history', { documentId: draft }).undoable;
  erase(w, id);
  const documents = w.rows.documents();
  refused(w.run('duplicate_document', { documentId: invoice, idempotencyKey: 'c1' }), 'contact_erased');
  refused(w.run('project_duplicate', { projectId, idempotencyKey: 'c2' }), 'contact_erased');
  refused(w.run('deals_duplicate', { dealId, idempotencyKey: 'c3' }), 'contact_erased');
  refused(w.run('document_undo', { documentId: draft, revisionId, idempotencyKey: 'back' }), 'revision_not_found');
  assert.equal(w.rows.documents(), documents);
  // The records themselves are not worked on any more, but they can be ended.
  refused(w.run('project_update', { projectId, patch: { contactId: id, name: 'Umbau (alt)' }, idempotencyKey: 'p2' }), 'contact_erased');
  w.must('project_delete', { projectId, idempotencyKey: 'p2b' });
  w.must('deals_mark', { dealId, status: 'lost', lostReason: 'other', idempotencyKey: 'd2' });
  refused(w.run('project_update', { projectId: w.must('project_create', { contactId: other, name: 'Neubau', idempotencyKey: 'p3' }).project?.id ?? 'x', patch: { contactId: id }, idempotencyKey: 'p4' }), 'contact_erased');
});

test('existing papers stay readable, a credit note, its issue and a payment out still work', () => {
  const w = world();
  const id = w.customer();
  const invoice = w.invoice(id, 100000);
  const total = w.store.db.prepare('SELECT total_minor AS n FROM document WHERE id = ?').get(invoice).n;
  w.pay(id, total, [{ documentId: invoice, amountMinor: total }]);
  erase(w, id);
  const entries = w.rows.entries();
  assert.ok(w.must('get_document', { documentId: invoice }));
  const credit = w.must('create_credit_note', { fromInvoiceId: invoice, idempotencyKey: 'cn' });
  const creditId = credit.document?.id ?? credit.creditNoteId;
  w.must('issue_credit_note', { creditNoteId: creditId, idempotencyKey: 'cni' });
  assert.equal(w.rows.entries(), entries + 1);
  w.pay(id, total, [], { onAccountMinor: total });
  assert.equal(w.rows.entries(), entries + 2);
});

test('the recurring run: the erased contact has no invoice and stands in Pendenzen, the other series are invoiced', () => {
  const w = world();
  const [gone, stays] = ['Muster Erasa', 'Hotel Birkenhof AG'].map((n) => w.customer(n));
  const series = (contactId, key) => w.must('create_recurring_schedule', { contactId, lines: [w.line()], interval: 'monthly', anchorDate: '2026-07-16', autoIssue: true, name: `Wartung ${key}`, idempotencyKey: key });
  const one = series(gone, 'eins');
  series(stays, 'zwei');
  erase(w, gone);
  for (let i = 0; i < 3; i += 1) w.must('run_due_recurring', {});
  assert.deepEqual(w.store.db.prepare("SELECT contact_id, status FROM document WHERE workspace_id = ? AND type = 'invoice'").all(w.workspaceId).map((d) => ({ ...d })), [{ contact_id: stays, status: 'issued' }]);
  assert.equal(w.rows.entries(), 1);
  const items = JSON.stringify(w.must('attention_list', {}));
  assert.equal(items.split('recurringRunErased.title').length - 1, 1, 'one line, not one per run');
  assert.ok(items.includes('contact_erased'));
  const scheduleId = one.schedule?.id ?? one.scheduleId;
  w.must('end_recurring_schedule', { scheduleId, idempotencyKey: 'end' });
  assert.ok(!JSON.stringify(w.must('attention_list', {})).includes('recurringRunErased'));
});

test('a recurring task about an erased contact can be closed, writes nothing into the history and does not come back', () => {
  const w = world();
  const id = w.customer();
  const t = w.must('tasks_create', { title: 'Nachfragen', assigneeUserId: 'user_1', dueAt: '2026-07-20', recurrenceRule: 'FREQ=WEEKLY', entityKind: 'contact', entityId: id, idempotencyKey: 't' });
  erase(w, id);
  const notes = w.rows.notes(id).length;
  const done = w.must('tasks_complete', { taskId: t.taskId ?? t.task.id, logActivity: true, idempotencyKey: 'done' });
  assert.deepEqual([done.spawnedTaskId, done.seriesEnded, done.activityId], [null, true, null]);
  assert.equal(w.rows.notes(id).length, notes);
});

test('what an agent asks for is refused before it waits for a person, and what waited already is refused at the approval', () => {
  const w = world();
  const id = w.customer();
  w.must('set_agent_dial', { capability: 'pay', level: 'ask', idempotencyKey: 'dial' });
  const agent = (verb, input) => JSON.parse(callTool({ ...w.ctx, actor: 'agent', origin: undefined }, verb, { workspaceId: w.workspaceId, ...input }).content[0].text);
  const actions = () => w.store.db.prepare('SELECT id FROM agent_action WHERE workspace_id = ?').all(w.workspaceId);
  const ask = (key) => agent('set_creditor_bank_profile', { vendorId: id, iban: 'CH9300762011623852957', idempotencyKey: key });
  const first = ask('a1');
  assert.equal(first.drafted, true, JSON.stringify(first));
  erase(w, id);
  refused(w.run('approve_drafted_action', { actionId: first.actionId }), 'contact_erased');
  refused(ask('a2'), 'contact_erased');
  assert.equal(actions().length, 1, 'nothing new waits for a person');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM creditor_bank_profile WHERE workspace_id = ?', w.workspaceId), 0);
});

// --- critic round 1 ------------------------------------------------------------------------------------------

test('every record the register reads exists: no query names a table or a column the book does not have', () => {
  const w = world();
  for (const [verb, { sql }] of Object.entries(NAMED_ALREADY)) assert.doesNotThrow(() => w.store.db.prepare(sql).all(w.workspaceId, 'x'), verb);
});

test('a living person whose employer was erased can still be saved, by the form that sends the employer along', () => {
  const w = world();
  const firm = w.customer('Muster Erasa GmbH');
  const person = w.must('create_contact', { partyRole: 'customer', kind: 'person', name: 'Erika Beispiel', companyContactId: firm, idempotencyKey: 'p' }).contact.id;
  const employee = w.must('hr_employee_upsert', { employee: { firstName: 'Erika', lastName: 'Beispiel', contactId: firm, employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: 'e' });
  const employeeId = employee.employee?.id ?? employee.employeeId;
  erase(w, firm);
  w.must('update_contact', { contactId: person, patch: { name: 'Erika Beispiel-Muster', companyContactId: firm }, idempotencyKey: 'u' });
  refused(w.run('update_contact', { contactId: firm, patch: { name: 'Muster Erasa GmbH' }, idempotencyKey: 'u2' }), 'contact_erased');
  w.must('hr_employee_upsert', { employee: { id: employeeId, contactId: firm, firstName: 'Erika', lastName: 'Muster', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: 'e2' });
});

test('a note on a deal and a new text on a task do not write about the person again', () => {
  const w = world();
  const id = w.customer();
  const deal = w.must('deals_create', { contactId: id, title: 'Empfang', valueMinor: 100000, idempotencyKey: 'd' });
  const task = w.must('tasks_create', { title: 'Nachfragen', assigneeUserId: 'user_1', entityKind: 'contact', entityId: id, idempotencyKey: 't' });
  const taskId = task.taskId ?? task.task.id;
  erase(w, id);
  refused(w.run('deals_log_activity', { dealId: deal.deal?.id ?? deal.dealId, kind: 'call', body: 'Erfunden Muster, 079 000 00 00', idempotencyKey: 'n' }), 'contact_erased');
  refused(w.run('tasks_update', { taskId, patch: { notes: 'Erfunden Muster' }, idempotencyKey: 'n2' }), 'contact_erased');
  refused(w.run('tasks_update', { taskId, patch: { title: 'Erfunden Muster anrufen' }, idempotencyKey: 'n3' }), 'contact_erased');
  assert.equal(fingerprint(w).includes('Erfunden Muster'), false);
  w.must('tasks_update', { taskId, patch: { dueAt: '2026-08-01' }, idempotencyKey: 'n4' });
});

/** Erased behind the erasure's own refusals (an open order, a draft), as a book from before them can hold it. */
function erasedAnyway(w, id) {
  const spare = w.customer('Muster Platzhalter');
  const at = { document: 'contact_id', purchase_order: 'supplier_contact_id', bill_series: 'contact_id' };
  const held = Object.entries(at).map(([t, c]) => [t, c, w.store.db.prepare(`SELECT id FROM ${t} WHERE workspace_id = ? AND ${c} = ?`).all(w.workspaceId, id).map((r) => r.id)]);
  for (const [t, c, ids] of held) for (const r of ids) w.store.db.prepare(`UPDATE ${t} SET ${c} = ? WHERE id = ?`).run(spare, r);
  erase(w, id);
  for (const [t, c, ids] of held) for (const r of ids) w.store.db.prepare(`UPDATE ${t} SET ${c} = ? WHERE id = ?`).run(id, r);
}
const supplier = (w, name = 'Holz Muster AG') => w.must('create_contact', { partyRole: 'vendor', name, idempotencyKey: w.key('v') }).contact.id;

test('a draft that names nobody any more is not issued, and an order to nobody is neither copied nor sent', () => {
  const w = world();
  const id = w.customer();
  const vendor = supplier(w);
  const draft = w.must('create_document', w.doc('invoice', id)).document.id;
  const item = w.must('create_item', { name: 'Leim', defaultUnitPriceMinor: 1000, idempotencyKey: 'i' }).item.id;
  const { poId } = w.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, qty: 1, unitPriceRappen: 900, taxCode: 'none' }], idempotencyKey: 'po' });
  erasedAnyway(w, id);
  erasedAnyway(w, vendor);
  refused(w.run('issue_invoice', { invoiceId: draft, overrideCustomer: true, overrideReason: 'Trotzdem', idempotencyKey: 'is' }), 'contact_erased');
  refused(w.run('po_send', { poId, idempotencyKey: 'ps' }), 'contact_erased');
  refused(w.run('po_duplicate', { poId, idempotencyKey: 'pd' }), 'contact_erased');
  assert.equal(w.rows.entries(), 0);
  w.must('po_cancel', { poId, reason: 'Kein Bedarf', idempotencyKey: 'pc' });
});

test('an order does not stop the erasure, and afterwards it can be cancelled but not confirmed or invoiced', () => {
  const w = world();
  const id = w.customer();
  const o = w.must('sales_order_create', { contactId: id, lines: [w.line()], idempotencyKey: 'o' }).salesOrder.id;
  erase(w, id);
  refused(w.run('sales_order_confirm', { salesOrderId: o, idempotencyKey: 'co' }), 'contact_erased');
  w.must('sales_order_cancel', { salesOrderId: o, idempotencyKey: 'c' });
});

test('a follow-up of an erased contact: the day moves, the note goes, no new note comes', () => {
  const w = world();
  const id = w.customer();
  const call = (more) => w.run('open_items_followup', { customerId: id, idempotencyKey: w.key('f'), ...more });
  assert.equal(call({ note: 'Ruft am Freitag an', followUpOn: '2026-08-01' }).ok, true);
  erase(w, id);
  refused(call({ note: 'Hans anrufen' }), 'contact_erased');
  assert.equal(call({ followUpOn: '2026-08-10' }).followUp.followUpOn, '2026-08-10');
  const gone = call({ note: null });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.equal(call({ note: null, followUpOn: null }).followUp, null);
});

test('a draft signature request to an erased person is not sent and does not say who it was', () => {
  const w = world();
  const id = w.must('create_contact', { partyRole: 'customer', name: 'Muster Erasa', email: 'erasa@muster.example', idempotencyKey: 'sc' }).contact.id;
  const fileId = w.must('files_upload', { filename: 'vertrag.pdf', mime: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 Muster').toString('base64'), idempotencyKey: 'fu' }).file.id;
  const made = w.must('sign_requests_create', { fileId, signerContactId: id, signatureLevel: 'ses', idempotencyKey: 'sr' });
  erase(w, id);
  const r = refused(w.run('sign_requests_send', { signRequestId: made.signRequestId, confirmed: true, idempotencyKey: 'ss' }), 'contact_erased');
  assert.ok(!JSON.stringify(r).includes('erasa@muster.example'));
});

test('a bill series of an erased supplier writes no bill, the other series do', () => {
  const w = world();
  const [gone, stays] = [supplier(w), supplier(w, 'Leim Beispiel AG')];
  const expenseAccountId = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6000'").get(w.workspaceId).id;
  const series = (vendorId) => w.must('create_bill_series', { vendorId, title: 'Miete', amountMinor: 5000, taxCode: 'none', expenseAccountId, cadence: 'monthly', startDate: '2026-07-16', idempotencyKey: w.key('bs') });
  const one = series(gone);
  series(stays);
  erasedAnyway(w, gone);
  const run = w.must('run_due_bill_series', { idempotencyKey: 'run' });
  assert.deepEqual(run.refused.map((x) => [x.billSeriesId, x.error]), [[one.billSeriesId ?? one.billSeries.id, 'contact_erased']]);
  assert.deepEqual(w.store.db.prepare('SELECT contact_id FROM vendor_bill WHERE workspace_id = ?').all(w.workspaceId).map((b) => b.contact_id), [stays]);
});

test('reordering: the item of an erased supplier stands without one, the other suppliers get their orders', () => {
  const w = world({ registered: false });
  const [gone, stays] = [supplier(w), supplier(w, 'Leim Beispiel AG')];
  const low = (name, supplierContactId) => {
    const id = w.must('create_item', { name, defaultUnitPriceMinor: 1000, idempotencyKey: w.key('i') }).item.id;
    w.store.db.prepare('UPDATE item SET track_stock = 1, reorder_point_qty = 5 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, id);
    w.must('supplier_price_upsert', { supplierContactId, itemId: id, priceRappen: 700, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: w.key('sp') });
    return id;
  };
  low('Dübel', gone);
  low('Leim', stays);
  erase(w, gone);
  const made = w.must('po_draft_from_candidates', { idempotencyKey: 'all' }).purchaseOrders;
  assert.deepEqual(made.map((p) => p.supplierContactId), [stays]);
  assert.equal(JSON.stringify(w.must('reorder_list', {})).includes(gone), false);
});

test('views, reports and page settings may look at the papers of an erased contact', () => {
  const w = world();
  const id = w.customer();
  erase(w, id);
  const r = w.run('create_saved_view', { entityKind: 'document', name: 'Alte Belege', filters: { contactId: id }, idempotencyKey: 'v' });
  assert.notEqual(r.error, 'contact_erased', JSON.stringify(r));
});

test('a living contact called «Anonymisiert», and one a person had filled in again, are customers like any other', () => {
  const w = world();
  const alive = w.customer('Anonymisiert');
  w.must('update_contact', { contactId: alive, patch: { name: 'Hotel Birkenhof AG' }, idempotencyKey: 'a' });
  const again = w.customer('Muster Wieder');
  erase(w, again);
  w.store.db.prepare("UPDATE contact SET name = 'Muster Wieder' WHERE id = ?").run(again); // what a book from before could hold
  w.must('create_document', w.doc('invoice', again));
});

test('the same call again, made before the erasure, answers what it answered; a change of the contact does not run twice', () => {
  const w = world();
  const id = w.customer();
  const quote = w.doc('quote', id, { idempotencyKey: 'same' });
  const first = w.must('create_document', quote).document.id;
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE id = ?").run(first);
  const change = { contactId: id, patch: { notes: 'Erfunden Muster' }, idempotencyKey: 'chg' };
  w.must('update_contact', change);
  erase(w, id);
  assert.equal(w.must('create_document', quote).document.id, first);
  refused(w.run('update_contact', change), 'contact_erased');
  assert.equal(w.rows.documents(), 1);
});
