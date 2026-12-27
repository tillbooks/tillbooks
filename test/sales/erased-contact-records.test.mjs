// @ts-nocheck
// C00 US-C00.6, the second question of the door: a call that names a RECORD of an erased contact and not the contact.
// Closed by default, so these tests read the tables and the verbs of the program: a new one turns them red until
// somebody has judged it in `src/core/sales/erasedRecords.ts`. Invented names and amounts only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { erasedContactInInput } from '../../dist/core/sales/erasedContacts.js';
import { ERASED_RECORD_MAY, RECORDS_OF_A_CONTACT, recordsOfErased } from '../../dist/core/sales/erasedRecords.js';
import { refused, world } from './customer-standing-support.mjs';

const WRITES = ACTIONS.filter((a) => a.kind === 'write');
const EVERY_KIND = ['files_link', 'notifications_deliver'];
const CLOSED = Object.entries(RECORDS_OF_A_CONTACT).filter(([, t]) => 'closed' in t);
/** Opening one of these is a decision about erased people, so it is written here a second time. */
const CLOSED_TABLES =
  'document document_line ebill_deliveries invoice_held_back sales_agreement sales_agreement_line sales_order so_line delivery_note dn_line purchase_order po_line po_amendment po_version po_revision po_amendment_line deal retainer recurring_schedule bill_series sign_request price_list portal_grant project project_phase project_addition project_estimate contact_limit_change pos_sale';
/** Closed tables the book below has no row in: eBill and old order revisions; the counter sale has a test of its own. */
const EMPTY_HERE = ['ebill_deliveries', 'po_revision', 'pos_sale'];
const supplier = (w, name = 'Holz Muster AG') => w.must('create_contact', { partyRole: 'vendor', name, idempotencyKey: w.key('v') }).contact.id;
const erase = (w, contactId) => w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('erase') });
const row = (w, table, id) => w.store.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id);
const accountId = (w, number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
const fingerprint = (w) =>
  JSON.stringify(
    w.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'agent_call%'")
      .all()
      .map(({ name }) => [name, w.store.db.prepare(`SELECT * FROM "${name}"`).all()]),
  );

/** One record of each closed kind of one customer and one supplier, both erased; and one contact of each sort who lives. */
function bookOfErased() {
  const w = world();
  w.set('contacts.limit_approval', 'by_other');
  const [gone, lives] = ['Muster Erasa', 'Hotel Birkenhof AG'].map((n, i) => w.customer(n, { email: `kontakt${i}@muster.example` }));
  const [vendor, seller] = [supplier(w), supplier(w, 'Leim Beispiel AG')];
  const item = w.must('create_item', { name: 'Leim', defaultUnitPriceMinor: 1000, purchaseTaxCode: 'VST-M', idempotencyKey: 'i' }).item.id;
  const order = (contactId) => w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: w.key('so') }).salesOrder.id;
  const po = (key) => w.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, qty: 4, unitPriceRappen: 900, taxCode: 'VST-M' }], idempotencyKey: key }).poId;
  const r = { invoice: w.invoice(gone), draft: w.must('create_document', w.doc('invoice', gone)).document.id, quote: w.must('create_document', w.doc('quote', gone)).document.id };
  r.order = order(gone);
  r.confirmed = order(gone);
  w.set('sales_orders.call_off', 'on');
  const agreed = w.must('sales_agreement_save', { contactId: gone, lines: [w.line(1000, { itemId: item, quantityMilli: 10000 })], idempotencyKey: 'sa' });
  r.agreement = agreed.agreement?.id ?? agreed.agreementId;
  w.must('record_held_back', { documentId: r.invoice, amountMinor: 100, reasonCode: 'quality', idempotencyKey: 'hb' });
  r.heldBack = w.store.db.prepare('SELECT held_back_id AS id FROM invoice_held_back WHERE document_id = ?').get(r.invoice).id;
  w.must('sales_order_confirm', { salesOrderId: r.confirmed, idempotencyKey: 'so-c' });
  r.po = po('po1');
  r.sentPo = po('po2');
  w.must('po_send', { poId: r.sentPo, idempotencyKey: 'po-s' });
  // A direct delivery: the supplier lives, the goods go to the customer.
  w.set('purchasing.dropship', true);
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(item);
  w.must('supplier_price_upsert', { supplierContactId: seller, itemId: item, priceRappen: 900, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: 'sp' });
  const delivered = w.must('sales_order_create', { contactId: gone, lines: [w.line(1000, { itemId: item, taxCode: 'none' })], idempotencyKey: 'so-n' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: delivered, idempotencyKey: 'so-nc' });
  const store = w.must('warehouse_create', { code: 'ZH', name: 'Lager Zürich', idempotencyKey: 'whz' }).warehouse.id;
  const shelf = w.must('location_create', { warehouseId: store, code: 'Z1', name: 'Regal', idempotencyKey: 'loz' });
  const locationId = shelf.location?.id ?? shelf.locationId;
  w.must('inventory_move', { itemId: item, locationId, movementType: 'receipt', qty: 5, unitCostMinor: 900, effectiveDate: '2026-07-16', idempotencyKey: 'mv' });
  w.must('delivery_note_create', { salesOrderId: delivered, locationId, idempotencyKey: 'dn' });
  const direct = () => {
    const salesOrderId = w.must('sales_order_create', { contactId: gone, lines: [w.line(1000, { itemId: item, taxCode: 'none' })], idempotencyKey: w.key('so') }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId, idempotencyKey: w.key('soc') });
    return w.must('po_draft_from_sales_order', { salesOrderId, supplierContactId: seller, dropship: true, idempotencyKey: w.key('dd') }).poId;
  };
  r.direct = direct();
  r.sentDirect = direct();
  w.must('po_send', { poId: r.sentDirect, idempotencyKey: 'po-d' });
  for (const poId of [r.sentPo, r.sentDirect]) {
    const started = w.must('po_amendment_start', { poId, reason: 'Muster', idempotencyKey: w.key('am') });
    const poLineId = w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').get(poId).id;
    w.must('po_amendment_update_lines', { amendmentId: started.amendmentId ?? started.amendment.id, changes: [{ op: 'change', poLineId, qty: 5 }], idempotencyKey: w.key('al') });
  }
  const deal = w.must('deals_create', { contactId: gone, title: 'Empfang', valueMinor: 100000, idempotencyKey: 'd' });
  r.deal = deal.deal?.id ?? deal.dealId;
  const project = w.must('project_create', { contactId: gone, name: 'Umbau', idempotencyKey: 'p' });
  r.project = project.project?.id ?? project.projectId;
  w.must('project_set_status', { projectId: r.project, status: 'active', idempotencyKey: 'pa' });
  const phase = w.must('project_phase_add', { projectId: r.project, name: 'Montage', idempotencyKey: 'ph' });
  w.must('project_addition_add', { projectId: r.project, title: 'Zweite Wand', amountMinor: 50000, idempotencyKey: 'pad' });
  w.must('project_estimate_set', { projectId: r.project, hours: 10, costMinor: 90000, idempotencyKey: 'pes' });
  r.phase = phase.phase?.id ?? phase.phaseId;
  const retainer = w.must('retainer_create', { contactId: gone, period: 'monthly', feeRappen: 50000, startsOn: '2026-07-01', taxCode: 'UST81', idempotencyKey: 'rt' });
  r.retainer = retainer.retainer?.id ?? retainer.retainerId;
  const series = w.must('create_recurring_schedule', { contactId: gone, lines: [w.line()], interval: 'monthly', anchorDate: '2026-07-16', name: 'Wartung', idempotencyKey: 'rs' });
  r.schedule = series.schedule?.id ?? series.scheduleId;
  const bills = w.must('create_bill_series', { vendorId: vendor, title: 'Miete', amountMinor: 5000, taxCode: 'none', expenseAccountId: accountId(w, '6000'), cadence: 'monthly', startDate: '2026-07-16', idempotencyKey: 'bs' });
  r.billSeries = bills.billSeriesId ?? bills.billSeries.id;
  const fileId = w.must('files_upload', { filename: 'vertrag.pdf', mime: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4 Muster').toString('base64'), idempotencyKey: 'fu' }).file.id;
  r.sign = w.must('sign_requests_create', { fileId, signerContactId: gone, signatureLevel: 'ses', idempotencyKey: 'sr' }).signRequestId;
  const prices = w.must('price_lists_upsert', { name: 'Preise Muster', contactId: gone, idempotencyKey: 'pl' });
  r.priceList = prices.priceList?.id ?? prices.priceListId;
  const grant = w.must('portal_grant_create', { contactId: gone, scopes: [{ kind: 'all_invoices' }], expiresAt: '2026-12-31', idempotencyKey: 'pg' });
  r.grant = grant.grant?.id ?? grant.grantId ?? grant.portalGrant?.id;
  w.must('contacts_set_credit_limit', { contactId: gone, limitMinor: 100000, idempotencyKey: 'l0' });
  r.limit = w.must('contacts_set_credit_limit', { contactId: gone, limitMinor: 500000, idempotencyKey: 'l1' }).requestId;
  const task = (entityKind, entityId) => {
    const t = w.must('tasks_create', { title: 'Nachfragen', assigneeUserId: 'user_1', dueAt: '2026-07-20', recurrenceRule: 'FREQ=WEEKLY', entityKind, entityId, idempotencyKey: w.key('t') });
    return t.taskId ?? t.task.id;
  };
  r.task = task('contact', gone);
  r.dealTask = task('deal', r.deal);
  r.doneTask = task('contact', gone);
  w.must('tasks_complete', { taskId: r.doneTask, idempotencyKey: 'dt' });
  // Behind the erasure's own refusals (a draft, an open order), as a book from before them can hold it.
  const spare = w.customer('Muster Platzhalter');
  const owners = CLOSED.filter(([, t]) => t.from === undefined).map(([table, t]) => [table, t.owner.slice(2)]);
  const held = [...owners, ['purchase_order', 'deliver_to_contact_id']].map(([table, column]) => {
    return [table, column, w.store.db.prepare(`SELECT id, ${column} AS c FROM ${table} WHERE ${column} IN (?, ?)`).all(gone, vendor)];
  });
  const put = (to) => {
    for (const [table, column, rows] of held) for (const x of rows) w.store.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(to(x), x.id);
  };
  put(() => spare);
  erase(w, gone);
  erase(w, vendor);
  put((x) => x.c);
  return { w, r, gone, vendor, lives, seller, item, fileId };
}

const RECORD_FIELD = /(Id|Ids|^project)$/;
const NOT_RECORD = /^(workspaceId|idempotencyKey|expected)$/;
/** The smallest input of a verb with `id` in every field that could take a record. */
function naming(schema, id, name = '') {
  if (schema.properties !== undefined) {
    const out = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      if (NOT_RECORD.test(k)) continue;
      if (RECORD_FIELD.test(k) && v.properties === undefined) out[k] = v.type === 'array' ? [id] : id;
      else if (v.properties !== undefined || v.items?.properties !== undefined || (schema.required ?? []).includes(k)) out[k] = naming(v, id, k);
    }
    return out;
  }
  if (schema.type === 'array') return schema.items === undefined ? [] : [naming(schema.items, id, name)];
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.type === 'integer' || schema.type === 'number') return 1;
  return schema.type === 'boolean' ? true : 'x';
}

test('the map knows every table that names a contact or hangs on a record that does, and only tables that exist', () => {
  const w = world();
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  const closed = new Set(CLOSED.map(([t]) => t));
  const missing = tables.filter((t) => {
    if (RECORDS_OF_A_CONTACT[t] !== undefined) return false;
    const names = w.store.db.prepare(`PRAGMA table_info("${t}")`).all().some((c) => /(contact_id|vendor_id|supplier_id|debtor_id|customer_id|counterparty_id|contact_person_id)$/.test(c.name));
    // Many of these columns carry no foreign key, so both are read.
    const keys = w.store.db.prepare(`PRAGMA foreign_key_list("${t}")`).all().some((k) => k.table === 'contact' || closed.has(k.table));
    return names || keys;
  });
  // A task is asked through what it is about (`recordsOfErased`), not through a column of its own.
  assert.deepEqual(missing.filter((t) => t !== 'task'), []);
  assert.deepEqual(Object.keys(RECORDS_OF_A_CONTACT).filter((t) => !tables.includes(t)), []);
  assert.equal(CLOSED.map(([t]) => t).join(' '), CLOSED_TABLES);
  for (const verbs of Object.values(ERASED_RECORD_MAY)) for (const v of Object.keys(verbs)) assert.equal(getAction(v)?.kind, 'write', `${v} is a write verb`);
});

test('every write that names a record of an erased contact is refused and writes nothing, except the register', () => {
  const { w, r, gone, vendor } = bookOfErased();
  const line = (table, key, id) => w.store.db.prepare(`SELECT id FROM ${table} WHERE ${key} = ?`).get(id).id;
  const named = [
    ['document', r.invoice], ['document', r.draft], ['document', r.quote], ['document', r.heldBack], ['sales_agreement', r.agreement], ['document', line('document_line', 'document_id', r.invoice)],
    ['sales_order', r.order], ['sales_order', r.confirmed], ['sales_order', line('so_line', 'sales_order_id', r.confirmed)],
    ['purchase_order', r.po], ['purchase_order', r.sentPo], ['purchase_order', line('po_line', 'po_id', r.sentPo)],
    ['purchase_delivery', r.direct], ['purchase_delivery', r.sentDirect], ['purchase_delivery', line('po_line', 'po_id', r.sentDirect)], ['purchase_delivery', line('po_amendment', 'po_id', r.sentDirect)],
    ['deal', r.deal], ['project', r.project], ['project', r.phase], ['project', line('project_addition', 'project_id', r.project)], ['project', line('project_estimate', 'project_id', r.project)], ['retainer', r.retainer], ['recurring_schedule', r.schedule], ['bill_series', r.billSeries],
    ['sign_request', r.sign], ['price_list', r.priceList], ['portal_grant', r.grant], ['contact_limit_change', r.limit], ['task', r.task], ['task', r.dealTask],
  ];
  assert.deepEqual([...new Set(named.map(([k]) => k)), 'pos_sale'].sort(), Object.keys(ERASED_RECORD_MAY).sort(), 'one record of every closed kind; the counter sale has its own test');
  const before = fingerprint(w);
  let asked = 0;
  for (const action of WRITES) {
    if (EVERY_KIND.includes(action.name) || action.dispatches === true) continue;
    for (const [kind, id] of named) {
      if (ERASED_RECORD_MAY[kind][action.name] !== undefined) continue;
      const input = { ...naming(action.inputSchema, id), workspaceId: w.workspaceId };
      if (!JSON.stringify(input).includes(`"${id}"`)) break;
      // The question itself, for every pair; the whole verb once per kind, below.
      const e = erasedContactInInput(w.ctx, action.name, input);
      assert.equal(e?.error, 'contact_erased', `${action.name} with a ${kind}`);
      assert.ok(e.contactId === gone || e.contactId === vendor);
      asked += 1;
    }
  }
  assert.ok(asked > 5000, String(asked));
  // The same through the registry, with the field a verb really has.
  for (const [verb, input] of [
    ['duplicate_document', { documentId: r.invoice }], ['convert_document', { documentId: r.quote, targetType: 'invoice' }], ['issue_invoice', { invoiceId: r.draft }],
    ['quotes_send', { quoteId: r.quote }], ['sales_order_confirm', { salesOrderId: r.order }], ['sales_order_invoice', { salesOrderId: r.confirmed }],
    ['sales_order_send', { salesOrderId: r.confirmed }], ['delivery_note_create', { salesOrderId: r.confirmed }],
    ['po_send', { poId: r.po }], ['po_revise', { poId: r.sentPo, reason: 'Mehr' }], ['po_amendment_start', { poId: r.sentPo, reason: 'Mehr' }], ['po_mail', { poId: r.sentPo }],
    ['deals_log_activity', { dealId: r.deal, kind: 'call', body: 'Erfunden Muster' }], ['deals_to_quote', { dealId: r.deal }], ['project_phase_add', { projectId: r.project, name: 'Neu' }], ['project_addition_withdraw', { additionId: line('project_addition', 'project_id', r.project), reason: 'Neu' }],
    ['retainer_generate_invoice', { retainerId: r.retainer }], ['resume_recurring_schedule', { scheduleId: r.schedule }], ['sign_requests_send', { signRequestId: r.sign, confirmed: true }],
    ['price_lists_set_price', { priceListId: r.priceList, itemId: 'x', priceMinor: 1, validFrom: '2026-07-16' }], ['portal_grant_send', { grantId: r.grant }], ['set_field_value', { entityId: r.invoice }],
  ])
    refused(w.run(verb, { ...input, idempotencyKey: w.key('n') }), 'contact_erased');
  assert.equal(fingerprint(w), before);
});

test('the conditions of the register: what starts something stays refused, also under a verb that may end it', () => {
  const { w, r, gone, lives, seller } = bookOfErased();
  const before = fingerprint(w);
  for (const [verb, input] of [
    ['transition_document', { documentId: r.quote, to: 'issued' }], ['transition_document', { documentId: r.quote, to: 'sent' }], ['transition_document', { documentId: r.draft, to: 'issued' }],
    ['create_document', w.doc('invoice', lives, { lines: [w.line(1000, { soLineId: w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(r.confirmed).id })] })],
    ['update_document', { documentId: r.draft, patch: { notes: 'Erfunden Muster' } }], ['document_edit', { documentId: r.draft, ops: [] }],
    ['tasks_create', { title: 'Anrufen', assigneeUserId: 'user_1', entityKind: 'quote', entityId: r.quote }],
    ['tasks_update', { taskId: r.dealTask, patch: { title: 'Erfunden Muster anrufen' } }], ['tasks_update', { taskId: r.task, patch: { notes: 'Erfunden Muster' } }],
    ['deals_mark', { dealId: r.deal, status: 'won' }], ['deals_update', { dealId: r.deal, patch: { title: 'Erfunden Muster' } }], ['deals_duplicate', { dealId: r.deal }],
    ['project_set_status', { projectId: r.project, status: 'active' }], ['project_update', { projectId: r.project, patch: { name: 'Erfunden Muster' } }],
    ['project_update', { projectId: r.project, patch: { name: 'Neu', contactPersonId: lives } }], ['project_duplicate', { projectId: r.project }],
    ['po_upsert', { poId: r.po, note: 'Mehr' }], ['po_upsert', { poId: r.po, supplierContactId: seller, note: 'Mehr' }], ['po_upsert', { poId: r.po, deliverToKind: 'contact', deliverToContactId: lives }], ['po_duplicate', { poId: r.po }],
    ['sales_order_update', { salesOrderId: r.order, notes: 'Neu' }], ['sales_order_duplicate', { salesOrderId: r.order }],
    ['update_recurring_schedule', { scheduleId: r.schedule, patch: { notes: 'Neu' } }], ['duplicate_recurring_schedule', { scheduleId: r.schedule }],
    ['resolve_bill_series_missed', { billSeriesId: r.billSeries, decision: 'draft' }], ['retainer_update', { retainerId: r.retainer, patch: { feeRappen: 1 } }], ['pause_bill_series', { billSeriesId: r.billSeries, pause: false }],
    ['po_draft_from_sales_order', { salesOrderId: r.confirmed, dropship: true }], ['po_draft_from_sales_order', { salesOrderId: r.confirmed, supplierContactId: seller }],
    // The supplier lives, the goods go to the erased contact.
    ['po_send', { poId: r.direct }], ['po_upsert', { poId: r.direct, note: 'Mehr' }], ['po_upsert', { poId: r.direct, deliverToKind: 'own' }], ['po_upsert', { poId: r.direct, deliverToKind: 'customer', deliverToContactId: gone }],
    ['po_revise', { poId: r.sentDirect, reason: 'Mehr' }], ['po_mail', { poId: r.sentDirect }], ['po_duplicate', { poId: r.sentDirect }],
    ['po_amendment_submit', { amendmentId: w.store.db.prepare('SELECT id FROM po_amendment WHERE po_id = ?').get(r.sentDirect).id }],
    ['tasks_update', { taskId: r.doneTask, patch: { status: 'open', dueAt: '2026-08-01' } }],
    ['pause_recurring_schedule', { scheduleId: r.schedule, resumeOn: '2026-12-01' }],
    ['price_lists_upsert', { priceListId: r.priceList, name: 'Neu' }],
    ['sales_agreement_save', { agreementId: r.agreement, title: 'Neu' }], ['sales_agreement_call_off', { agreementId: r.agreement, lines: [] }], ['sales_agreement_close', { agreementId: r.agreement, reopen: true }], ['sales_agreement_close', { agreementId: r.agreement, reason: 'Erfunden Muster' }],
    ['record_held_back', { documentId: r.invoice, amountMinor: 1, reasonCode: 'quality' }], ['record_held_back', { heldBackId: r.heldBack, note: 'Erfunden Muster' }],
    ['settle_held_back', { heldBackId: r.heldBack, outcome: 'accepted', note: 'Erfunden Muster' }], ['extend_invoice_due_date', { documentId: r.invoice, newDueDate: '2026-12-01', reason: 'Erfunden Muster' }],
    ['dunning_run_exclude', { runId: 'x', debtorId: gone, putBack: true }], ['dunning_run_edit', { runId: 'x', documentId: r.invoice, level: 2 }],
    ['contacts_decide_credit_limit', { requestId: r.limit, decision: 'accept' }], ['contacts_decide_credit_limit', { requestId: r.limit, decision: 'reject', note: 'Erfunden Muster' }],
    // Handing over to nobody the book knows, or to the erased contact itself.
    ['deals_update', { dealId: r.deal, patch: { contactId: 'contact_unbekannt' } }], ['deals_update', { dealId: r.deal, patch: { contactId: gone } }],
    // One record that may go on frees no other one of the same call.
    ['po_upsert', { poId: r.po, projectId: r.project }],
    ['retainer_update', { retainerId: r.retainer, patch: { projectId: r.project } }],
  ])
    refused(w.run(verb, { ...input, idempotencyKey: w.key('c') }), 'contact_erased');
  assert.equal(fingerprint(w), before);
  assert.notEqual(w.run('po_duplicate', { poId: r.po, supplierContactId: seller, idempotencyKey: 'pd' }).error, 'contact_erased');
});

test('what ends a record really ends it', () => {
  const { w, r, gone } = bookOfErased();
  const go = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('end') });
  const status = (table, id) => row(w, table, id)?.status;
  go('transition_document', { documentId: r.quote, to: 'cancelled' });
  assert.equal(row(w, 'document', r.quote), undefined, 'a draft goes');
  go('sales_order_cancel', { salesOrderId: r.order });
  assert.equal(status('sales_order', r.order), 'cancelled');
  // The one line is a service, so nothing of this order is open: the door lets the verb through and the engine says so (US-D03.20).
  assert.equal(w.run('sales_order_close_remainder', { salesOrderId: r.confirmed, reason: 'Kein Bedarf', idempotencyKey: w.key('end') }).error, 'nothing_open');
  go('po_cancel', { poId: r.po, reason: 'Kein Bedarf' });
  go('po_close_short', { poId: r.sentPo, reason: 'Kein Bedarf' });
  assert.equal(status('purchase_order', r.sentPo), 'closed');
  go('tasks_complete', { taskId: r.dealTask, logActivity: true });
  assert.equal(w.count("SELECT COUNT(*) AS n FROM task WHERE status = 'open' AND entity_id = ?", r.deal), 0, 'the series does not go on');
  go('tasks_update', { taskId: r.task, patch: { notes: null, dueAt: '2026-07-30', status: 'doing' } });
  go('tasks_snooze', { taskId: r.task, until: '2026-08-01' });
  go('tasks_cancel', { taskId: r.task });
  const notes = w.count('SELECT COUNT(*) AS n FROM contact_activity');
  go('deals_mark', { dealId: r.deal, status: 'lost', lostReason: 'other' });
  assert.equal(status('deal', r.deal), 'lost');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM contact_activity'), notes, 'no line about the person on the timeline');
  go('project_phase_done', { phaseId: r.phase });
  go('project_set_status', { projectId: r.project, status: 'closed' });
  assert.equal(status('project', r.project), 'closed');
  const papers = w.rows.documents();
  go('retainer_close', { retainerId: r.retainer });
  assert.equal(w.rows.documents(), papers, 'no last invoice');
  assert.equal(status('retainer', r.retainer), 'ended');
  go('pause_recurring_schedule', { scheduleId: r.schedule });
  go('end_recurring_schedule', { scheduleId: r.schedule });
  go('po_upsert', { poId: r.direct, deliverToKind: 'own', deliverToContactId: null });
  go('po_upsert', { poId: r.direct, note: 'Ins Lager' });
  go('po_close_short', { poId: r.sentDirect, reason: 'Kein Bedarf' });
  assert.equal(status('purchase_order', r.sentDirect), 'closed');
  go('pause_bill_series', { billSeriesId: r.billSeries, pause: true });
  go('sign_requests_delete_draft', { signRequestId: r.sign });
  assert.equal(row(w, 'sign_request', r.sign), undefined);
  go('sales_agreement_close', { agreementId: r.agreement });
  go('extend_invoice_due_date', { documentId: r.invoice, newDueDate: '2026-12-01' });
  go('settle_held_back', { heldBackId: r.heldBack, outcome: 'accepted' });
  for (const who of [{ documentId: r.invoice }, { debtorId: gone }]) assert.equal(erasedContactInInput(w.ctx, 'dunning_run_exclude', { runId: 'x', ...who }), null);
  go('price_lists_delete', { priceListId: r.priceList });
  go('portal_grant_revoke', { grantId: r.grant });
  assert.equal(w.as('user_2')('contacts_decide_credit_limit', { requestId: r.limit, decision: 'reject', idempotencyKey: 'rej' }).ok, true);
  assert.equal(row(w, 'contact_limit_change', r.limit).status, 'rejected');
});

test('a record is handed to another contact who lives, and is theirs from then on', () => {
  const { w, r, lives } = bookOfErased();
  // Each verb that may name the record because it hands it over must really do so: the owner is read back.
  const hand = (verb, input, table, id, owner) => {
    const answer = w.must(verb, { ...input, idempotencyKey: w.key('hand') });
    const column = RECORDS_OF_A_CONTACT[table].owner.slice(2);
    if (id !== null) assert.equal(row(w, table, id)[column], owner, verb);
    return answer;
  };
  hand('deals_update', { dealId: r.deal, patch: { contactId: lives } }, 'deal', r.deal, lives);
  hand('sales_order_update', { salesOrderId: r.order, contactId: lives }, 'sales_order', r.order, lives);
  hand('update_recurring_schedule', { scheduleId: r.schedule, patch: { contactId: lives } }, 'recurring_schedule', r.schedule, lives);
  hand('retainer_update', { retainerId: r.retainer, patch: { contactId: lives } }, 'retainer', r.retainer, lives);
  hand('sales_agreement_save', { agreementId: r.agreement, contactId: lives }, 'sales_agreement', r.agreement, lives);
  hand('price_lists_upsert', { priceListId: r.priceList, name: 'Preise Birkenhof', contactId: lives }, 'price_list', r.priceList, lives);
  // A copy for somebody else leaves the record where it is, and names nobody who was erased.
  const newest = (table) => w.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid DESC LIMIT 1`).get();
  hand('project_duplicate', { projectId: r.project, contactId: lives, name: 'Umbau 2' }, 'project', null);
  assert.equal(newest('project').contact_id, lives);
  hand('sales_order_duplicate', { salesOrderId: r.confirmed, contactId: lives }, 'sales_order', null);
  assert.equal(newest('sales_order').contact_id, lives);
  hand('project_update', { projectId: r.project, patch: { contactId: lives }, confirmClientChange: true }, 'project', r.project, lives);
  // From here on they are records like any other.
  w.must('project_update', { projectId: r.project, patch: { name: 'Umbau Birkenhof' }, idempotencyKey: 'n' });
  w.must('sales_order_confirm', { salesOrderId: r.order, idempotencyKey: 'c' });
  w.must('deals_log_activity', { dealId: r.deal, kind: 'call', body: 'Offerte besprochen', idempotencyKey: 'l' });
});

test('goods that arrived, the bill for them and the company\'s own hours are still booked', () => {
  const { w, r, seller, lives } = bookOfErased();
  const poLineId = w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').get(r.sentPo).id;
  const warehouse = w.must('warehouse_create', { code: 'BE', name: 'Lager Bern', idempotencyKey: 'wh' });
  const place = w.must('location_create', { warehouseId: warehouse.warehouse.id, code: 'A1', name: 'Regal', idempotencyKey: 'loc' });
  const locationId = place.location?.id ?? place.locationId;
  w.must('receipt_record', { poId: r.sentPo, locationId, lines: [{ poLineId, qty: 4 }], idempotencyKey: 'rec' });
  // The direct delivery reached the erased person before the erasure: its supplier lives and is paid.
  const sent = w.store.db.prepare('SELECT id FROM po_line WHERE po_id = ?').get(r.sentDirect).id;
  w.must('receipt_record', { poId: r.sentDirect, locationId, lines: [{ poLineId: sent, qty: 1 }], idempotencyKey: 'rec-d' });
  w.must('po_bill_draft', { poId: r.sentDirect, idempotencyKey: 'pbd' });
  assert.notEqual(w.run('create_supplier_prepayment', { supplierContactId: seller, purchaseOrderId: r.sentDirect, amountMinor: 100, idempotencyKey: 'pre' }).error, 'contact_erased');
  w.must('rate_card_upsert', { scope: 'default', rateMinor: 12000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: 'rc' });
  w.must('time_log', { userId: 'user_1', projectId: r.project, minutes: 60, startedAt: '2026-07-16T07:00:00Z', notes: 'Montage', billable: false, idempotencyKey: 'tl' });
  w.must('create_vendor_bill', { vendorId: seller, projectId: r.project, vendorReference: 'R-1', billDate: '2026-07-16', amountMinor: 1000, taxCode: 'VST-M', expenseAccountId: accountId(w, '6000'), idempotencyKey: 'vb' });
  // Somebody who lives is not locked.
  assert.equal(erasedContactInInput(w.ctx, 'sales_order_create', { contactId: lives }), null);
});

test('a living customer\'s record beside a project of an erased one: what it names today may be sent along, nothing new is hung on it', () => {
  const { w, r, lives } = bookOfErased();
  const child = w.must('project_create', { contactId: lives, name: 'Anbau', idempotencyKey: 'c' });
  const projectId = child.project?.id ?? child.projectId;
  const made = w.must('retainer_create', { contactId: lives, period: 'monthly', feeRappen: 50000, startsOn: '2026-07-01', taxCode: 'UST81', idempotencyKey: 'rl' });
  const retainerId = made.retainer?.id ?? made.retainerId;
  const under = { projectId, patch: { parentId: r.project, name: 'Anbau Nord' } };
  const paid = { retainerId, patch: { projectId: r.project, contactId: lives } };
  refused(w.run('project_update', { ...under, idempotencyKey: 'u1' }), 'contact_erased');
  refused(w.run('project_update', { projectId, patch: { ...under.patch, contactId: lives }, idempotencyKey: 'u2' }), 'contact_erased');
  refused(w.run('retainer_update', { ...paid, idempotencyKey: 'u3' }), 'contact_erased');
  // A book from before the erasure holds both links.
  w.store.db.prepare('UPDATE project SET parent_id = ? WHERE id = ?').run(r.project, projectId);
  w.store.db.prepare('UPDATE retainer SET project_id = ? WHERE id = ?').run(r.project, retainerId);
  assert.equal(erasedContactInInput(w.ctx, 'project_update', under), null);
  assert.equal(erasedContactInInput(w.ctx, 'retainer_update', paid), null);
});

test('the lookup finds a row of every closed table, and answers whose it is', () => {
  const { w, gone, vendor } = bookOfErased();
  const erased = (c) => c === gone || c === vendor;
  const empty = [];
  for (const [table, t] of CLOSED) {
    const ids = w.store.db.prepare(`SELECT ${t.key ?? 'id'} AS id FROM "${table}"`).all().map((x) => x.id);
    if (ids.length === 0) empty.push(table);
    for (const kind of ids.length === 0 ? [] : [t.closed, ...(t.also === undefined ? [] : [t.also.closed])]) assert.ok(recordsOfErased(w.ctx, ids, erased).some((x) => x.kind === kind), `${table} as ${kind}`);
  }
  assert.deepEqual(empty, EMPTY_HERE);
});

test('an import that carries the erased contact inside its text makes no order and no bill for them', () => {
  const w = world({ registered: false });
  const gone = supplier(w, 'Holz Erasa');
  w.set('purchasing.po_import', 'on');
  erase(w, gone);
  const orders = w.count('SELECT COUNT(*) AS n FROM purchase_order');
  const bills = w.count('SELECT COUNT(*) AS n FROM vendor_bill');
  for (const who of [gone, 'Anonymisiert', supplier(w, 'Leim Beispiel AG')]) {
    w.run('po_import', { csv: `order,supplier,description,qty,price,taxcode\nA1,${who},Brett,4,9.00,none\n`, mode: 'apply', idempotencyKey: w.key('pi') });
    w.run('import_vendor_bills', { csv: `supplier,invoice_number,bill_date,due_date,amount,tax_code,account\n${who},R1,2026-07-01,2026-07-31,9.00,none,6000\n`, preview: false, idempotencyKey: w.key('vi') });
  }
  // The last one lives, so the files themselves are good.
  assert.equal(w.count('SELECT COUNT(*) AS n FROM purchase_order'), orders + 1);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM vendor_bill'), bills + 1);
});

test('a counter sale to an erased customer is taken back, but its receipt is not mailed to an address somebody types', () => {
  const w = world();
  const gone = w.customer('Muster Erasa');
  w.set('pos.enabled', 'on');
  const { sale } = w.must('pos_sale_post', { contactId: gone, lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 's' });
  erase(w, gone);
  refused(w.run('pos_receipt_email', { saleId: sale.saleId, email: 'erasa@muster.example', idempotencyKey: 'm' }), 'contact_erased');
  w.must('pos_sale_void', { saleId: sale.saleId, reason: 'Falsch erfasst', idempotencyKey: 'v' });
});

test('an erased customer cannot accept a quote over the old link: the erasure takes the grant back', () => {
  const w = world();
  const gone = w.customer('Muster Erasa', { email: 'erasa@muster.example' });
  const quoteId = w.must('create_document', w.doc('quote', gone)).document.id;
  for (const to of ['issued', 'sent']) w.must('transition_document', { documentId: quoteId, to, idempotencyKey: to });
  const grant = w.must('portal_grant_create', { contactId: gone, scopes: [{ kind: 'quote', id: quoteId }], expiresAt: '2026-12-31', idempotencyKey: 'g' });
  w.must('portal_grant_send', { grantId: grant.grantId ?? grant.grant.id, confirmed: true, idempotencyKey: 'gs' });
  const token = grant.tokenOnce ?? grant.grant?.tokenOnce;
  assert.ok(token);
  // The verb does not pass the door, so the grant is what holds it. The same way in works for a customer who lives.
  const as = (contactId) => w.store.db.prepare('UPDATE document SET contact_id = ? WHERE id = ?').run(contactId, quoteId);
  as(w.customer('Muster Platzhalter'));
  erase(w, gone);
  as(gone);
  assert.equal(w.run('portal_quote_accept', { token, quoteId, idempotencyKey: 'a' }).ok, false);
  assert.equal(row(w, 'document', quoteId).status, 'sent');
  const lives = w.customer('Hotel Birkenhof AG', { email: 'birkenhof@muster.example' });
  const other = w.must('create_document', w.doc('quote', lives)).document.id;
  for (const to of ['issued', 'sent']) w.must('transition_document', { documentId: other, to, idempotencyKey: `o-${to}` });
  const open = w.must('portal_grant_create', { contactId: lives, scopes: [{ kind: 'quote', id: other }], expiresAt: '2026-12-31', idempotencyKey: 'g2' });
  w.must('portal_grant_send', { grantId: open.grantId, confirmed: true, idempotencyKey: 'gs2' });
  w.must('portal_quote_accept', { token: open.tokenOnce, quoteId: other, idempotencyKey: 'a2' });
});

test('another book does not see the records, and a contact who lives is asked for nothing', () => {
  const { w, r } = bookOfErased();
  const next = world({ name: 'Malerei Seeblick GmbH', store: w.store, ids: w.ids });
  assert.equal(erasedContactInInput(next.ctx, 'duplicate_document', { documentId: r.invoice }), null);
  const lives = w.customer('Hotel Seeblick');
  const invoice = w.invoice(lives);
  w.must('duplicate_document', { documentId: invoice, idempotencyKey: 'dup' });
});

/**
 * The open kinds: every write verb that takes such a record today. Each was judged on 25.12.2026: it pays, corrects, books,
 * keeps or ends something that exists, or it is the claim of a person who works here. `requisition_convert_to_po` starts an
 * order and is refused by the creator of the order. A new verb is judged first, then added here, or its table is closed.
 * `hr_employments_set` (Q04 L5, judged at the join with develop on 26.12.2026): it corrects the dates of a person who works
 * here, the same dates `hr_employee_upsert` stores, and names no contact.
 * `write_off_supplier_prepayment` (A47, judged at the join of 27.12.2026): it ends an Anzahlung that stands open, as its refund does.
 */
const OPEN_VERBS = {
  agreementId: 'sales_agreement_call_off sales_agreement_close sales_agreement_save supplier_return_create',
  batchId: 'book_bank_line discard_payment_batch generate_pain001 inventory_adjust_reverse mark_batch_paid mark_payment_advice_sent payment_batch_transmit release_payment_batch remove_payment_batch_item',
  billId: 'asset_capitalise_from_bill match_bill match_three_way_create match_three_way_override',
  claimId: 'capture_commit expense_claim_approve expense_claim_cancel expense_claim_duplicate expense_claim_reimburse expense_claim_reject expense_claim_return expense_claim_reverse expense_claim_submit expense_debt_settle expense_line_delete expense_line_split expense_line_upsert payroll_claim_settle',
  claimIds: 'book_bank_line expense_claim_approve_many',
  dunningItemId: 'allocate_payment record_payment',
  employeeId: 'capture_commit expense_advance_pay expense_claim_create hr_absence_record hr_employee_archive hr_employments_set payroll_advance_post payroll_insurer_set payroll_net_pay payroll_payout_profile_set payroll_person_pay_set payroll_profile_set payroll_run_calculate payroll_run_correct payroll_run_create payroll_run_pay payroll_settlement_post payroll_slip_file',
  grId: 'goods_receipt_accept_lines goods_receipt_cancel goods_receipt_post goods_receipt_reject_lines goods_receipt_reverse goods_receipt_upsert_lines supplier_return_create',
  grLineId: 'supplier_return_agree supplier_return_create supplier_return_update',
  paperId: 'drop_vendor_paper',
  paymentId: 'allocate_payment pos_payment_receipt reverse_payment vendor_portal_remittance_create',
  requisitionId: 'requisition_approve requisition_cancel requisition_close requisition_convert_to_po requisition_reject requisition_return requisition_submit',
  returnId: 'supplier_return_agree supplier_return_ask supplier_return_cancel supplier_return_close supplier_return_decline supplier_return_link_credit supplier_return_reopen supplier_return_reverse supplier_return_send supplier_return_update',
  sourceBillIds: 'landed_cost_voucher_create',
  supplierPrepaymentId: 'apply_supplier_prepayment refund_supplier_prepayment void_supplier_prepayment write_off_supplier_prepayment',
  targetGrLineIds: 'landed_cost_voucher_create',
  vendorBillId: 'allocate_payment apply_supplier_prepayment apply_vendor_credit approve_vendor_bill attach_receipt change_vendor_bill_due_date confirm_match correct_vendor_bill correct_vendor_bill_vat create_payment_batch ic_document_take liquidity_skonto_set post_vendor_bill reclassify_vendor_bill record_payment reject_vendor_bill release_bill_retention remove_payment_batch_item set_vendor_bill_hold set_vendor_bill_parts update_vendor_bill_draft update_vendor_bill_reference void_vendor_bill write_off_migrated_vendor_bill',
  // `asset_reduce_cost` (H02, judged 26.12.2026): it books a posted credit note that exists against the asset it bought, by
  // its id alone; no word of the supplier is copied.
  vendorCreditId: 'apply_vendor_credit asset_reduce_cost post_vendor_credit refund_vendor_credit void_vendor_credit',
  voucherId: 'landed_cost_allocate_confirm landed_cost_reverse landed_cost_set_evv landed_cost_voucher_cancel',
};

test('open kinds: a new verb on a bill, a claim, goods or an employee is judged before it may name an erased contact\'s record', () => {
  const found = {};
  const walk = (schema, out) => {
    for (const [k, v] of Object.entries(schema?.properties ?? {})) {
      if (k in OPEN_VERBS) out.add(k);
      walk(v, out);
      if (v.items) walk(v.items, out);
    }
  };
  for (const a of WRITES) {
    const fields = new Set();
    walk(a.inputSchema, fields);
    for (const k of fields) (found[k] ??= []).push(a.name);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.sort().join(' ')])), OPEN_VERBS);
});
