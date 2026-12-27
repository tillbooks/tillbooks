// US-A11.23 (sales error S1, docs/ux/benchmarks/ERP-ERRORS-SALES-2312.md): the paper of a cancelled invoice says so and
// asks for nothing, in the sheet, the PDF, the QR read, the mail preview and the customer portal, while the snapshot, the
// stored bytes and their checksum stay and stay readable. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createCreditNote, createDocument, issueCreditNote, issueInvoice, transitionDocument } from '../../dist/core/sales/index.js';
import { documentSheet, renderIssuedPdf } from '../../dist/core/sales/issuedArtifacts.js';
import { getAction } from '../../dist/api/registry.js';
import { createGrant, resolveToken, sendGrant } from '../../dist/core/portal/grants.js';

const AT = '2026-12-14T09:00:00.000Z';
const WORD = { 'de-CH': 'Storniert', 'fr-CH': 'Annulée', 'it-CH': 'Annullata', en: 'Cancelled' };

function book({ lang = 'de-CH', archive = true, qrIban = 'CH4431999123000889012' } = {}) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  const set = (key, value) => store.db.prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'user_1')").run(workspaceId, key, JSON.stringify(value), AT);
  set('invoices.issue_without_payment_part', 'allow');
  if (!archive) set('documents.archive_pdf', false);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, ...(qrIban === null ? {} : { qrIban }) });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, email, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
       VALUES ('ct_1', ?, 'customer', 'Fiktivglas AG', 'post@fiktivglas.example', 'Musterstrasse', '5', '9998', 'Beispielen', 'CH', 'CHF', 30, ?, ?)`,
    )
    .run(workspaceId, lang, AT);
  return { ctx, store, deps, workspaceId };
}

function issued(b) {
  const made = createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 6000, unitPriceMinor: 12000, taxCode: 'UST81' }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  const r = issueInvoice(b.ctx, { invoiceId: made.document.id });
  assert.equal(r.ok, true, JSON.stringify(r));
  return made.document.id;
}
const cancel = (b, documentId) => {
  const r = transitionDocument(b.ctx, { documentId, to: 'cancelled' });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const call = (b, verb, input) => getAction(verb).run(b.deps, { workspaceId: b.workspaceId, ...input });
const read = (b, documentId, include) => {
  const r = call(b, 'get_document', { documentId, include });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const sheet = (b, documentId) => {
  const r = documentSheet(b.ctx, { documentId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const ops = (s, kind) => s.pages.flatMap((p) => p.ops).filter((o) => o.op === kind);
const bytes = (pdf) => Buffer.from(pdf.base64, 'base64');
const snapshotRow = (b, id) => b.store.db.prepare('SELECT * FROM document_snapshot WHERE document_id = ?').get(id);
const drawn = (word) => `(${word}) Tj`;

for (const lang of Object.keys(WORD)) {
  test(`${lang}: the sheet and the PDF of a cancelled invoice are marked, and nothing on them can be paid`, () => {
    const b = book({ lang });
    const id = issued(b);
    const before = sheet(b, id);
    const { qr, pdf } = read(b, id, ['qr', 'pdf']);
    assert.equal(before.cancelled, false);
    assert.equal(ops(before, 'watermark').length, 0);
    assert.notEqual(ops(before, 'payment_part')[0].code.modules, null);
    cancel(b, id);

    const after = sheet(b, id);
    assert.deepEqual([after.source, after.draft, after.cancelled, after.locale], ['snapshot', false, true, lang]);
    assert.equal(after.qrUnavailable.code, 'document_cancelled');
    assert.deepEqual(ops(after, 'watermark').map((o) => o.text), after.pages.map(() => WORD[lang]));
    const part = ops(after, 'payment_part')[0];
    assert.equal(part.code.modules, null, 'no code');
    assert.deepEqual(part.code.cross, []);
    const said = part.texts.map((t) => t.text).join('\n');
    assert.ok(said.includes(WORD[lang]), 'the word stands in the place of the code');
    assert.ok(!said.replace(/\s/g, '').includes(qr.reference), 'no reference');
    assert.ok(!said.replace(/\s/g, '').includes('CH4431999123000889012'), 'no whole IBAN');
    assert.match(said, /CH44 3199 xxxx xxxx xxxx 2/);

    const now = read(b, id, ['qr', 'pdf']);
    assert.deepEqual([now.qr.ok, now.qr.error, now.qr.documentId], [false, 'document_cancelled', id]);
    assert.deepEqual([now.pdf.hasQrBill, now.pdf.qrGraphic, now.pdf.stored, now.pdf.qrUnavailable.code], [false, null, undefined, 'document_cancelled']);
    const text = bytes(now.pdf).toString('latin1');
    assert.ok(text.includes(drawn(WORD[lang])));
    assert.ok(!text.includes('SwissQR:'), 'the payload is not in the file either');
    assert.ok(!text.replace(/\s/g, '').includes(qr.reference));
    assert.notEqual(now.pdf.base64, pdf.base64);
  });
}

test('the snapshot, the stored bytes and their checksum stay, and the paper as it went out can be read', () => {
  const b = book();
  const id = issued(b);
  const row = snapshotRow(b, id);
  const { pdf } = read(b, id, ['pdf']);
  assert.equal(pdf.stored, true);
  assert.equal(read(b, id, ['pdf_as_issued']).pdfAsIssued.base64, pdf.base64, 'before a cancellation the two are one');
  cancel(b, id);
  assert.deepEqual(snapshotRow(b, id), row);
  const { pdfAsIssued } = read(b, id, ['pdf_as_issued']);
  assert.deepEqual([pdfAsIssued.stored, pdfAsIssued.storedFileId, pdfAsIssued.base64, pdfAsIssued.hasQrBill], [true, row.stored_file_id, pdf.base64, true]);
  assert.equal(createHash('sha256').update(bytes(pdfAsIssued)).digest('hex'), row.pdf_sha256);
  assert.equal(read(b, id, ['pdf']).pdfAsIssued, undefined);
});

test('without a stored file the paper as it went out is the drawing of the snapshot', () => {
  const b = book({ archive: false });
  const id = issued(b);
  const { pdf } = read(b, id, ['pdf']);
  cancel(b, id);
  const now = read(b, id, ['pdf', 'pdf_as_issued']);
  assert.equal(now.pdfAsIssued.base64, pdf.base64);
  assert.ok(bytes(now.pdf).toString('latin1').includes(drawn('Storniert')));
});

test('an invoice issued without a payment part gets none from the cancellation', () => {
  const b = book({ qrIban: null });
  const id = issued(b);
  assert.equal(sheet(b, id).paymentPart, false);
  cancel(b, id);
  const s = sheet(b, id);
  assert.deepEqual([s.paymentPart, s.cancelled, ops(s, 'watermark')[0].text], [false, true, 'Storniert']);
});

test('the mail preview shows no mail for a cancelled invoice, and names why', () => {
  const b = book();
  const id = issued(b);
  assert.equal(call(b, 'dispatch_preview', { documentKind: 'invoice', documentId: id }).messages.length, 1);
  cancel(b, id);
  const p = call(b, 'dispatch_preview', { documentKind: 'invoice', documentId: id });
  assert.deepEqual([p.ok, p.messages, p.refused], [true, [], 'document_cancelled']);
});

test('the customer portal lists the cancelled invoice without a reference to pay it by', () => {
  const b = book();
  const id = issued(b);
  const grant = createGrant(b.ctx, { contactId: 'ct_1', scopes: [{ kind: 'invoice', id }], expiresAt: '2027-01-31', idempotencyKey: 'g1' });
  assert.equal(grant.ok, true, JSON.stringify(grant));
  assert.equal(sendGrant(b.ctx, { grantId: grant.grantId ?? grant.grant.id, confirmed: true }).ok, true);
  const seen = () => {
    const r = resolveToken(b.deps, { token: grant.tokenOnce });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.invoices[0];
  };
  assert.match(seen().qrReference, /^\d{27}$/);
  cancel(b, id);
  assert.deepEqual([seen().status, seen().qrReference], ['cancelled', null]);
});

test('a cancelled Gutschrift says the word too', () => {
  const b = book({ lang: 'fr-CH' });
  const id = issued(b);
  const note = createCreditNote(b.ctx, { fromInvoiceId: id, mode: 'full', idempotencyKey: 'cn1' });
  assert.equal(note.ok, true, JSON.stringify(note));
  const cn = note.document.id;
  assert.equal(issueCreditNote(b.ctx, { creditNoteId: cn, idempotencyKey: 'cn1i' }).ok, true);
  const before = read(b, cn, ['pdf']).pdf;
  cancel(b, cn);
  const s = sheet(b, cn);
  assert.deepEqual([s.cancelled, s.qrUnavailable, ops(s, 'watermark')[0].text], [true, null, 'Annulée']);
  const now = read(b, cn, ['pdf', 'pdf_as_issued']);
  assert.ok(bytes(now.pdf).toString('latin1').includes(drawn('Annulée')));
  assert.equal(now.pdfAsIssued.base64, before.base64);
});

test('the two drawings from before the sheet say it as well, without the code', () => {
  const b = book({ lang: 'it-CH' });
  const id = issued(b);
  const row = snapshotRow(b, id);
  // A version 1 snapshot, drawn from the object alone.
  const v1 = { ...JSON.parse(row.payload_json), snapshotVersion: 1, sheet: undefined };
  const template = { ...v1.template, locale: 'it-CH' };
  const text = (cancelled) => Buffer.from(renderIssuedPdf(v1, row.qr_payload, template, cancelled).base64, 'base64').toString('latin1');
  assert.ok(text(false).includes('SwissQR:') && !text(false).includes('Annullata'));
  assert.ok(!text(true).includes('SwissQR:') && text(true).includes(drawn('Annullata')));
  // One without a snapshot at all (issued before the freeze).
  b.store.db.exec('DROP TRIGGER document_snapshot_no_delete');
  b.store.db.prepare('DELETE FROM document_snapshot WHERE document_id = ?').run(id);
  assert.equal(read(b, id, ['pdf']).pdf.hasQrBill, true);
  const live = read(b, id, ['pdf']).pdf.base64;
  cancel(b, id);
  const now = read(b, id, ['qr', 'pdf', 'pdf_as_issued']);
  assert.equal(now.qr.error, 'document_cancelled');
  assert.equal(now.pdf.hasQrBill, false);
  assert.ok(bytes(now.pdf).toString('latin1').includes(drawn('Storniert')), 'no template: this drawing speaks German');
  assert.equal(now.pdfAsIssued.base64, live);
  const s = sheet(b, id);
  assert.deepEqual([s.source, s.cancelled, s.paymentPart], ['stored_drawing', true, false]);
});
