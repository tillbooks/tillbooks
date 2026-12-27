// US-A11.10, row tpl-logo (sales error S8): the logo of a template on the sheet and in the PDF. PNG and JPEG, frozen at the
// issue with the template, a file that cannot be drawn named and never in the way of an issue. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { readImage } from '../../dist/core/sales/sheet/image.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-14T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
let n = 0;
const key = () => `l${(n += 1)}`;

// --- Images from scratch ------------------------------------------------------------------------------------
const chunk = (name, body) => {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  const named = Buffer.concat([Buffer.from(name, 'latin1'), body]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([head, named, sum]);
};
/** A PNG of `rows`, each a filter byte and its bytes. */
const png = ({ width, height, depth = 8, type, rows, extra = [], interlace = 0 }) => {
  const h = Buffer.alloc(13);
  h.writeUInt32BE(width, 0);
  h.writeUInt32BE(height, 4);
  h.set([depth, type, 0, 0, interlace], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', h), ...extra, chunk('IDAT', deflateSync(Buffer.from(rows.flat()))), chunk('IEND', Buffer.alloc(0))]);
};
const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), Buffer.from(body)]);
const jpeg = ({ width, height, parts = 3, sof = 0xc0, adobe = false }) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...(adobe ? [segment(0xee, [...Buffer.from('Adobe'), 0, 100, 0, 0, 0, 0, 2])] : []),
    segment(sof, [8, height >> 8, height & 255, width >> 8, width & 255, parts, ...Array.from({ length: parts }, (_, i) => [i + 1, 0x11, 0]).flat()]),
    segment(0xda, [1, 1, 0, 0, 63, 0]),
    Buffer.from([1, 2, 3, 0xff, 0xd9]),
  ]);
/** 40 x 10, half of it see-through. */
const LOGO = png({ width: 40, height: 10, type: 6, rows: Array.from({ length: 10 }, () => [0, ...Array.from({ length: 40 }, (_, x) => [200, 30, 40, x < 20 ? 255 : 0]).flat()]) });
const color = (image) => [...inflateSync(image.data)];

test('a PNG is read in every kind of colour, with its row filters and its opacity', () => {
  // Sub, Up, Average and Paeth over the same grey values.
  const rows = [[1, 10, 10, 10], [2, 5, 5, 5], [3, 8, 0, 0], [4, 1, 1, 1]];
  const grey = readImage(png({ width: 3, height: 4, type: 0, rows }));
  assert.deepEqual([grey.width, grey.height, grey.colorSpace, grey.mask], [3, 4, 'DeviceGray', null]);
  assert.deepEqual(color(grey), [10, 20, 30, 15, 25, 35, 15, 20, 27, 16, 21, 28]);
  // Paeth takes the byte above, the one above to the left, and the one to the left.
  assert.deepEqual(color(readImage(png({ width: 3, height: 2, type: 0, rows: [[0, 50, 40, 40], [4, 10, 1, 1]] }))), [50, 40, 40, 60, 51, 52]);
  // A palette in 2 bit with one see-through entry.
  const palette = readImage(png({ width: 3, height: 1, depth: 2, type: 3, extra: [chunk('PLTE', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), chunk('tRNS', Buffer.from([255, 0]))], rows: [[0, 0b00011000]] }));
  assert.deepEqual([color(palette), [...inflateSync(palette.mask)]], [[1, 2, 3, 4, 5, 6, 7, 8, 9], [255, 0, 255]]);
  // 16 bit with opacity, and the one colour a file names as see-through.
  const deep = readImage(png({ width: 1, height: 1, depth: 16, type: 4, rows: [[0, 0xff, 0xff, 0x80, 0x80]] }));
  assert.deepEqual([color(deep), [...inflateSync(deep.mask)]], [[255], [128]]);
  const keyed = readImage(png({ width: 2, height: 1, type: 2, extra: [chunk('tRNS', Buffer.from([0, 9, 0, 9, 0, 9]))], rows: [[0, 9, 9, 9, 1, 1, 1]] }));
  assert.deepEqual([...inflateSync(keyed.mask)], [0, 255]);
});

test('a JPEG is taken as it is; an Adobe CMYK one is told to be inverted', () => {
  const bytes = jpeg({ width: 300, height: 70 });
  const image = readImage(bytes);
  assert.deepEqual([image.width, image.height, image.colorSpace, image.filter, image.inverted], [300, 70, 'DeviceRGB', 'DCTDecode', false]);
  assert.ok(image.data.equals(bytes));
  assert.deepEqual([readImage(jpeg({ width: 1, height: 1, parts: 1 })).colorSpace, readImage(jpeg({ width: 1, height: 1, sof: 0xc2 })).colorSpace], ['DeviceGray', 'DeviceRGB']);
  assert.deepEqual([readImage(jpeg({ width: 1, height: 1, parts: 4, adobe: true })).inverted, readImage(jpeg({ width: 1, height: 1, parts: 4 })).inverted], [true, false]);
});

test('what cannot be drawn says why, and nothing throws', () => {
  const problem = (b) => readImage(b).problem;
  assert.equal(problem(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'not_png_or_jpeg');
  assert.equal(problem(Buffer.alloc(0)), 'not_png_or_jpeg');
  assert.equal(problem(png({ width: 1, height: 1, type: 0, interlace: 1, rows: [[0, 1]] })), 'variant_not_supported');
  assert.equal(problem(jpeg({ width: 1, height: 1, sof: 0xc3 })), 'variant_not_supported');
  assert.equal(problem(png({ width: 60000, height: 60000, type: 0, rows: [[0, 1]] })), 'too_large');
  assert.equal(problem(png({ width: 1, height: 1, type: 0, rows: [Array(5000).fill(0)] })), 'damaged', 'more data than the size says is not unpacked');
  assert.equal(problem(png({ width: 1, height: 1, type: 3, rows: [[0, 0]] })), 'damaged');
  for (let cut = 0; cut < LOGO.length; cut += 1) if (cut < LOGO.length - 12) assert.ok('problem' in readImage(LOGO.subarray(0, cut)), String(cut));
  const j = jpeg({ width: 3, height: 3 });
  for (let cut = 4; cut < j.length; cut += 1) assert.equal(problem(j.subarray(0, cut)), 'damaged', `a JPEG cut at ${cut} would print only its upper part`);
  assert.ok(!('problem' in readImage(Buffer.concat([j, Buffer.from('after the end')]))), 'bytes after the end marker are harmless');
  const thumbnail = Buffer.concat([j.subarray(0, 2), segment(0xe1, [...jpeg({ width: 1, height: 1 })]), j.subarray(2)]);
  assert.ok(!('problem' in readImage(thumbnail)));
  assert.equal(problem(thumbnail.subarray(0, thumbnail.length - 2)), 'damaged', 'the end marker of the thumbnail inside is not the end of the picture');
  const line = png({ width: 1, height: 2000, type: 0, rows: Array.from({ length: 2000 }, () => [0, 1]) });
  assert.equal(problem(line), 'variant_not_supported', 'a line of no width');
});

// --- The paper ----------------------------------------------------------------------------------------------
function book() {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: systemIdGen, actor: 'user_1' };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen });
  const { db } = store;
  seedTaxCodes(ctx);
  db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  db.prepare(
    `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
     VALUES ('ct_1', ?, 'customer', 'Fiktivglas AG', 'Musterstrasse', '5', '9998', 'Beispielen', 'CH', 'CHF', 30, 'de-CH', ?)`,
  ).run(workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  const file = (bytes, mime = 'image/png') => ok(run('files_upload', { filename: 'logo', title: 'Logo', mime, contentBase64: bytes.toString('base64'), idempotencyKey: key() })).file.id;
  const template = (documentKind, logoDocumentId) => {
    const { templateId } = ok(run('create_document_template', { documentKind, name: `Vorlage ${key()}`, ...(logoDocumentId !== undefined ? { logoDocumentId } : {}), idempotencyKey: key() })).template;
    ok(run('set_default_document_template', { documentKind, templateId, idempotencyKey: key() }));
    return templateId;
  };
  const draft = (type = 'invoice') => ok(run('create_document', { type, contactId: 'ct_1', currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: key() })).document.id;
  const issue = (id) => ok(run('issue_invoice', { invoiceId: id, idempotencyKey: key() }));
  const sheet = (id) => ok(run('document_sheet', { documentId: id }));
  const pdf = (id, input = {}) => Buffer.from(ok(run('get_document', { documentId: id, include: ['pdf'], ...input })).pdf.base64, 'base64').toString('latin1');
  return { ctx, db, run, file, template, draft, issue, sheet, pdf };
}
const images = (s) => s.pages.map((p) => p.ops.filter((o) => o.op === 'image'));
const senders = (s) => s.pages[0].ops.filter((o) => o.op === 'text' && o.ref?.kind === 'sender' && o.x < 100);

test('the logo stands above the sender on the draft, on the issued sheet and in the stored file', () => {
  const b = book();
  const plain = b.draft();
  const without = b.sheet(plain);
  assert.deepEqual(images(without), [[]]);
  const fileId = b.file(LOGO);
  b.template('invoice', fileId);
  const id = b.draft();
  const draft = b.sheet(id);
  const [[logo]] = images(draft);
  assert.deepEqual([logo.fileId, logo.x, logo.y], [fileId, 48, 42]);
  assert.ok(Math.abs(logo.width / logo.height - 4) < 1e-9, 'its proportions stay');
  assert.ok(logo.height <= 42.6 && logo.width <= 170.1);
  assert.ok(Math.min(...senders(draft).map((t) => t.y - t.size)) > logo.y + logo.height, 'the name stands below it');
  const recipientOf = (s) => s.pages[0].ops.find((o) => o.ref?.kind === 'recipient');
  assert.deepEqual([recipientOf(draft).x, recipientOf(draft).y], [recipientOf(without).x, recipientOf(without).y], 'the recipient keeps the window');

  const issued = b.issue(id);
  assert.ok(!(issued.warnings ?? []).some((w) => w.code === 'logo_not_drawable'));
  assert.deepEqual(images(b.sheet(id)), [[logo]]);
  const pdf = b.pdf(id);
  assert.match(pdf, /\/XObject << \/Im1 (\d+) 0 R >>/);
  assert.match(pdf, /\/Subtype \/Image \/Width 40 \/Height 10 \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/Filter \/FlateDecode \/SMask \d+ 0 R/);
  assert.match(pdf, /q 170\.079 0 0 42\.52 48 757\.37 cm \/Im1 Do Q/);
  // Every object stands where the table of the file says.
  const at = pdf.slice(pdf.lastIndexOf('xref\n')).split('\n').slice(3).filter((l) => / n $/.test(l)).map((l) => Number(l.slice(0, 10)));
  at.forEach((o, i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj\n`, o), String(i + 1)));
});

test('an issued invoice keeps its logo when the template gets another one, and the file cannot be deleted', () => {
  const b = book();
  const first = b.file(LOGO);
  const templateId = b.template('invoice', first);
  const id = b.draft();
  b.issue(id);
  const second = b.file(jpeg({ width: 300, height: 70 }), 'image/jpeg');
  ok(b.run('update_document_template', { templateId, patch: { logoDocumentId: second }, idempotencyKey: key() }));
  assert.equal(images(b.sheet(id))[0][0].fileId, first);
  const later = b.draft();
  b.issue(later);
  assert.equal(images(b.sheet(later))[0][0].fileId, second);
  assert.match(b.pdf(later), /\/Filter \/DCTDecode/);
  const refused = b.run('files_delete', { fileId: first, confirmed: true, idempotencyKey: key() });
  assert.deepEqual([refused.ok, refused.error, refused.referencedBy.map((r) => r.table)], [false, 'file_in_use', ['document_snapshot', 'document']]);
});

test('the paper with the words changed after the issue keeps the logo, in its file as on its sheet', () => {
  const b = book();
  ok(b.run('settings_set', { key: 'documents.edit_after_issue', value: 'on', idempotencyKey: key() }));
  b.template('invoice', b.file(LOGO));
  const id = b.draft();
  b.issue(id);
  ok(b.run('issued_document_edit', { documentId: id, fields: { title: 'Umbau Lager' }, idempotencyKey: key() }));
  assert.equal(images(ok(b.run('document_sheet', { documentId: id, version: 'current' })))[0].length, 1);
  const current = ok(b.run('get_document', { documentId: id, include: ['pdf_current'] })).pdfCurrent;
  assert.match(Buffer.from(current.base64, 'base64').toString('latin1'), /\/XObject << \/Im1 /);
});

test('a logo that cannot be drawn is named and stops nothing', () => {
  const b = book();
  const fileId = b.file(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml');
  b.template('invoice', fileId);
  const id = b.draft();
  const warning = { code: 'logo_not_drawable', fileId, reason: 'not_png_or_jpeg' };
  assert.deepEqual(b.sheet(id).warnings.filter((w) => w.code === 'logo_not_drawable'), [warning]);
  const issued = b.issue(id);
  assert.deepEqual(issued.warnings.filter((w) => w.code === 'logo_not_drawable'), [warning]);
  assert.deepEqual(images(b.sheet(id)), [[]]);
  assert.doesNotMatch(b.pdf(id), /\/XObject/);
});

test('a quote and a credit note draw the logo of their own template; a document without one draws none', () => {
  const b = book();
  // A stored file belongs to one record (E00), so each template has its own.
  const [onQuote, onCredit] = [b.file(LOGO), b.file(LOGO)];
  b.template('quote', onQuote);
  b.template('credit_note', onCredit);
  b.template('invoice');
  const quoteId = ok(b.run('quotes_create', { contactId: 'ct_1', validUntil: '2027-01-31', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' }], idempotencyKey: key() })).document.id;
  ok(b.run('quotes_send', { quoteId, idempotencyKey: key() }));
  assert.equal(images(b.sheet(quoteId))[0][0].fileId, onQuote);
  const invoiceId = b.draft();
  b.issue(invoiceId);
  assert.deepEqual(images(b.sheet(invoiceId)), [[]]);
  const credit = ok(b.run('create_credit_note', { fromInvoiceId: invoiceId, reason: 'Test', idempotencyKey: key() }));
  const creditId = credit.document?.id ?? credit.creditNote?.id;
  ok(b.run('issue_credit_note', { creditNoteId: creditId, idempotencyKey: key() }));
  assert.equal(images(b.sheet(creditId))[0][0].fileId, onCredit);
});

test('a waiting proposal to issue is pinned to the logo', () => {
  const b = book();
  const templateId = b.template('invoice');
  const id = b.draft();
  const digest = () => JSON.stringify(pinFor(b.ctx, 'issue_invoice', { invoiceId: id }));
  const before = digest();
  ok(b.run('update_document_template', { templateId, patch: { logoDocumentId: b.file(LOGO) }, idempotencyKey: key() }));
  assert.notEqual(digest(), before);
});

test('a template without a logo freezes the same content as before', () => {
  const b = book();
  b.template('invoice');
  const id = b.draft();
  b.issue(id);
  const stored = b.db.prepare('SELECT rendered_template_snapshot AS t FROM document WHERE id = ?').get(id).t;
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ['fixedLocale', 'footerI18n', 'languageMode', 'lineItemColumns']);
});
