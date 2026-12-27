// A13 US-A13.6 and A11 US-A11.7: what an issue freezes and what it says. A Gutschrift is frozen like an invoice, whoever
// issues it; the reason of a rate without tax is the code's own; an issue answers what the paper lacks; a billing text that
// does not fit leaves the payment part alone. All data invented; published sample IBAN only.
// Art. 23 and Art. 38 MWSTG: https://www.fedlex.admin.ch/eli/cc/2009/615/de#art_23 and #art_38; the note on the invoice:
// Art. 103 MWSTV, https://www.fedlex.admin.ch/eli/cc/2009/828/de#art_103
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { upsertTaxCode } from '../../dist/core/vat/taxCodes.js';
import { createCreditNote, createDocument, issueCreditNote, issueInvoice, renderCreditNotePdf } from '../../dist/core/sales/index.js';
import { buildMinimalPdf } from '../../dist/core/sales/invoice.js';
import { documentSheet, renderIssuedPdf } from '../../dist/core/sales/issuedArtifacts.js';
import { insertDocumentPart, readDocumentParts } from '../../dist/core/sales/documentParts.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-22T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book({ mwst = 'CHE-123.456.788 MWST' } = {}) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const { db } = store;
  seedTaxCodes(ctx);
  db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = ?, posting_auto_issue = 1 WHERE id = ?").run(mwst, workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  db.prepare(
    `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
     VALUES ('ct_1', ?, 'customer', 'Müller & Söhne AG', 'Musterstrasse', '5', '8000', 'Zürich', 'CH', 'CHF', 30, 'de-CH', ?)`,
  ).run(workspaceId, AT);
  db.prepare("INSERT INTO item (id, workspace_id, name, unit, created_at) VALUES ('it_1', ?, 'Montage', 'Std', ?)").run(workspaceId, AT);
  const set = (key, value) => db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(workspaceId, key, JSON.stringify(value), AT, 'user_1');
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  return { ctx, db, deps, workspaceId, set, run };
}
const LINES = [
  { itemId: 'it_1', description: 'Montage', quantityMilli: 3500, unitPriceMinor: 12000, taxCode: 'UST81' },
  { description: 'Fachbuch', quantityMilli: 2000, unitPriceMinor: 3900, taxCode: 'UST26' },
  { description: 'Entsorgung', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
];
const draft = (b, lines = LINES) => ok(createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines })).document.id;
const issued = (b, lines) => {
  const id = draft(b, lines);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  return id;
};
let keys = 0;
const credit = (b, invoiceId, input = {}) => ok(createCreditNote(b.ctx, { fromInvoiceId: invoiceId, ...input, idempotencyKey: `c${(keys += 1)}` })).document.id;
const sheet = (b, documentId) => ok(documentSheet(b.ctx, { documentId }));
const texts = (s) => s.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text');
const said = (s, kind) => texts(s).filter((t) => kind === undefined || t.ref?.kind === kind).map((t) => t.text).join(' ');
const slip = (s) => s.pages.at(-1).ops.find((o) => o.op === 'payment_part');
const paper = (b, id) => ok(renderCreditNotePdf(b.ctx, id)).pdf;
const count = (b, table) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('a Gutschrift freezes its snapshot and its PDF at its issue: nothing later changes it, a replay writes nothing', () => {
  const b = book();
  const inv = issued(b);
  const c = credit(b, inv);
  b.db.prepare("UPDATE document SET intro = 'Guten Tag', outro = 'Freundliche Grüsse' WHERE id = ?").run(c);
  ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'once' }));
  const row = b.db.prepare('SELECT * FROM document_snapshot WHERE document_id = ?').get(c);
  const snap = JSON.parse(row.payload_json);
  assert.deepEqual([snap.type, snap.snapshotVersion, snap.head.number, snap.creditedNumber, snap.bank], ['credit_note', 2, 'G-2026-0001', 'R-2026-0001', null]);
  assert.deepEqual([row.qr_payload, row.qr_reference, row.qrr_reference, row.scor_reference], [null, null, null, null], 'no payment is ever booked against it');
  const file = b.db.prepare('SELECT filename, title, entity_id, sha256, retention_statutory_until FROM stored_file WHERE id = ?').get(row.stored_file_id);
  assert.deepEqual([file.filename, file.title, file.entity_id, file.sha256], ['Gutschrift-G-2026-0001.pdf', 'Gutschrift G-2026-0001', c, row.pdf_sha256]);
  assert.notEqual(file.retention_statutory_until, null, 'the ten years of OR 958f');
  const before = { pdf: paper(b, c), sheet: JSON.stringify(sheet(b, c)) };
  assert.equal(before.pdf.stored, true);
  assert.equal(renderIssuedPdf(snap, null, snap.template).base64, before.pdf.base64, 'a drawing from the snapshot is the stored file');
  const counts = () => ['document_snapshot', 'stored_file', 'journal_entry'].map((t) => count(b, t));
  const n = counts();
  ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'once' }));
  assert.equal(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'twice' }).ok, false);
  assert.deepEqual(counts(), n);
  b.db.exec("UPDATE contact SET name = 'Neue AG', lang = 'fr-CH', address_city = 'Genf'; UPDATE item SET unit = 'Tag'; UPDATE workspace SET creditor_name = 'Neue GmbH', mwst_no = NULL; UPDATE tax_code SET label = 'Anders'; UPDATE document SET intro = 'Anders'");
  assert.equal(paper(b, c).base64, before.pdf.base64);
  assert.equal(JSON.stringify(sheet(b, c)), before.sheet);
});

test('every way to issue a Gutschrift freezes it: transition_document, issue_credit_note, without an archived PDF too', () => {
  for (const [verb, input] of [['transition_document', (c) => ({ documentId: c, to: 'issued' })], ['issue_credit_note', (c) => ({ creditNoteId: c })]]) {
    const b = book();
    b.set('documents.archive_pdf', false);
    const c = credit(b, issued(b), { mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }] });
    const r = ok(b.run(verb, { ...input(c), idempotencyKey: 'v' }));
    assert.equal(r.document.number, 'G-2026-0001');
    assert.equal(b.db.prepare('SELECT stored_file_id AS f FROM document_snapshot WHERE document_id = ?').get(c).f, null);
    const before = paper(b, c).base64;
    b.db.exec("UPDATE contact SET name = 'Neue AG'; UPDATE item SET unit = 'Tag'");
    assert.equal(paper(b, c).base64, before, verb);
  }
});

test('a failed drawing, file or snapshot leaves the draft of a Gutschrift as it was, its number unused', () => {
  const b = book();
  const c = credit(b, issued(b));
  const state = () => JSON.stringify([b.db.prepare('SELECT status, number, tax_minor, posted_entry_id FROM document WHERE id = ?').get(c), ...['journal_entry', 'document_snapshot', 'stored_file'].map((t) => count(b, t))]);
  const before = state();
  for (const t of ['stored_file', 'document_snapshot']) {
    b.db.exec(`CREATE TEMP TRIGGER boom BEFORE INSERT ON ${t} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    assert.throws(() => issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: `k-${t}` }), /boom/);
    b.db.exec('DROP TRIGGER boom');
    assert.equal(state(), before, t);
  }
  assert.equal(ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'last' })).document.number, 'G-2026-0001');
});

test('a Gutschrift issued before it had a snapshot keeps the drawing it had, byte for byte', () => {
  const b = book();
  const c = credit(b, issued(b));
  ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'i' }));
  for (const t of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'document_snapshot%'").all()) b.db.exec(`DROP TRIGGER ${t.name}`);
  b.db.prepare('DELETE FROM document_snapshot WHERE document_id = ?').run(c);
  const text = ['Gutschrift G-2026-0001', 'Zu Rechnung R-2026-0001', 'Betrag: CHF 588.10'].map((l, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${l}) Tj ET`).join('\n');
  assert.equal(Buffer.from(paper(b, c).base64, 'base64').toString('latin1'), buildMinimalPdf(text, null));
  assert.deepEqual([sheet(b, c).source, sheet(b, c).pages], ['stored_drawing', []]);
});

test('after the erasure of the customer: the frozen Gutschrift is for a person with export alone, get_document masks every word', () => {
  const b = book();
  const inv = draft(b);
  const line = b.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').get(inv).id;
  insertDocumentPart(b.ctx, inv, { kind: 'text', afterLineId: line, body: 'Schlüssel bei Frau Keller.' });
  b.db.prepare("UPDATE document SET intro = 'Guten Tag Frau Keller', outro = 'Gruss an Keller', title = 'Küche Keller', customer_reference = 'Keller 4711' WHERE id = ?").run(inv);
  ok(issueInvoice(b.ctx, { invoiceId: inv }));
  const c = credit(b, inv);
  ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'i' }));
  b.db.exec("UPDATE contact SET name = 'Anonymisiert', email = NULL, address_street = NULL, address_city = NULL, address_zip = NULL");
  const { snapshot } = ok(b.run('get_document', { documentId: inv }));
  assert.doesNotMatch(JSON.stringify([snapshot.debtor, snapshot.sheet]), /Keller|Müller/);
  assert.equal(snapshot.sheet.parts.length, 1, 'the place of the text stays');
  assert.equal(ok(renderCreditNotePdf(b.ctx, c)).pdf.stored, true, 'the owner may export the record');
  const agent = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'agent', clock: b.deps.clock, ids: b.deps.ids });
  for (const r of [renderCreditNotePdf(agent, c), documentSheet(agent, { documentId: c })]) assert.deepEqual([r.ok, r.error, r.reason], [false, 'permission_denied', 'contact_erased']);
});

test('the reason of a rate without tax is the code of the company, Art. 23 only for the export', () => {
  const b = book();
  for (const [code, kind, formLine, label] of [['MELD', 'zero', '225', 'Meldeverfahren (Art. 38 MWSTG)'], ['DIPL', 'zero', '220', 'Von der Steuer befreit (Art. 107 MWSTG)'], ['DIV', 'zero', '280', 'Nicht steuerbar'], ['BILD', 'exempt', '230', 'Bildung (Art. 21 Abs. 2 Ziff. 11 MWSTG)']]) {
    ok(upsertTaxCode(b.ctx, { code, kind, rateBp: 0, formLine, label }));
    const id = draft(b, [{ description: 'Leistung', unitPriceMinor: 10000, taxCode: code }]);
    assert.ok(said(sheet(b, id), 'totals').includes(`${label} 0.00`), said(sheet(b, id), 'totals'));
    assert.doesNotMatch(said(sheet(b, id)), /Art\. 23/);
    ok(issueInvoice(b.ctx, { invoiceId: id }));
    b.db.prepare("UPDATE tax_code SET label = 'Umbenannt' WHERE code = ?").run(code);
    assert.ok(said(sheet(b, id), 'totals').includes(`${label} 0.00`), 'frozen at issue');
  }
  assert.match(said(sheet(b, draft(b, [{ description: 'Export', unitPriceMinor: 10000, taxCode: 'EXPORT0' }])), 'totals'), /Steuerbefreit \(Art\. 23 MWSTG\) 0\.00/);
});

test('crediting one line takes the texts and the subtotal of the block it stands in, and leaves the other blocks behind', () => {
  const b = book();
  const inv = draft(b);
  const ids = b.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(inv).map((r) => r.id);
  const p = (x) => insertDocumentPart(b.ctx, inv, x);
  p({ kind: 'group', afterLineId: null, label: 'Montage' });
  p({ kind: 'text', afterLineId: ids[0], body: 'Zur Montage.' });
  p({ kind: 'group', afterLineId: ids[0], label: 'Weiteres', seq: 2 });
  p({ kind: 'text', afterLineId: ids[1], body: 'Alles ab Lager.' });
  p({ kind: 'text', afterLineId: ids[1], bound: true, body: 'Auflage 2026.', seq: 2 });
  p({ kind: 'subtotal', afterLineId: ids[2], label: 'Summe Weiteres' });
  ok(issueInvoice(b.ctx, { invoiceId: inv }));
  const of = (position) => readDocumentParts(b.ctx, credit(b, inv, { mode: 'partial', lines: [{ position }] })).map((x) => x.body ?? x.label);
  assert.deepEqual(of(3), ['Weiteres', 'Alles ab Lager.', 'Summe Weiteres'], 'its own head and the text above it, not the text of line 2');
  assert.deepEqual(of(1), ['Montage', 'Zur Montage.']);
});

test('a Gutschrift of an invoice whose source heads did not print has none either', () => {
  const b = book();
  const inv = draft(b);
  insertDocumentPart(b.ctx, inv, { kind: 'group', afterLineId: null, label: 'Auftrag A-2026-0014', sourceKind: 'order', sourceId: 'so_1' });
  ok(issueInvoice(b.ctx, { invoiceId: inv }));
  for (const t of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'document_snapshot%'").all()) b.db.exec(`DROP TRIGGER ${t.name}`);
  b.db.prepare("UPDATE document_snapshot SET payload_json = json_set(payload_json, '$.sheet.sourceHeads', json('false'))").run();
  assert.deepEqual(readDocumentParts(b.ctx, credit(b, inv)), []);
});

test('«unvollständig» stands only where something is missing: a letter the code does not know is named as such', () => {
  const b = book();
  b.set('invoices.issue_without_payment_part', 'allow');
  const note = (sql) => {
    b.db.exec(sql);
    const id = draft(b);
    const before = said(sheet(b, id), 'payment_note');
    ok(issueInvoice(b.ctx, { invoiceId: id }));
    assert.equal(said(sheet(b, id), 'payment_note'), before, 'draft and issued say the same');
    return before;
  };
  assert.equal(note("UPDATE contact SET name = 'Παπαδόπουλος ΑΕ'"), 'Kein Zahlteil: ein Zeichen im Namen oder in der Adresse ist im QR-Code nicht erlaubt');
  assert.equal(note(`UPDATE contact SET name = '${'A'.repeat(71)}'`), 'Kein Zahlteil: der Name oder die Adresse ist zu lang für den QR-Code');
  assert.equal(note("UPDATE contact SET name = 'Müller & Söhne AG', address_city = ''"), 'Kein Zahlteil: Kundenadresse unvollständig');
});

test('an issue answers the warnings of the paper, the list document_sheet answers', () => {
  const b = book({ mwst: null });
  const id = draft(b, [{ description: 'Tisch \u{1f600}', unitPriceMinor: 10000, taxCode: 'UST81' }]);
  const r = ok(b.run('issue_invoice', { invoiceId: id, idempotencyKey: 'i' }));
  assert.deepEqual(r.warnings, sheet(b, id).warnings);
  assert.deepEqual(r.warnings.map((w) => w.code), ['vat_number_missing', 'characters_not_printable']);
  assert.deepEqual(ok(b.run('issue_invoice', { invoiceId: id, idempotencyKey: 'i' })).warnings, r.warnings, 'a retry repeats them');
  const c = credit(b, id);
  assert.deepEqual(ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'g' })).warnings, sheet(b, c).warnings);
});

test('a draft shows no payment part where its issue refuses one, and says why', () => {
  const b = book();
  const wide = 'ä'.repeat(70);
  setCreditorProfile(b.ctx, { creditorName: wide, address: { street: wide, buildingNo: '12', zip: '8400', town: 'ä'.repeat(35), country: 'CH' }, qrIban: 'CH4431999123000889012' });
  b.db.prepare("UPDATE contact SET name = ?, address_street = ?, address_city = ?, email = 'rechnungen.eingang.buchhaltung@genossenschaft-lausen.example.ch'").run(wide, wide, 'ä'.repeat(35));
  const id = draft(b);
  const s = sheet(b, id);
  assert.deepEqual([s.paymentPart, s.qrUnavailable?.code, said(s, 'payment_note')], [false, 'swiss_qr_payload_too_long', 'Kein Zahlteil: zu viele Angaben für den QR-Code']);
  const refused = issueInvoice(b.ctx, { invoiceId: id });
  assert.deepEqual([refused.ok, refused.error], [false, 'swiss_qr_payload_too_long']);
});

test('invoices.print_billing_info: off keeps the text in the code, on prints it beside, each frozen at its issue', () => {
  const b = book();
  const printed = (id) => slip(sheet(b, id)).texts.map((t) => t.text).join('');
  const payload = (id) => b.db.prepare('SELECT qr_payload FROM document_snapshot WHERE document_id = ?').get(id).qr_payload.split('\r\n');
  const off = issued(b);
  assert.ok(payload(off)[31].startsWith('//S1/'), 'the text is in the code');
  assert.ok(!printed(off).includes('//S1/'));
  b.set('invoices.print_billing_info', 'on');
  const on = issued(b);
  assert.ok(printed(on).replace(/\s/g, '').includes(payload(on)[31].replace(/\s/g, '')), 'printed whole');
  b.set('invoices.print_billing_info', 'off');
  assert.ok(printed(on).includes('//S1/') && !printed(off).includes('//S1/'), 'neither moves when the setting does');
});

test('a billing text over 140 characters is left out, the payment part stays, and draft, issue and sheet say so', () => {
  const b = book();
  const lines = ['UST81', 'UST26', 'UST38', 'EXPORT0'].flatMap((taxCode, i) => [{ description: `Posten ${i}`, unitPriceMinor: 123456789 + i, taxCode }, { description: `Posten ${i} früher`, unitPriceMinor: 98765432 + i, taxCode, supplyDate: '2023-11-05' }]);
  const id = draft(b, lines);
  const s = sheet(b, id);
  assert.deepEqual([s.paymentPart, s.warnings], [true, [{ code: 'billing_info_left_out' }]]);
  const r = ok(issueInvoice(b.ctx, { invoiceId: id }));
  assert.deepEqual(r.warnings, [{ code: 'billing_info_left_out' }]);
  const { qr_payload: payload } = b.db.prepare('SELECT qr_payload FROM document_snapshot WHERE document_id = ?').get(id);
  assert.deepEqual([payload.split('\r\n')[29], payload.includes('//S1/')], ['Rechnung R-2026-0001', false]);
  assert.deepEqual([sheet(b, id).paymentPart, sheet(b, id).warnings], [true, r.warnings]);
});
