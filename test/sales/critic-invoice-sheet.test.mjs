// Critic of unit 1b, the invoice sheet (docs/critics/invoice-sheet.md). Non-author probes on dist/. A finding stands as
// `todo` until it is repaired (all six repaired on 22.12.2026); the others hold what the critic measured. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { upsertTaxCode } from '../../dist/core/vat/taxCodes.js';
import { createCreditNote, createDocument, issueCreditNote, issueInvoice, renderCreditNotePdf, renderInvoicePdf } from '../../dist/core/sales/index.js';
import { documentSheet } from '../../dist/core/sales/issuedArtifacts.js';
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
const minor = (t) => Math.round(Number(t.replace(/'/g, '')) * 100);
/** Tax per rate as the paper prints it: the value at the right of each `vat:` row. */
const printedTax = (s) => {
  const out = {};
  for (const t of texts(s)) if (t.ref?.field?.startsWith('vat:output:') && /^-?[\d']+\.\d\d$/.test(t.text)) out[t.ref.field.slice(11)] = minor(t.text);
  return out;
};
const bookedTax = (b, documentId) => {
  const { posted_entry_id: entry } = b.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').get(documentId);
  const rate = { UST81: '810', UST26: '260', UST38: '380' };
  const out = {};
  for (const l of b.db.prepare('SELECT tax_code, SUM(tax_amount_minor) AS t FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL GROUP BY tax_code').all(entry)) out[rate[l.tax_code]] = Math.abs(l.t);
  return out;
};

test('F1: a Gutschrift prints per rate the tax that is booked per rate', () => {
  const b = book();
  const id = draft(b, [line('Tisch', { quantityMilli: 3000 }), line('Heft', { quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST26' })]);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  for (const k of [1, 2, 3]) {
    const c = ok(createCreditNote(b.ctx, { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2, quantityMilli: 1000 }], idempotencyKey: `c${k}` })).document.id;
    ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: `i${k}` }));
    assert.deepEqual(printedTax(sheet(b, c)), bookedTax(b, c), `credit ${k}`);
  }
});

test('F2: the name of a subtotal is printed whole', () => {
  const b = book();
  const id = draft(b, [line()]);
  const label = 'Zwischensumme der Arbeiten im Erdgeschoss, im Obergeschoss und im Dachgeschoss mit Material, Fahrt und Entsorgung nach Offerte O-2026-0007';
  const part = insertDocumentPart(b.ctx, id, { kind: 'subtotal', afterLineId: b.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(id).id, label });
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const said = texts(sheet(b, id)).filter((t) => t.ref?.id === part && t.ref.field === undefined).map((t) => t.text).join(' ');
  assert.equal(said, label);
});

for (const [name, age] of [
  ['a version 1 snapshot', (db) => {
    const v = JSON.parse(db.prepare('SELECT payload_json FROM document_snapshot').get().payload_json);
    v.snapshotVersion = 1;
    delete v.sheet;
    for (const l of v.lines) for (const k of ['id', 'unit', 'itemNumber', 'vatKind']) delete l[k];
    db.prepare('UPDATE document_snapshot SET snapshot_version = 1, payload_json = ?').run(JSON.stringify(v));
  }],
  ['no snapshot', (db) => db.prepare('DELETE FROM document_snapshot').run()],
]) {
  test(`F3: an issued Gutschrift on an invoice with ${name} never changes`, () => {
    const b = book();
    const id = draft(b, [line('Montage', { itemId: 'it_1', quantityMilli: 3500 })]);
    ok(issueInvoice(b.ctx, { invoiceId: id }));
    for (const t of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'document_snapshot%'").all()) b.db.exec(`DROP TRIGGER ${t.name}`);
    age(b.db);
    const c = ok(createCreditNote(b.ctx, { fromInvoiceId: id, idempotencyKey: 'c' })).document.id;
    ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: 'i' }));
    const paper = () => ok(renderCreditNotePdf(b.ctx, c)).pdf.base64;
    const issued = paper();
    const moved = [];
    for (const [what, sql] of [
      ['unit of the article', "UPDATE item SET unit = 'Tag'"],
      ['language of the customer', "UPDATE contact SET lang = 'fr-CH'"],
      ['name of the customer', "UPDATE contact SET name = 'Neue AG'"],
      ['company', "UPDATE workspace SET creditor_name = 'Neue GmbH', mwst_no = NULL"],
    ]) {
      const before = paper();
      b.db.prepare(sql).run();
      if (paper() !== before) moved.push(what);
    }
    assert.deepEqual(moved, []);
    assert.equal(paper(), issued);
  });
}

test('F4: a draft Gutschrift that copied a text can be discarded', () => {
  const b = book();
  const id = draft(b, [line()]);
  insertDocumentPart(b.ctx, id, { kind: 'text', place: 'foot', body: 'Zwei Jahre Garantie.' });
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const c = ok(createCreditNote(b.ctx, { fromInvoiceId: id, idempotencyKey: 'c' })).document.id;
  ok(getAction('transition_document').run(b.deps, { workspaceId: b.workspaceId, documentId: c, to: 'cancelled', idempotencyKey: 'x' }));
});

test('F5: a zero rate that is not Art. 23 does not claim Art. 23', () => {
  const b = book();
  ok(upsertTaxCode(b.ctx, { code: 'MELD', kind: 'zero', rateBp: 0, formLine: '225', label: 'Meldeverfahren (Art. 38)' }));
  const id = draft(b, [line('Betriebsteil Werkstatt', { taxCode: 'MELD' })]);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  assert.doesNotMatch(texts(sheet(b, id)).map((t) => t.text).join(' '), /Art\. 23/);
});

test('held: six codes in two eras over 60 lines, the printed base and tax per rate are the booked ones', () => {
  const b = book();
  // Nine rates make the Swico text too long for the code (an older limit, see the report), so the preflight is let through.
  b.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_payment_part', '\"allow\"', ?, 'user_1')").run(b.workspaceId, AT);
  const codes = ['UST81', 'UST26', 'UST38', 'EXPORT0', 'AUSLAND0', 'AUSGENOMMEN'];
  const id = draft(b, Array.from({ length: 60 }, (_, i) => line(`Pos ${i}`, { quantityMilli: 1333, unitPriceMinor: 12345 + 7 * i, taxCode: codes[i % 6], ...(i % 11 ? {} : { supplyDate: '2023-11-05' }) })));
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const s = sheet(b, id);
  const doc = b.db.prepare('SELECT * FROM document WHERE id = ?').get(id);
  const totals = texts(s).filter((t) => t.ref?.kind === 'totals').map((t) => t.text);
  const bases = totals.filter((t) => / auf /.test(t)).map((t) => minor(t.split(' auf ')[1]));
  assert.equal(bases.length, 9);
  assert.equal(bases.reduce((n, v) => n + v, 0), doc.subtotal_minor);
  assert.equal(Object.values(printedTax(s)).reduce((n, v) => n + v, 0), doc.tax_minor);
  assert.equal(texts(s).filter((t) => t.ref?.field === 'amount').reduce((n, t) => n + minor(t.text), 0), doc.subtotal_minor);
  const booked = b.db.prepare("SELECT SUM(credit_minor) AS c FROM journal_line j JOIN account a ON a.id = j.account_id WHERE j.entry_id = ? AND a.number = '2200'").get(doc.posted_entry_id).c;
  assert.equal(booked, doc.tax_minor);
});

test('held: a failure while drawing, storing or freezing leaves the draft as it was and burns no number', () => {
  const b = book();
  const id = draft(b, [line()]);
  b.db.prepare("UPDATE contact SET address_country = 'DE'").run();
  const state = () => JSON.stringify([b.db.prepare('SELECT status, number, tax_minor, posted_entry_id FROM document').all(), ...['journal_entry', 'document_snapshot', 'stored_file'].map((t) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n)]);
  const before = state();
  const real = Intl.DisplayNames;
  Intl.DisplayNames = function broken() { throw new Error('drawing failed'); };
  try { assert.throws(() => issueInvoice(b.ctx, { invoiceId: id }), /drawing failed/); } finally { Intl.DisplayNames = real; }
  assert.equal(state(), before);
  for (const t of ['stored_file', 'document_snapshot']) {
    b.db.exec(`CREATE TEMP TRIGGER boom BEFORE INSERT ON ${t} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    assert.throws(() => issueInvoice(b.ctx, { invoiceId: id }), /boom/);
    b.db.exec('DROP TRIGGER boom');
    assert.equal(state(), before, t);
  }
  assert.equal(ok(issueInvoice(b.ctx, { invoiceId: id })).document.number, 'R-2026-0001');
});

test('held: names with parentheses, backslashes and PDF operators stay text, control characters go', () => {
  const b = book();
  b.db.prepare("UPDATE contact SET name = ?").run('Bau (AG) \\ ) Tj /F1 99 Tf (X');
  const id = draft(b, [line('Schraube (M8) \\) Tj ET\u0000\u0007 Ende')]);
  ok(issueInvoice(b.ctx, { invoiceId: id }));
  const pdf = Buffer.from(ok(renderInvoicePdf(b.ctx, id)).pdf.base64, 'base64').toString('latin1');
  assert.ok(pdf.includes('(Bau \\(AG\\) \\\\ \\) Tj /F1 99 Tf \\(X) Tj'));
  assert.ok(pdf.includes('(Schraube \\(M8\\) \\\\\\) Tj ET Ende) Tj'));
});
