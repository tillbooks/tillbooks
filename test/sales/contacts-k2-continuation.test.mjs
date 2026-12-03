// K2 integration critic 23.11.2026 (probe P3): the archived-contact guard warns a NEW document, but an
// internal caller that CONTINUES existing work (a credit note on an issued invoice, the invoice of a
// confirmed order, a repeat, a retainer period) passes an audited system reason instead of being blocked:
// warn, don't block, with the override on the contact timeline and the audit chain.
//
// SYNTHETIC BY CONSTRUCTION: every name and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createContact,
  archiveContact,
  createCreditNote,
  createSalesOrder,
  confirmSalesOrder,
  salesOrderInvoice,
  duplicateDocument,
  createDocument,
  mergeContacts,
  createQuote,
  sendQuote,
  acceptQuote,
  salesOrderFromQuote,
  reviseQuote,
  updateDocument,
} from '../../dist/core/sales/index.js';
import { createRetainer, generateInvoice } from '../../dist/core/retainers/index.js';
import { setup as paymentsSetup, issueInvoice } from '../payments/support.mjs';
import { setup as salesSetup } from './support.mjs';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

const ADDRESS = { street: 'Bahnhofstrasse', houseNo: '1', zip: '8001', city: 'Zürich', country: 'CH' };

function assertArchivedWarning(res, contactId) {
  assert.ok(Array.isArray(res.warnings), `the continuation's answer keeps the warning: ${JSON.stringify(res).slice(0, 200)}`);
  const w = res.warnings.find((x) => x.code === 'contact_archived');
  assert.ok(w, JSON.stringify(res.warnings));
  assert.equal(w.contactId, contactId);
  assert.match(w.overrideReason, /^Fortsetzung/);
}

function overrideTrail(store, workspaceId, contactId, documentId) {
  const notes = store.db
    .prepare("SELECT body FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND kind = 'note'")
    .all(workspaceId, contactId)
    .filter((n) => n.body.includes(documentId));
  const audits = store.db
    .prepare("SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document' AND entity_id = ? AND action = 'contact_archived_override'")
    .all(workspaceId, documentId);
  return { notes, audits };
}

test('P3: a credit note on an issued invoice of an archived customer runs, with an audited continuation reason', () => {
  const t = paymentsSetup();
  const c = must(createContact(t.ctx, { partyRole: 'customer', name: 'Archiv Kunde AG', address: ADDRESS }), 'contact').contact.id;
  const inv = issueInvoice(t.ctx, { contactId: c, key: 'p3' });
  must(archiveContact(t.ctx, { contactId: c }), 'archive');
  const cn = must(createCreditNote(t.ctx, { fromInvoiceId: inv.id, idempotencyKey: 'cn1', reason: 'Rückgabe' }), 'credit note');
  const cnId = cn.document?.id ?? cn.creditNote?.id ?? cn.id;
  assertArchivedWarning(cn, c);
  assert.ok(typeof cnId === 'string', JSON.stringify(cn).slice(0, 300));
  // The payments world wires a no-op audit port; the sales-world tests below read the audit chain.
  const trail = overrideTrail(t.store, t.workspaceId, c, cnId);
  assert.equal(trail.notes.length, 1, 'the continuation is on the contact timeline');
  assert.ok(trail.notes[0].body.includes(inv.number ?? 'Rechnung'), trail.notes[0].body);
  assert.ok(trail.notes[0].body.includes('Fortsetzung'), trail.notes[0].body);
});

test('a confirmed order of a customer archived since is invoiced, with an audited continuation reason', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Auftrag Kunde AG' }), 'contact').contact.id;
  const so = must(createSalesOrder(ctx, { contactId: c, lines: [{ description: 'Montage', unitPriceMinor: 10000, taxCode: 'UST81', quantityMilli: 1000 }] }), 'order');
  const orderId = so.salesOrder.id;
  must(confirmSalesOrder(ctx, { salesOrderId: orderId, idempotencyKey: 'c1' }), 'confirm');
  must(archiveContact(ctx, { contactId: c }), 'archive');
  const inv = must(salesOrderInvoice(ctx, { salesOrderId: orderId, idempotencyKey: 'si1' }), 'order invoice');
  const invId = inv.invoiceId ?? inv.document?.id ?? inv.invoice?.id;
  assertArchivedWarning(inv, c);
  assert.ok(typeof invId === 'string', JSON.stringify(inv).slice(0, 300));
  assert.equal(overrideTrail(store, workspaceId, c, invId).audits.length, 1);
});

test('a repeat of a document whose contact was archived since runs, with an audited continuation reason', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Wiederholung AG' }), 'contact').contact.id;
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: c, lines: [{ description: 'Abo', unitPriceMinor: 5000, quantityMilli: 1000 }] }), 'doc');
  must(archiveContact(ctx, { contactId: c }), 'archive');
  const rep = must(duplicateDocument(ctx, { documentId: doc.document.id, idempotencyKey: 'dup1' }), 'repeat');
  assertArchivedWarning(rep, c);
  const replay = must(duplicateDocument(ctx, { documentId: doc.document.id, idempotencyKey: 'dup1' }), 'replay');
  assert.deepEqual(replay.warnings, rep.warnings, 'a keyed replay answers the same warning');
  const trail = overrideTrail(store, workspaceId, c, rep.document.id);
  assert.equal(trail.audits.length, 1);
  assert.ok(trail.notes[0].body.includes('Fortsetzung'), trail.notes[0].body);
});

test('a retainer period of a client archived since is invoiced, with an audited continuation reason', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Mandat Kunde AG' }), 'contact').contact.id;
  const r = must(createRetainer(ctx, { contactId: c, period: 'monthly', feeRappen: 100000, includedHours: 10, startsOn: '2026-06-01', idempotencyKey: 'r1' }), 'retainer');
  const retainerId = r.retainer?.id ?? r.retainerId;
  must(archiveContact(ctx, { contactId: c }), 'archive');
  const gen = must(generateInvoice(ctx, { retainerId, periodKey: '2026-06', idempotencyKey: 'g1' }), 'generate');
  assertArchivedWarning(gen, c);
  assert.equal(overrideTrail(store, workspaceId, c, gen.invoiceId).audits.length, 1);
});

test('G5: a quote revision for a customer archived since runs, and its answer keeps the warning', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Rev AG' }), 'contact').contact.id;
  const q = must(createQuote(ctx, { contactId: c, validUntil: '2027-01-31', lines: [{ description: 'L', quantityMilli: 1000, unitPriceMinor: 20000 }], idempotencyKey: 'q' }), 'quote');
  must(sendQuote(ctx, { quoteId: q.document.id, idempotencyKey: 's' }), 'send');
  must(archiveContact(ctx, { contactId: c }), 'archive');
  const r = must(reviseQuote(ctx, { quoteId: q.document.id, idempotencyKey: 'r' }), 'revise');
  assertArchivedWarning(r, c);
  assert.equal(overrideTrail(store, workspaceId, c, r.document.id).audits.length, 1);
});

test('a live contact\'s continuation carries no warning and records no override', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Live AG' }), 'contact').contact.id;
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: c, lines: [{ description: 'x', unitPriceMinor: 5000, quantityMilli: 1000 }] }), 'doc');
  const rep = must(duplicateDocument(ctx, { documentId: doc.document.id, idempotencyKey: 'd0' }), 'repeat');
  assert.equal(rep.warnings, undefined);
  assert.equal(overrideTrail(store, workspaceId, c, rep.document.id).audits.length, 0);
});

test('a NEW document for an archived contact still warns: only continuations carry a system reason', () => {
  const { ctx } = salesSetup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Neu Archiv AG' }), 'contact').contact.id;
  must(archiveContact(ctx, { contactId: c }), 'archive');
  const d = createDocument(ctx, { type: 'invoice', contactId: c, lines: [{ description: 'x', unitPriceMinor: 100, quantityMilli: 1000 }] });
  assert.equal(d.ok, false);
  assert.equal(d.error, 'contact_archived');
});

// --- K2 integration critic 23.11.2026 (probes P2/P4): no sales order on a merged tombstone ---------------

test('P2/P4: a sales order on a merged tombstone is refused naming the survivor, nothing written', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Survivor AG' }), 'keep').contact.id;
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Dup AG' }), 'dup').contact.id;
  must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge');
  const orders = () => store.db.prepare('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?').get(workspaceId).n;
  const before = orders();
  const so = createSalesOrder(ctx, { contactId: dup, lines: [{ description: 'x', unitPriceMinor: 100, quantityMilli: 1000 }] });
  assert.equal(so.ok, false, JSON.stringify(so));
  assert.equal(so.error, 'contact_merged');
  assert.equal(so.survivorId, keep);
  assert.equal(orders(), before, 'no order row for a tombstone');
  const live = must(createSalesOrder(ctx, { contactId: keep, lines: [{ description: 'x', unitPriceMinor: 100, quantityMilli: 1000 }] }), 'survivor order');
  assert.equal(live.salesOrder.contactId ?? live.salesOrder.contact_id, keep);
});

test('P2/P4: an accepted quote still naming a tombstone converts to no order, and stays accepted', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Survivor AG' }), 'keep').contact.id;
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Dup AG' }), 'dup').contact.id;
  const quote = must(createQuote(ctx, { contactId: keep, validUntil: '2027-01-31', lines: [{ description: 'Leistung', quantityMilli: 1000, unitPriceMinor: 20000 }], idempotencyKey: 'q' }), 'quote');
  must(sendQuote(ctx, { quoteId: quote.document.id, idempotencyKey: 's' }), 'send');
  must(acceptQuote(ctx, { quoteId: quote.document.id, actor: 'Kundin', idempotencyKey: 'a' }), 'accept');
  must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge');
  // A merge re-points documents, so a quote names a tombstone only as a stale row: forged here.
  store.db.prepare('UPDATE document SET contact_id = ? WHERE workspace_id = ? AND id = ?').run(dup, workspaceId, quote.document.id);
  const so = salesOrderFromQuote(ctx, { quoteId: quote.document.id, idempotencyKey: 'fq' });
  assert.equal(so.ok, false, JSON.stringify(so));
  assert.equal(so.error, 'contact_merged');
  assert.equal(store.db.prepare('SELECT status FROM document WHERE id = ?').get(quote.document.id).status, 'accepted');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?').get(workspaceId).n, 0);
});

test('K2 critic r2: a draft re-pointed to a merged tombstone is refused naming the survivor, nothing changed', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Survivor AG' }), 'keep').contact.id;
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Dup AG' }), 'dup').contact.id;
  const other = must(createContact(ctx, { partyRole: 'customer', name: 'Andere AG' }), 'other').contact.id;
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: other, lines: [{ description: 'x', unitPriceMinor: 100, quantityMilli: 1000 }] }), 'doc');
  must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge');
  const up = updateDocument(ctx, { documentId: doc.document.id, patch: { contactId: dup } });
  assert.equal(up.ok, false, JSON.stringify(up));
  assert.equal(up.error, 'contact_merged');
  assert.equal(up.survivorId, keep);
  assert.equal(store.db.prepare('SELECT contact_id FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, doc.document.id).contact_id, other);
  must(updateDocument(ctx, { documentId: doc.document.id, patch: { contactId: keep } }), 'the survivor is accepted');
});
