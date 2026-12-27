// The sheet of real documents (A11 US-A11.7, invoice build contract section 3): `document_sheet`, the issued PDF and the
// snapshot it is drawn from. MWSTG Art. 26 Abs. 2, one assertion per letter: SR 641.20,
// https://www.fedlex.admin.ch/eli/cc/2009/615/de#art_26 (read in this repository on 25.11.2026, R04 section 3).
// Payment part: https://www.six-group.com/dam/download/banking-services/standardization/qr-bill/ig-qr-bill-v2.4-en.pdf
// (chapter 3 and annex C, read on 13.12.2026, docs/ux/benchmarks/_research-qr-tool-raw.md). All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import jsQR from 'jsqr';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createCreditNote, createDocument, issueCreditNote, issueInvoice, renderCreditNotePdf, renderInvoicePdf } from '../../dist/core/sales/index.js';
import { documentSheet, renderIssuedPdf } from '../../dist/core/sales/issuedArtifacts.js';
import { insertDocumentPart, readDocumentParts } from '../../dist/core/sales/documentParts.js';
import { slipWords } from '../../dist/core/sales/sheet/words.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';

const AT = '2026-12-22T09:00:00.000Z';
const MM = 72 / 25.4;
const QR_IBAN = 'CH4431999123000889012';

function book({ vat = true, qrIban = QR_IBAN, lang = 'de-CH', name = 'Müller & Söhne AG', country = 'CH' } = {}) {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = ?, posting_auto_issue = 1 WHERE id = ?").run(vat ? 'CHE-123.456.788 MWST' : null, workspaceId);
  store.db.prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_payment_part', '\"allow\"', ?, 'user_1')").run(workspaceId, AT);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, ...(qrIban === null ? {} : { qrIban }) });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
       VALUES ('ct_1', ?, 'customer', ?, 'Musterstrasse', '5', '8000', 'Zürich', ?, 'CHF', 30, ?, ?)`,
    )
    .run(workspaceId, name, country, lang, AT);
  store.db.prepare("INSERT INTO item (id, workspace_id, name, unit, item_sku, created_at) VALUES ('it_1', ?, 'Montage', 'Std', 'M-1', ?)").run(workspaceId, AT);
  return { ctx, store, deps, workspaceId };
}

const LINES = [
  { itemId: 'it_1', description: 'Montage Küche\nmit Anschluss von «Lausen» und Abdeckung', quantityMilli: 3500, unitPriceMinor: 12000, taxCode: 'UST81', supplyDate: '2026-12-18' },
  { description: 'Fachbuch', quantityMilli: 2000, unitPriceMinor: 3900, taxCode: 'UST26' },
];

function draft(b, input = {}) {
  const made = createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines: LINES, ...input });
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = made.document.id;
  const lines = b.store.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((r) => r.id);
  return { id, lines };
}
const sheet = (b, documentId) => {
  const r = documentSheet(b.ctx, { documentId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const issue = (b, invoiceId) => {
  const r = issueInvoice(b.ctx, { invoiceId });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const texts = (s) => s.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text');
const said = (s, kind) => texts(s).filter((t) => kind === undefined || t.ref?.kind === kind).map((t) => t.text).join(' ');
const slip = (s) => s.pages.at(-1).ops.find((o) => o.op === 'payment_part');
const pdfOf = (b, id) => Buffer.from(renderInvoicePdf(b.ctx, id).pdf.base64, 'base64');

/** Read a code out of the ops as a scanner sees it: the drawn modules and the drawn cross, nothing from the payload. */
function scan(code) {
  const px = 6;
  const n = code.modules.length;
  const quiet = 6;
  const side = (n + 2 * quiet) * px;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  const unit = code.size / n;
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const mx = (x + 0.5) / px - quiet;
      const my = (y + 0.5) / px - quiet;
      let dark = code.modules[Math.floor(my)]?.[Math.floor(mx)] === '1';
      const [ax, ay] = [code.x + mx * unit, code.y + my * unit];
      for (const c of code.cross) if (ax >= c.x && ax < c.x + c.width && ay >= c.y && ay < c.y + c.height) dark = c.dark;
      if (dark) data.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  return jsQR(data, side, side)?.data ?? null;
}

test('MWSTG Art. 26 Abs. 2: every letter stands on the issued sheet, and in its PDF', () => {
  const b = book();
  const { id } = draft(b);
  issue(b, id);
  const s = sheet(b, id);
  assert.equal(s.source, 'snapshot');
  // a. name and place of the supplier, and the number under which he is in the register
  assert.match(said(s, 'sender'), /Atelier Feldmann GmbH/);
  assert.match(said(s, 'sender'), /Wiesenweg 12, 8400 Winterthur/);
  assert.match(said(s, 'sender'), /CHE-123\.456\.788 MWST/);
  // b. name and place of the recipient
  assert.equal(said(s, 'recipient'), 'Müller & Söhne AG Musterstrasse 5 8000 Zürich');
  // c. the date of the supply where it is not the invoice date
  assert.match(said(s, 'facts'), /Datum\s+22\.12\.2026/);
  assert.deepEqual(texts(s).filter((t) => t.ref?.field === 'supply').map((t) => t.text), ['Leistung 18.12.2026']);
  // d. kind, subject and extent
  const line = (f) => texts(s).filter((t) => t.ref?.kind === 'line' && t.ref.field === f).map((t) => t.text);
  assert.deepEqual(line('description'), ['Montage Küche', 'mit Anschluss von «Lausen» und Abdeckung', 'Fachbuch']);
  assert.deepEqual([line('quantity'), line('unit')], [['3.5', '2'], ['Std']]);
  // e. the consideration
  assert.deepEqual([line('price'), line('amount')], [['120.00', '39.00'], ['420.00', '78.00']]);
  // f. the rate and the tax amount, per rate with its base
  const totals = said(s, 'totals');
  assert.match(totals, /Netto 498\.00/);
  assert.match(totals, /MWST 8\.1 % auf 420\.00 34\.02/);
  assert.match(totals, /MWST 2\.6 % auf 78\.00 2\.03/);
  assert.match(totals, /Total CHF 534\.05/);
  assert.deepEqual(s.warnings, []);
  const pdf = pdfOf(b, id).toString('latin1');
  for (const t of texts(s)) assert.ok(pdf.includes(`(${t.text.replace(/[\\()]/g, '\\$&')}) Tj`), `«${t.text}» is in the PDF`);
});

test('what the paper lacks is named and never refused: no MWST number, no customer', () => {
  const b = book({ vat: false });
  const codes = (id) => sheet(b, id).warnings.map((w) => w.code);
  assert.deepEqual(codes(draft(b).id), ['vat_number_missing']);
  assert.deepEqual(codes(draft(b, { lines: [{ description: 'Export', unitPriceMinor: 1000, taxCode: 'EXPORT0' }] }).id), []);
  assert.deepEqual(codes(draft(b, { contactId: null, lines: [{ description: 'Export', unitPriceMinor: 1000, taxCode: 'EXPORT0' }] }).id), ['recipient_missing']);
});

test('a line without tax says why: Art. 23, Art. 7 and 8, Art. 21', () => {
  const b = book();
  const of = (taxCode) => said(sheet(b, draft(b, { lines: [{ description: 'Leistung', unitPriceMinor: 10000, taxCode }] }).id), 'totals');
  assert.match(of('EXPORT0'), /Steuerbefreit \(Art\. 23 MWSTG\) 0\.00/);
  assert.match(of('AUSLAND0'), /Leistung im Ausland \(Art\. 7 und 8 MWSTG\) 0\.00/);
  assert.match(of('AUSGENOMMEN'), /Von der Steuer ausgenommen \(Art\. 21 MWSTG\) 0\.00/);
});

test('the payment part: position and size, and an independent reader reads the payload out of the drawn code', () => {
  const b = book();
  const { id } = draft(b);
  issue(b, id);
  const s = sheet(b, id);
  const p = slip(s);
  const near = (a, w, what) => assert.ok(Math.abs(a - w) < 0.01, `${what}: ${a} is not ${w}`);
  near(p.y + p.height, 841.89, 'at the foot of the page');
  near(p.width, 210 * MM, 'width');
  near(p.height, 105 * MM, 'height');
  near(p.code.x, 67 * MM, 'the code, 5 mm from the receipt');
  near(p.code.y - p.y, 17 * MM, 'the code, from the top of the part');
  near(p.code.size, 46 * MM, 'the code, 46 mm');
  const payload = b.store.db.prepare('SELECT qr_payload FROM document_snapshot WHERE document_id = ?').get(id).qr_payload;
  const read = scan(p.code);
  assert.equal(read?.replace(/\r?\n/g, '\n'), payload.replace(/\r?\n/g, '\n'), 'the scanned code is the frozen payload');
  // What is printed is what is scanned.
  const e = payload.split('\r\n');
  const printed = p.texts.map((t) => t.text);
  assert.ok(printed.includes('CH44 3199 9123 0008 8901 2'));
  assert.ok(printed.includes('534.05'));
  assert.equal(printed.filter((t) => t.replace(/ /g, '') === e[28]).length, 2, 'the reference stands on both parts, in groups of five');
  // Sizes: title 11 pt bold, headings 8 and values 10 pt; the receipt 6 and 8 pt.
  const size = (t, left) => p.texts.filter((x) => x.text === t && x.x < 62 * MM === left).map((x) => [x.size, x.bold]);
  assert.deepEqual([size('Empfangsschein', true), size('Zahlteil', false)], [[[11, true]], [[11, true]]]);
  assert.deepEqual([size('Konto / Zahlbar an', true), size('Konto / Zahlbar an', false)], [[[6, true]], [[8, true]]]);
  assert.deepEqual([size('CH44 3199 9123 0008 8901 2', true), size('CH44 3199 9123 0008 8901 2', false)], [[[8, false]], [[10, false]]]);
  // The lines to separate: across the page and between the parts, each with scissors, and the note outside the part.
  assert.equal(p.rules.filter((r) => r.y1 === p.y && r.y2 === p.y && r.x2 - r.x1 > 209 * MM).length, 1);
  assert.equal(p.rules.filter((r) => Math.abs(r.x1 - 62 * MM) < 0.01 && r.x1 === r.x2 && r.y2 - r.y1 > 104 * MM).length, 1);
  assert.equal(p.circles.length, 4);
  const note = texts(s).find((t) => t.text === 'Vor der Einzahlung abzutrennen');
  assert.ok(note.y < p.y, 'the note stands above the line, outside the part');
});

test('the headings of the payment part are the ones of annex C, as the QR tool holds them', () => {
  const source = readFileSync(new URL('../../web/src/data/qr-slip-headings.ts', import.meta.url), 'utf8');
  for (const locale of ['de-CH', 'fr-CH', 'it-CH', 'en']) {
    for (const [key, word] of Object.entries(slipWords(locale))) {
      assert.ok(source.includes(word.replace(/'/g, "\\'")) || source.includes(word), `${locale} ${key}: «${word}»`);
    }
  }
});

test('a draft: Entwurf on every page, the totals its issue will book, and nothing to scan or pay', () => {
  const b = book();
  const { id, lines } = draft(b);
  insertDocumentPart(b.ctx, id, { kind: 'page_break', afterLineId: lines[0] });
  const s = sheet(b, id);
  assert.deepEqual([s.source, s.draft, s.pageCount, s.paymentPart], ['draft', true, 2, true]);
  for (const p of s.pages) assert.equal(p.ops[0].op === 'watermark' && p.ops[0].text, 'Entwurf');
  const p = slip(s);
  assert.equal(p.code.modules, null, 'no code');
  const words = p.texts.map((t) => t.text).join('\n');
  assert.ok(!JSON.stringify(s).includes(QR_IBAN) && !words.includes('8890'), 'the account is masked');
  assert.match(words, /CH44 3199 xxxx xxxx xxxx 2/);
  assert.ok(!words.includes('Referenz'), 'no reference');
  const figures = said(s, 'totals');
  issue(b, id);
  assert.equal(said(sheet(b, id), 'totals'), figures, 'the draft showed what the issue booked');
  assert.equal(Buffer.from(renderInvoicePdf(b.ctx, id).pdf.base64, 'base64').toString('latin1').includes('Entwurf'), false);
});

test('without a payment part the paper says why in words', () => {
  const b = book({ qrIban: null });
  const { id } = draft(b);
  assert.deepEqual([sheet(b, id).paymentPart, said(sheet(b, id), 'payment_note')], [false, 'Kein Zahlteil: IBAN fehlt']);
  const c = book();
  const usd = draft(c, { lines: [{ description: 'Muster', unitPriceMinor: 0, taxCode: 'UST81' }] });
  assert.equal(said(sheet(c, usd.id), 'payment_note'), 'Kein Zahlteil: nichts zu bezahlen');
});

test('an issued invoice never changes: parts, texts, article, customer, company and settings move, the paper stays', () => {
  const b = book();
  const { id, lines } = draft(b);
  const db = b.store.db;
  insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: null, label: 'Auftrag A-2026-0014', sourceKind: 'order', sourceId: 'so_1', sourceRef: 'Ihre Bestellung 4711' });
  const part = insertDocumentPart(b.ctx, id, { kind: 'text', afterLineId: lines[0], body: 'Zwei Jahre Garantie auf die Montage.' });
  insertDocumentPart(b.ctx, id, { kind: 'text', place: 'foot', body: 'Es gelten unsere Bedingungen.', hidden: true });
  db.prepare("UPDATE document SET intro = 'Danke für deinen Auftrag.', outro = 'Freundliche Grüsse' WHERE id = ?").run(id);
  issue(b, id);
  const row = db.prepare('SELECT snapshot_version, payload_json, qr_payload FROM document_snapshot WHERE document_id = ?').get(id);
  assert.equal(row.snapshot_version, 2);
  const before = { sheet: JSON.stringify(sheet(b, id)), pdf: pdfOf(b, id) };
  assert.match(before.sheet, /Zwei Jahre Garantie/);
  assert.match(before.sheet, /Ihre Bestellung 4711/);
  assert.ok(!before.sheet.includes('unsere Bedingungen'), 'a hidden part is not on the paper');
  db.prepare("UPDATE document_part SET body = 'Anderer Text', hidden = 0, label = 'Anders' WHERE document_id = ?").run(id);
  db.prepare('DELETE FROM document_part WHERE id = ?').run(part);
  db.prepare("UPDATE item SET unit = 'Tag', item_sku = 'X' WHERE id = 'it_1'").run();
  db.prepare("UPDATE contact SET name = 'Andere AG', address_city = 'Genf', lang = 'fr-CH' WHERE id = 'ct_1'").run();
  db.prepare("UPDATE workspace SET creditor_name = 'Neue Firma AG', mwst_no = 'CHE-999.999.996 MWST' WHERE id = ?").run(b.workspaceId);
  assert.equal(JSON.stringify(sheet(b, id)), before.sheet, 'the sheet is drawn from the snapshot');
  assert.ok(pdfOf(b, id).equals(before.pdf), 'the stored PDF');
  const drawn = renderIssuedPdf(JSON.parse(row.payload_json), row.qr_payload, JSON.parse(row.payload_json).template);
  assert.ok(Buffer.from(drawn.base64, 'base64').equals(before.pdf), 'a drawing from the snapshot is the stored file, byte for byte');
});

test('a version 1 snapshot keeps its own drawing and answers no pages', () => {
  const b = book();
  const { id } = draft(b);
  issue(b, id);
  const db = b.store.db;
  const row = db.prepare('SELECT payload_json, qr_payload FROM document_snapshot WHERE document_id = ?').get(id);
  const v1 = JSON.parse(row.payload_json);
  v1.snapshotVersion = 1;
  delete v1.sheet;
  const pdf = Buffer.from(renderIssuedPdf(v1, row.qr_payload, v1.template).base64, 'base64').toString('latin1');
  assert.match(pdf, /Betrag: CHF 534\.05/);
  assert.match(pdf, /ohne Zahlteil und Empfangsschein/);
  db.exec('DROP TRIGGER document_snapshot_no_update');
  db.prepare('UPDATE document_snapshot SET snapshot_version = 1, payload_json = ?, stored_file_id = NULL, pdf_sha256 = NULL WHERE document_id = ?').run(JSON.stringify(v1), id);
  const s = sheet(b, id);
  assert.deepEqual([s.source, s.pages, s.paymentPart], ['stored_drawing', [], true]);
  assert.equal(pdfOf(b, id).toString('latin1'), pdf);
});

test('the language of the customer: words, headings and the VAT suffix; a letter WinAnsi lacks is embedded, an unknown one is named', () => {
  for (const [lang, words] of [['fr-CH', ['Facture', 'Échéance', 'Section paiement', 'Récépissé', 'CHE-123.456.788 TVA', 'Page 1 sur 1']], ['it-CH', ['Fattura', 'Sezione pagamento', 'CHE-123.456.788 IVA']], ['en', ['Invoice', 'Payment part', 'Page 1 of 1']]]) {
    const b = book({ lang });
    const { id } = draft(b);
    issue(b, id);
    const s = sheet(b, id);
    const all = [...texts(s), ...slip(s).texts].map((t) => t.text).join('\n');
    for (const w of words) assert.ok(all.includes(w), `${lang}: «${w}»`);
  }
  const plain = book();
  const one = draft(plain);
  issue(plain, one.id);
  assert.ok(!pdfOf(plain, one.id).toString('latin1').includes('FontFile2'), 'nothing is embedded where Helvetica has every letter');
  const b = book({ name: 'Dvořák Möbel', country: 'DE' });
  const { id } = draft(b, { lines: [{ description: 'Tisch ≥ 180 cm \u{1f600}', unitPriceMinor: 10000, taxCode: 'UST81' }] });
  const s = sheet(b, id);
  assert.deepEqual(s.warnings, [{ code: 'characters_not_printable', characters: ['\u{1f600}'] }]);
  assert.match(said(s, 'line'), /Tisch ≥ 180 cm □/);
  assert.match(said(s, 'recipient'), /Dvořák Möbel .*Deutschland/);
});

test('billing.source_head off: the heads of the sources stay off the paper, a group of ones own stays', () => {
  const b = book();
  const { id, lines } = draft(b);
  insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: null, label: 'Auftrag A-2026-0014', sourceKind: 'order', sourceId: 'so_1' });
  insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: lines[0], label: 'Bücher' });
  assert.match(said(sheet(b, id), 'part'), /Auftrag A-2026-0014 420\.00 Bücher 78\.00/);
  issue(b, id);
  const row = b.store.db.prepare('SELECT payload_json, qr_payload FROM document_snapshot WHERE document_id = ?').get(id);
  const snap = JSON.parse(row.payload_json);
  assert.equal(snap.sheet.sourceHeads, true);
  snap.sheet.sourceHeads = false;
  const pdf = Buffer.from(renderIssuedPdf(snap, row.qr_payload, snap.template).base64, 'base64').toString('latin1');
  assert.ok(!pdf.includes('A-2026-0014') && pdf.includes('(B\u00fccher) Tj'));
});

test('a Gutschrift takes the heads and texts of the lines it credits, not those above and below the table, and keeps the parties', () => {
  const b = book();
  const { id, lines } = draft(b);
  const p = (x) => insertDocumentPart(b.ctx, id, x);
  p({ kind: 'group', afterLineId: null, label: 'Auftrag A-2026-0014', sourceKind: 'order', sourceId: 'so_1' });
  p({ kind: 'text', afterLineId: lines[0], bound: true, body: 'Zwei Jahre Garantie.', sourceTextId: 'txt_1', sourceVersion: 3 });
  p({ kind: 'page_break', afterLineId: lines[0], seq: 1 });
  p({ kind: 'text', afterLineId: lines[1], body: 'Zum Buch.' });
  p({ kind: 'text', place: 'foot', body: 'Es gelten unsere Bedingungen.' });
  issue(b, id);
  b.store.db.prepare("UPDATE contact SET name = 'Andere AG' WHERE id = 'ct_1'").run();
  const full = createCreditNote(b.ctx, { fromInvoiceId: id, idempotencyKey: 'g1' });
  assert.equal(full.ok, true, JSON.stringify(full));
  const kept = (d) => readDocumentParts(b.ctx, d).map((x) => [x.kind, x.place, x.body ?? x.label, x.sourceKind]);
  assert.deepEqual(kept(full.document.id), [
    ['group', 'lines', 'Auftrag A-2026-0014', null],
    ['text', 'lines', 'Zwei Jahre Garantie.', null],
    ['text', 'lines', 'Zum Buch.', null],
  ]);
  const part = createCreditNote(b.ctx, { fromInvoiceId: id, mode: 'partial', lines: [{ position: 2 }], idempotencyKey: 'g2' });
  assert.deepEqual(kept(part.document.id).map((x) => x[2]), ['Auftrag A-2026-0014', 'Zum Buch.']);
  assert.equal(issueCreditNote(b.ctx, { creditNoteId: full.document.id, idempotencyKey: 'gi' }).ok, true);
  const s = sheet(b, full.document.id);
  assert.deepEqual([s.source, s.paymentPart, s.warnings], ['snapshot', false, []]);
  assert.match(said(s, 'facts'), /Gutschrift G-2026-0001 Zu Rechnung R-2026-0001/);
  assert.match(said(s, 'recipient'), /Müller & Söhne AG/);
  assert.match(said(s, 'totals'), /MWST 8\.1 % auf 420\.00 34\.02 .*Total CHF 534\.05/);
  const pdf = Buffer.from(renderCreditNotePdf(b.ctx, full.document.id).pdf.base64, 'base64').toString('latin1');
  assert.ok(pdf.includes('(G-2026-0001) Tj') && !pdf.includes('SwissQR'));
});

test('a quote: valid until, no payment part and no word about one, its option outside the total', () => {
  const b = book();
  const made = createDocument(b.ctx, { type: 'quote', contactId: 'ct_1', lines: [{ description: 'Tisch', unitPriceMinor: 100000, taxCode: 'UST81' }, { description: 'Bank', unitPriceMinor: 50000, taxCode: 'UST81', optional: true }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  b.store.db.prepare("UPDATE document SET valid_until = '2027-01-31' WHERE id = ?").run(made.document.id);
  const s = sheet(b, made.document.id);
  assert.match(said(s, 'facts'), /Offerte Entwurf .*Gültig bis\s+31\.01\.2027/);
  assert.match(said(s, 'line'), /Bank \(Option\)/);
  assert.match(said(s, 'totals'), /Netto 1'000\.00 MWST 8\.1 % 81\.00 Total CHF 1'081\.00 Optionen netto 500\.00/);
  // «netto» stands where the options would cost VAT: with options alone too, and not where they cost none. One at 0.00 is named.
  const words = (lines) => said(sheet(b, createDocument(b.ctx, { type: 'quote', contactId: 'ct_1', lines }).document.id), 'totals');
  assert.match(words([{ description: 'Bank', unitPriceMinor: 50000, taxCode: 'UST81', optional: true }]), /Total CHF 0\.00 Optionen netto 500\.00/);
  assert.match(words([{ description: 'Tisch', unitPriceMinor: 100000 }, { description: 'Bank', unitPriceMinor: 0, optional: true }]), /Total CHF 1'000\.00 Optionen 0\.00/);
  assert.deepEqual([s.paymentPart, said(s, 'payment_note')], [false, '']);
});

test('document_sheet is a read of this workspace alone: MCP and REST answer the same, another book reads not_found', () => {
  const b = book();
  const { id } = draft(b);
  const before = b.store.db.prepare('SELECT total_changes() AS n').get().n;
  const mcp = getAction('document_sheet').run(b.deps, { workspaceId: b.workspaceId, documentId: id });
  assert.equal(mcp.ok, true, JSON.stringify(mcp));
  assert.deepEqual(handleRest('document_sheet', { workspaceId: b.workspaceId, documentId: id }, b.deps).body, mcp);
  assert.equal(b.store.db.prepare('SELECT total_changes() AS n').get().n, before, 'nothing is written');
  const other = createWorkspace(b.deps, { name: 'Andere GmbH' }).workspaceId;
  const foreign = documentSheet(makeContext(b.store, { workspaceId: other, actor: 'user_1', clock: b.deps.clock, ids: b.deps.ids }), { documentId: id });
  assert.deepEqual([foreign.ok, foreign.error], [false, 'not_found']);
  // A part of the same id space in another workspace never reaches this sheet.
  b.store.db.prepare("INSERT INTO document_part (id, workspace_id, document_id, kind, place, body, created_at) VALUES ('px', ?, ?, 'text', 'foot', 'Fremder Text', ?)").run(other, id, AT);
  assert.ok(!said(sheet(b, id)).includes('Fremder Text'));
});

test('a masked copy redacts the words of the sheet in the snapshot, and its sheet can still be drawn', () => {
  for (const level of ['structure_synthetic', 'pseudonymize']) {
    const b = book({ country: 'DE' });
    const { id, lines } = draft(b);
    insertDocumentPart(b.ctx, id, { kind: 'group', afterLineId: null, label: 'Auftrag Keller', sourceKind: 'order', sourceId: 'so_1', sourceRef: 'Bestellung Keller' });
    insertDocumentPart(b.ctx, id, { kind: 'text', afterLineId: lines[0], body: 'Schlüssel bei Frau Keller.' });
    b.store.db.prepare("UPDATE document SET intro = 'Guten Tag Frau Keller', outro = 'Gruss an Keller' WHERE id = ?").run(id);
    issue(b, id);
    const db = b.store.db;
    const guards = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all();
    for (const t of guards) db.exec(`DROP TRIGGER "${t.name}"`);
    applySanitization(db, { level, workspaceIds: [b.workspaceId] });
    for (const t of guards) db.exec(t.sql);
    const json = db.prepare('SELECT payload_json FROM document_snapshot WHERE document_id = ?').get(id).payload_json;
    assert.doesNotMatch(json, /Keller/, level);
    const s = sheet(b, id);
    assert.deepEqual([s.source, s.paymentPart, said(s, 'part').length > 0], ['snapshot', false, true], level);
    assert.equal(new Set(texts(s).filter((t) => t.ref?.kind === 'part').map((t) => t.ref.id)).size, 2, `${level}: both parts keep their place`);
  }
});

test('a G05 template prints on the sheet: its footer on the last page, the item number when its column is on, frozen at issue', () => {
  const run = (b, verb, input) => {
    const r = getAction(verb).run(b.deps, { workspaceId: b.workspaceId, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  for (const [columns, sku] of [[[], []], [['sku'], ['Artikelnummer M-1']]]) {
    const b = book();
    const made = run(b, 'create_document_template', { documentKind: 'invoice', name: 'Haus', footerI18n: { 'de-CH': 'Werkstatt offen bis 17 Uhr' }, lineItemColumns: columns, languageMode: 'fixed', fixedLocale: 'de-CH', idempotencyKey: 'tpl' });
    run(b, 'set_default_document_template', { documentKind: 'invoice', templateId: made.template.templateId, idempotencyKey: 'tpl-default' });
    const { id } = draft(b);
    issue(b, id);
    const s = sheet(b, id);
    assert.equal(texts(s).filter((t) => t.text === 'Werkstatt offen bis 17 Uhr').length, 1, 'the footer, once');
    assert.deepEqual(texts(s).filter((t) => t.text.includes('M-1')).map((t) => t.text), sku, `columns ${JSON.stringify(columns)}`);
    run(b, 'update_document_template', { templateId: made.template.templateId, patch: { footerI18n: { 'de-CH': 'Neue Zeiten' } }, idempotencyKey: 'tpl-2' });
    assert.deepEqual(sheet(b, id).pages, s.pages, 'an issued sheet keeps the template it was issued with');
  }
});
