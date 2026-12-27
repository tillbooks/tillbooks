// The file of a draft (`document_sheet` with include pdf): the page the Studio shows, marked Entwurf, and nothing that can
// be paid or taken for the issued document. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createDocument, issueInvoice } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-22T09:00:00.000Z';
const QR_IBAN = 'CH4431999123000889012';

function book() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: QR_IBAN });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
       VALUES ('ct_1', ?, 'customer', 'Probe Halde AG', 'Musterstrasse', '5', '8000', 'Zürich', 'CH', 'CHF', 30, 'de-CH', ?)`,
    )
    .run(workspaceId, AT);
  return { ctx, store, deps, workspaceId };
}
const make = (b, type, count = 1) => {
  const r = createDocument(b.ctx, { type, contactId: 'ct_1', currency: 'CHF', lines: Array.from({ length: count }, (_, i) => ({ description: `Montage ${i + 1}`, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' })) });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.document.id;
};
const read = (b, documentId, include) => getAction('document_sheet').run(b.deps, { workspaceId: b.workspaceId, documentId, ...(include === undefined ? {} : { include }) });
const rows = (b) =>
  b.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'")
    .all()
    .map(({ name }) => `${name}:${b.store.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n}`);

test('a draft invoice as a file: every page marked, no code, no payload, no full IBAN', () => {
  const b = book();
  const id = make(b, 'invoice', 60);
  const r = read(b, id, ['pdf']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.pdf.draft, true);
  const file = Buffer.from(r.pdf.base64, 'base64').toString('latin1');
  assert.equal(file.length, r.pdf.byteLength);
  assert.match(file, /^%PDF-/);
  assert.ok(r.pages.length > 1, 'more than one page');
  assert.equal(r.pages.every((p) => p.ops.some((o) => o.op === 'watermark')), true);
  assert.equal(file.split('Entwurf').length - 1 >= r.pages.length, true, 'the word stands on every page of the file');
  assert.equal(r.paymentPart, true);
  for (const never of ['SPC', QR_IBAN, QR_IBAN.replace(/(.{4})/g, '$1 ').trim()]) assert.equal(file.includes(never), false, never);
});

test('the same pages with and without the file, and a read writes nothing', () => {
  const b = book();
  const id = make(b, 'invoice');
  const before = rows(b);
  const { pdf, ...rest } = read(b, id, ['pdf']);
  assert.ok(pdf);
  assert.deepEqual(rest, read(b, id));
  assert.equal('pdf' in read(b, id), false);
  assert.deepEqual(rows(b), before);
});

test('a quote has its file; an issued invoice has one, the one of its issue', () => {
  const b = book();
  assert.match(Buffer.from(read(b, make(b, 'quote'), ['pdf']).pdf.base64, 'base64').toString('latin1'), /^%PDF-/);
  const id = make(b, 'invoice');
  assert.equal(issueInvoice(b.ctx, { invoiceId: id }).ok, true);
  const r = read(b, id, ['pdf']);
  assert.equal(r.source, 'snapshot');
  assert.equal(r.pdf.ok, false);
  assert.equal(r.pdf.error.error ?? r.pdf.error, 'not_available');
});

test('another word in include, and a document of another company, are refused', () => {
  const b = book();
  const id = make(b, 'invoice');
  assert.equal(read(b, id, ['qr']).ok, false);
  assert.equal(read(b, id, 'pdf').ok, false);
  const other = createWorkspace(b.deps, { name: 'Fremd GmbH' }).workspaceId;
  assert.equal(getAction('document_sheet').run(b.deps, { workspaceId: other, documentId: id, include: ['pdf'] }).ok, false);
});
