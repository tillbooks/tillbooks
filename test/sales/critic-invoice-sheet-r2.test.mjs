// Critic of unit 1b, the invoice sheet, round 2 (docs/critics/invoice-sheet-r2.md). Non-author probes on dist/. A finding stands
// as `todo` until it was repaired (both are); the others hold what the critic measured. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createDocument, issueInvoice, renderCreditNotePdf } from '../../dist/core/sales/index.js';
import { documentSheet, documentSnapshotOf } from '../../dist/core/sales/issuedArtifacts.js';
import { insertDocumentPart } from '../../dist/core/sales/documentParts.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-22T09:00:00.000Z';
const line = (description = 'Beratung', o = {}) => ({ description, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81', ...o });

function book() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const db = store.db;
  seedTaxCodes(ctx);
  db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  db.prepare(
    `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
     VALUES ('ct_1', ?, 'customer', 'Müller & Söhne AG', 'Musterstrasse', '5', '8000', 'Zürich', 'CH', 'CHF', 30, 'de-CH', ?)`,
  ).run(workspaceId, AT);
  db.prepare("INSERT INTO item (id, workspace_id, name, unit, created_at) VALUES ('it_1', ?, 'Montage', 'Std', ?)").run(workspaceId, AT);
  return { ctx, db, deps, workspaceId };
}
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const draft = (b, lines) => ok(createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines })).document.id;
const sheet = (b, documentId) => ok(documentSheet(b.ctx, { documentId }));
const texts = (s) => s.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text');

const run = (b, verb, input) => getAction(verb).run(b.deps, { workspaceId: b.workspaceId, ...input });
const lineIds = (b, id) => b.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((l) => l.id);
const credit = (b, fromInvoiceId, o = {}) => {
  const id = ok(run(b, 'create_credit_note', { fromInvoiceId, idempotencyKey: 'c', ...o })).document.id;
  ok(run(b, 'issue_credit_note', { creditNoteId: id, idempotencyKey: 'i' }));
  return id;
};
/** The table as it stands on paper, top to bottom: the words of a line, the name and the sum of a head or subtotal. */
const table = (s) =>
  texts(s)
    .filter((t) => (t.ref?.kind === 'line' && t.ref.field === 'description') || (t.ref?.kind === 'part' && (t.ref.field === undefined || t.ref.field === 'sum')))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((t) => t.text);

/** Two orders on one invoice: A bills positions 1 and 2, B bills 3 and 4. */
function twoOrders() {
  const b = book();
  const id = draft(b, ['Türen liefern', 'Türen einbauen', 'Fenster liefern', 'Fenster einbauen'].map((d) => line(d)));
  insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: null, label: 'Auftrag A' });
  insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: lineIds(b, id)[1], label: 'Auftrag B' });
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  return { b, id };
}

test('held: lines credited in the order of the invoice stand under their own head', () => {
  const { b, id } = twoOrders();
  const c = credit(b, id, { mode: 'partial', lines: [{ position: 1 }, { position: 3 }] });
  assert.deepEqual(table(sheet(b, c)), ['Auftrag A', '100.00', 'Türen liefern', 'Auftrag B', '100.00', 'Fenster liefern']);
});

test('R2-1: lines credited in another order than the invoice stand under their own head too', () => {
  const { b, id } = twoOrders();
  const c = credit(b, id, { mode: 'partial', lines: [{ position: 3 }, { position: 1 }] });
  const rows = table(sheet(b, c));
  const headOf = (words) => rows.slice(0, rows.indexOf(words)).filter((t) => t.startsWith('Auftrag')).at(-1);
  assert.equal(headOf('Fenster liefern'), 'Auftrag B', rows.join(' | '));
  assert.equal(headOf('Türen liefern'), 'Auftrag A', rows.join(' | '));
  assert.equal(rows.includes('0.00'), false, 'no head above no line');
});

test('R2-1 as a class: every order of every selection gives the same paper and the same entry as the rising one', () => {
  const orders = [[3, 1], [4, 3, 2, 1], [2, 4, 1], [4, 2], [2, 1], [3, 4, 1, 2]];
  const paperOf = (positions) => {
    const { b, id } = twoOrders();
    const c = credit(b, id, { mode: 'partial', lines: positions.map((position) => ({ position })) });
    const booked = b.db.prepare("SELECT a.number, jl.debit_minor, jl.credit_minor FROM journal_line jl JOIN account a ON a.id = jl.account_id JOIN journal_entry e ON e.id = jl.entry_id WHERE e.id = (SELECT d.posted_entry_id FROM document d WHERE d.id = ?) ORDER BY 1, 2, 3").all(c);
    assert.ok(booked.length > 0);
    return [table(sheet(b, c)), booked.map((r) => ({ ...r }))];
  };
  for (const positions of orders) assert.deepEqual(paperOf(positions), paperOf([...positions].sort()), positions.join(', '));
});

test('R2-3: a price reduction of the size of one unit price does not print as one unit taken back', () => {
  const b = book();
  const id = draft(b, [line('Montage', { itemId: 'it_1', quantityMilli: 2000 })]);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const units = (documentId) => texts(sheet(b, documentId)).filter((t) => t.ref?.field === 'unit').map((t) => t.text);
  assert.deepEqual(units(id), ['Std']);
  assert.deepEqual(units(credit(b, id, { mode: 'partial', amountMinor: 10000 })), []);
  const one = ok(run(b, 'create_credit_note', { fromInvoiceId: id, idempotencyKey: 'q', mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] })).document.id;
  assert.deepEqual(units(one), ['Std'], 'one hour of two taken back is one hour');
});

test('held: billing information over 140 characters is left out, and the code still ends in EPD', () => {
  const b = book();
  const eras = [['UST81', '2026-12-01'], ['UST26', '2026-12-01'], ['UST38', '2026-12-01'], ['UST81', '2023-05-05'], ['UST26', '2023-05-05'], ['UST38', '2023-05-05']];
  const id = draft(b, eras.map(([taxCode, supplyDate]) => line('Beratung', { taxCode, supplyDate, unitPriceMinor: 12345678 })));
  const codes = (r) => (r.warnings ?? []).map((w) => w.code);
  assert.deepEqual(codes(sheet(b, id)), ['billing_info_left_out'], 'the draft says it');
  assert.deepEqual(codes(ok(issueInvoice(b.ctx, { invoiceId: id }))), ['billing_info_left_out'], 'the issue says it');
  const { qr_payload: payload } = b.db.prepare('SELECT qr_payload FROM document_snapshot WHERE document_id = ?').get(id);
  assert.deepEqual([payload.split(/\r?\n/).length, payload.split(/\r?\n/).at(-1)], [31, 'EPD']);
  assert.equal(documentSnapshotOf(b.ctx, id).sheet.billingInfo, 'left_out');
});

test('held: after an erasure an agent gets neither the sheet nor the PDF of a Gutschrift, a person still gets the same PDF', () => {
  const b = book();
  const id = draft(b, [line()]);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const c = credit(b, id);
  const before = ok(renderCreditNotePdf(b.ctx, c)).pdf.base64;
  b.db.exec("UPDATE document SET status = 'settled'");
  ok(run(b, 'contacts_anonymise', { contactId: 'ct_1', reason: 'Wunsch', confirm: true, idempotencyKey: 'e' }));
  assert.equal(ok(renderCreditNotePdf(b.ctx, c)).pdf.base64, before);
  const agent = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'agent', clock: b.deps.clock, ids: b.deps.ids });
  for (const r of [documentSheet(agent, { documentId: c }), renderCreditNotePdf(agent, c)]) assert.deepEqual([r.ok, r.reason], [false, 'contact_erased']);
});
