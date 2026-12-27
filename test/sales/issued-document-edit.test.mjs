// @ts-nocheck
/**
 * A10 US-A10.34: a word of an issued invoice or credit note is put right beside what was issued. Synthetic data only.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - the document row, its lines, the entry, the snapshot, the stored PDF and the QR payload are byte for byte the same
 *    after a change, whatever is changed;
 *  - off (the default) writes nothing and every read answers what it answered before;
 *  - the rows are append-only in the database; the same key writes one set of rows; another workspace's document is unknown;
 *  - a field the books or the VAT read is refused by name, also beside an allowed one, and then nothing is written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { book } from './so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { customerReferencesOf, ISSUED_CHANGE_FIELDS } from '../../dist/core/sales/issuedChanges.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const SETTING = 'documents.edit_after_issue';
const rows = (w, table, where = 'workspace_id = ?', ...params) => w.store.db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY rowid`).all(...(params.length === 0 ? [w.workspaceId] : params));
const changes = (w) => rows(w, 'document_issued_change');
const sha = (base64) => createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');

/** A company and a customer in invented towns, so an invoice carries its payment part. */
function company(w) {
  setCreditorProfile(w.ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9990', town: 'Oberlindau', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  w.store.db.prepare("UPDATE contact SET address_street = 'Mühlegasse', address_house_no = '4', address_zip = '9991', address_city = 'Unterlindau', address_country = 'CH' WHERE id = ?").run(w.contactId);
  return w;
}
const on = (w) => (w.must('settings_set', { key: SETTING, value: 'on', idempotencyKey: w.key('set') }), w);
function invoice(w, over = {}) {
  const documentId = w.must('create_document', {
    type: 'invoice',
    contactId: w.contactId,
    lines: [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000, taxCode: 'UST81' }],
    title: 'Umbau Lager',
    reference: 'PO 4711',
    notes: 'Rückfrage offen',
    idempotencyKey: w.key('d'),
    ...over,
  }).document.id;
  w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: w.key('i') });
  return documentId;
}
const edit = (w, documentId, fields, over = {}) => w.run('issued_document_edit', { documentId, fields, idempotencyKey: w.key('e'), ...over });
/** Everything an issue leaves behind, with the bytes of every file. */
const issued = (w, documentId) => ({
  document: rows(w, 'document', 'id = ?', documentId),
  lines: rows(w, 'document_line', 'document_id = ?', documentId),
  snapshot: rows(w, 'document_snapshot', 'document_id = ?', documentId),
  history: rows(w, 'document_status_history', 'document_id = ?', documentId),
  entries: [rows(w, 'journal_entry'), w.store.db.prepare('SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.rowid').all(w.workspaceId)],
  files: rows(w, 'stored_file'),
  pdf: sha(w.must('get_document', { documentId, include: ['pdf'] }).pdf.base64),
  qr: w.must('get_document', { documentId, include: ['qr'] }).qr,
  sheet: w.must('document_sheet', { documentId }),
});
const words = (sheet) => sheet.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text').map((o) => o.text);

test('off, the default: refused by the setting, nothing written, every read as before', () => {
  const w = company(book());
  const documentId = invoice(w);
  const before = [issued(w, documentId), w.must('get_document', { documentId }), w.must('list_documents', {})];
  const r = edit(w, documentId, { reference: 'PO 1' });
  assert.deepEqual([r.error, r.setting], ['setting_off', SETTING]);
  assert.equal(changes(w).length, 0);
  assert.deepEqual([issued(w, documentId), w.must('get_document', { documentId }), w.must('list_documents', {})], before);
  assert.ok(!('afterIssue' in before[1]));
  // The setting alone changes no answer either.
  on(w);
  assert.deepEqual([issued(w, documentId), w.must('get_document', { documentId }), w.must('list_documents', {})], before);
});

test('the three words change, what was issued does not: rows, entry, snapshot, PDF bytes and QR payload', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  const before = issued(w, documentId);
  assert.ok(before.qr.swissQrPayload.startsWith('SPC'), 'the invoice carries a payment part');
  assert.ok(before.files.length > 0, 'the PDF is stored');
  const r = edit(w, documentId, { reference: 'PO 4712', title: null, notes: 'Geklärt' }, { reason: 'Zahlendreher' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.changed, ['reference', 'title', 'notes']);
  assert.deepEqual([r.document.reference, r.document.title, r.document.notes], ['PO 4712', null, 'Geklärt']);
  assert.deepEqual(r.afterIssue.issued, { reference: 'PO 4711', title: 'Umbau Lager', notes: 'Rückfrage offen' });
  assert.deepEqual(r.afterIssue.changes[0], { field: 'reference', from: 'PO 4711', to: 'PO 4712', on: '2026-07-16', at: '2026-07-16T00:00:00.000Z', actor: 'user_1', reason: 'Zahlendreher' });
  assert.deepEqual(issued(w, documentId), before);
  // A second change starts from the first, and the issued word stays the issued one.
  const again = edit(w, documentId, { reference: 'PO 4713' });
  assert.deepEqual(again.afterIssue.changes.at(-1).from, 'PO 4712');
  assert.equal(again.afterIssue.issued.reference, 'PO 4711');
  assert.equal(w.must('get_document', { documentId }).document.reference, 'PO 4713');
  assert.equal(w.must('list_documents', {}).documents[0].notes, 'Geklärt');
  assert.deepEqual(issued(w, documentId), before);
});

test('what is already there writes nothing, the same key writes once, and a refusal is not remembered', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  assert.deepEqual(edit(w, documentId, { reference: 'PO 4711', notes: 'Rückfrage offen' }).changed, []);
  assert.equal(changes(w).length, 0);
  const once = { documentId, fields: { title: 'Umbau Lager 2' }, idempotencyKey: 'k' };
  const first = w.must('issued_document_edit', once);
  assert.deepEqual(w.must('issued_document_edit', once), first);
  assert.equal(changes(w).length, 1);
  const draft = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'x', unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: 'dr' }).document.id;
  const same = { documentId: draft, fields: { title: 'Jetzt' }, idempotencyKey: 'late' };
  assert.equal(w.run('issued_document_edit', same).error, 'not_issued');
  w.must('issue_invoice', { invoiceId: draft, idempotencyKey: 'dri' });
  assert.deepEqual(w.must('issued_document_edit', same).changed, ['title']);
});

test('the closed list: every other field of a document is refused by name, also beside an allowed one', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  const before = issued(w, documentId);
  for (const [field, value] of Object.entries({ currency: 'EUR', contactId: 'x', dueDate: '2027-01-01', issueDate: '2026-01-01', supplyDate: '2026-01-01', number: 'R-1', lines: [], intro: 'a', outro: 'b', totalMinor: 1, taxMinor: 1, status: 'draft' })) {
    const r = edit(w, documentId, { title: 'Neu', [field]: value });
    assert.deepEqual([r.error, r.field, r.changeable], ['field_fixed_at_issue', field, ['reference', 'title', 'notes']], field);
  }
  assert.equal(edit(w, documentId, {}).error, 'invalid_input');
  assert.equal(edit(w, documentId, { title: 7 }).field, 'fields.title');
  assert.equal(changes(w).length, 0);
  assert.deepEqual(issued(w, documentId), before);
  // The way open before is as closed as before.
  assert.equal(w.run('document_edit', { documentId, ops: [{ op: 'set', fields: { title: 'x' } }], idempotencyKey: 'de' }).error, 'document_immutable');
  // One list in the code and in the database.
  const check = w.store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'document_issued_change'").get().sql.match(/field IN \(([^)]*)\)/)[1];
  assert.deepEqual(check.split(',').map((f) => f.trim().replaceAll("'", '')), Object.keys(ISSUED_CHANGE_FIELDS));
});

test('only an issued invoice or credit note: a draft, a cancelled one, a quote and an order are refused', () => {
  const w = on(company(book()));
  const line = { description: 'x', unitPriceMinor: 100, taxCode: 'UST81' };
  const quote = w.must('quotes_create', { contactId: w.contactId, lines: [line], idempotencyKey: 'q' }).document.id;
  assert.equal(edit(w, quote, { title: 'x' }).error, 'not_available');
  const order = w.must('create_document', { type: 'order', contactId: w.contactId, lines: [line], idempotencyKey: 'o' }).document.id;
  assert.equal(edit(w, order, { title: 'x' }).error, 'not_available');
  assert.equal(edit(w, 'doc_fremd', { title: 'x' }).error, 'not_found');
  const cancelled = invoice(w);
  w.must('issued_document_edit', { documentId: cancelled, fields: { title: 'Vorher' }, idempotencyKey: 'v' });
  w.must('transition_document', { documentId: cancelled, to: 'cancelled', idempotencyKey: 'x' });
  assert.equal(edit(w, cancelled, { title: 'Nachher' }).error, 'document_cancelled');
  assert.equal(w.must('get_document', { documentId: cancelled }).document.title, 'Vorher');
  assert.equal(w.run('document_sheet', { documentId: cancelled, version: 'current' }).error, 'document_cancelled');
  assert.equal(changes(w).length, 1);
});

test('the paper as issued stays the default; the current one is marked in the four languages, same number and amounts', () => {
  const MARK = { 'de-CH': 'Geändert am', 'fr-CH': 'Modifié le', 'it-CH': 'Modificato il', en: 'Amended on' };
  for (const [lang, mark] of Object.entries(MARK)) {
    const w = on(company(book()));
    w.store.db.prepare('UPDATE contact SET lang = ? WHERE id = ?').run(lang, w.contactId);
    const documentId = invoice(w);
    const before = w.must('document_sheet', { documentId });
    assert.equal(before.locale, lang);
    // A changed note prints nowhere, so the paper is not marked for it.
    edit(w, documentId, { notes: 'nur intern' });
    const quiet = w.must('document_sheet', { documentId, version: 'current' });
    assert.deepEqual([quiet.amendedOn, quiet.pages], [null, before.pages]);
    edit(w, documentId, { reference: 'PO 9', title: 'Umbau Halle' });
    assert.deepEqual(w.must('document_sheet', { documentId, version: 'issued' }), before);
    assert.deepEqual(w.must('document_sheet', { documentId }), before);
    const now = w.must('document_sheet', { documentId, version: 'current' });
    assert.equal(now.amendedOn, '2026-07-16');
    const text = words(now);
    for (const t of [mark, 'PO 9', 'Umbau Halle']) assert.ok(text.includes(t), `${lang}: ${t} in ${JSON.stringify(text)}`);
    assert.ok(!text.includes('PO 4711') && !text.some((t) => t.includes('nur intern')));
    assert.ok(!words(before).includes(mark));
    // Beside the mark and the two words, the same paper: number, day, amounts, payment part.
    const rest = (sheet) => words(sheet).filter((t) => ![mark, '16.07.2026', 'PO 9', 'PO 4711', 'Umbau Halle', 'Umbau Lager'].includes(t));
    assert.deepEqual(rest(now), rest(before));
    assert.deepEqual(now.pages.at(-1).ops.find((o) => o.op === 'payment_part')?.code, before.pages.at(-1).ops.find((o) => o.op === 'payment_part')?.code, 'the same code to scan');
    // The PDF, both ways, and back to the issued word: no mark is left.
    const pdf = w.must('get_document', { documentId, include: ['pdf', 'pdf_current'] });
    assert.notEqual(sha(pdf.pdf.base64), sha(pdf.pdfCurrent.base64));
    assert.deepEqual([pdf.pdfCurrent.amendedOn, pdf.pdfCurrent.hasQrBill], ['2026-07-16', true]);
    edit(w, documentId, { reference: 'PO 4711', title: 'Umbau Lager' });
    assert.deepEqual(w.must('document_sheet', { documentId, version: 'current' }).pages, before.pages);
  }
});

test('a credit note takes the same change, its invoice is not touched, and a duplicate and a series read the words of now', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  edit(w, documentId, { reference: 'PO 5', title: 'Neu', notes: 'Neu intern' });
  const before = issued(w, documentId);
  const creditId = w.must('create_credit_note', { fromInvoiceId: documentId, idempotencyKey: 'cn' }).document.id;
  w.must('issue_credit_note', { creditNoteId: creditId, idempotencyKey: 'cni' });
  const paper = w.must('get_document', { documentId: creditId, include: ['pdf'] }).pdf.base64;
  const r = w.must('issued_document_edit', { documentId: creditId, fields: { reference: 'GS 1' }, idempotencyKey: 'c1' });
  assert.deepEqual([r.document.reference, r.afterIssue.issued], ['GS 1', { reference: null }]);
  assert.equal(w.must('get_document', { documentId: creditId, include: ['pdf'] }).pdf.base64, paper);
  const current = w.must('get_document', { documentId: creditId, include: ['pdf_current'] }).pdfCurrent;
  assert.deepEqual([current.amendedOn, current.hasQrBill], ['2026-07-16', false]);
  assert.ok(words(w.must('document_sheet', { documentId: creditId, version: 'current' })).includes('GS 1'));
  const now = issued(w, documentId);
  assert.deepEqual([now.document, now.snapshot, now.pdf, now.qr, now.sheet], [before.document, before.snapshot, before.pdf, before.qr, before.sheet]);
  const copy = w.must('duplicate_document', { documentId, idempotencyKey: 'dup' });
  const copied = w.must('get_document', { documentId: copy.document.id });
  assert.deepEqual([copied.document.reference, copied.document.title, copied.document.notes], ['PO 5', 'Neu', 'Neu intern']);
  assert.ok(!('afterIssue' in copied));
  const series = w.must('create_recurring_schedule', { templateDocumentId: documentId, interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'ser' });
  assert.equal(series.schedule.notes, 'Neu intern');
});

test('the search finds the issued and the current note, and not one in between', () => {
  const w = on(company(book()));
  const documentId = invoice(w, { notes: 'Kranwagen bestellt' });
  edit(w, documentId, { notes: 'Hebebühne reserviert' });
  edit(w, documentId, { notes: 'Gerüst steht 50%' });
  const found = (q) => w.must('search_global', { q, entityKinds: ['document'] }).results.map((r) => r.entityId);
  assert.deepEqual(found('Kranwagen'), [documentId]);
  assert.deepEqual(found('gerüst steht'), [documentId]);
  assert.deepEqual(found('50%'), [documentId]);
  assert.deepEqual(found('Hebebühne'), []);
  assert.deepEqual(found('5_%'), []);
  assert.deepEqual(found('geruest STEHT'), [documentId], 'typed another way, like every other word');
  // The reference and the title, with the customer: read by the search for papers.
  edit(w, documentId, { reference: 'PO 4799', title: 'Dachstuhl' });
  for (const q of ['4799', 'Dachstuhl', 'PO 4711', 'Umbau Lager']) assert.deepEqual(found(q), [documentId], q);
});

test('whoever matches by the customer\'s reference gets both, the one of now and the one on the paper', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  assert.deepEqual(customerReferencesOf(w.ctx, documentId), ['PO 4711']);
  edit(w, documentId, { reference: ' PO 4712 ' });
  assert.deepEqual(customerReferencesOf(w.ctx, documentId), ['PO 4712', 'PO 4711']);
  edit(w, documentId, { reference: null });
  assert.deepEqual(customerReferencesOf(w.ctx, documentId), ['PO 4711']);
  assert.deepEqual(customerReferencesOf(w.ctx, 'doc_fremd'), []);
});

test('the rows are append-only in the database too', () => {
  const w = on(company(book()));
  edit(w, invoice(w), { title: 'Neu' });
  for (const sql of ["UPDATE document_issued_change SET new_value = 'x'", 'DELETE FROM document_issued_change']) {
    assert.throws(() => w.store.db.prepare(sql).run(), /document_issued_change_immutable/);
  }
});

test('another workspace knows neither the document nor its changes', () => {
  const store = new SqliteStore({ clock: fixedClock('2026-07-16T00:00:00.000Z') });
  const ids = sequenceIdGen();
  const a = on(company(book({ store, ids })));
  const b = on(company(book({ store, ids, name: 'Werkstatt Birke' })));
  const documentId = invoice(a, { notes: 'Alphornbau' });
  edit(a, documentId, { reference: 'GEHEIM 1', notes: 'Jodelkurs' });
  const before = changes(a);
  assert.equal(edit(b, documentId, { title: 'x' }).error, 'not_found');
  const foreignDraft = a.must('create_document', { type: 'invoice', contactId: a.contactId, lines: [{ description: 'x', unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: 'fd' }).document.id;
  assert.equal(edit(b, foreignDraft, { title: 'x' }).error, 'not_found', 'nor whether it is a draft');
  assert.equal(b.run('document_sheet', { documentId, version: 'current' }).error, 'not_found');
  assert.deepEqual(customerReferencesOf(b.ctx, documentId), []);
  assert.deepEqual(b.must('search_global', { q: 'Jodelkurs', entityKinds: ['document'] }).results, []);
  assert.deepEqual(changes(a), before);
  // A row that names the other workspace's document (a damaged book) is laid over nothing.
  const own = invoice(b);
  store.db.prepare("INSERT INTO document_issued_change VALUES ('dic_x', ?, ?, 1, 'title', 'a', 'fremd', NULL, '2026-07-16', NULL, '2026-07-16')").run(a.workspaceId, own);
  store.db.prepare("INSERT INTO document_issued_change VALUES ('dic_y', ?, ?, 2, 'notes', 'a', 'Fahnenschwingen', NULL, '2026-07-16', NULL, '2026-07-16')").run(a.workspaceId, own);
  assert.equal(b.must('get_document', { documentId: own }).document.title, 'Umbau Lager');
  assert.deepEqual(b.must('search_global', { q: 'Fahnenschwingen', entityKinds: ['document'] }).results, []);
  assert.equal(b.must('list_documents', {}).documents[0].notes, 'Rückfrage offen');
});

test('an erased customer: the changed words go, who and when stay, and nobody writes new ones', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  edit(w, documentId, { title: 'Für Erna Erfunden', notes: 'Tel. privat' }, { reason: 'Erna rief an' });
  w.store.db.prepare("UPDATE document SET status = 'settled' WHERE id = ?").run(documentId);
  const r = w.must('contacts_anonymise', { contactId: w.contactId, idempotencyKey: 'an' });
  assert.equal(r.issuedChangesBlanked, 2);
  assert.deepEqual(changes(w).map((c) => [c.field, c.old_value, c.new_value, c.reason, c.changed_on, c.actor]), [['title', null, null, null, '2026-07-16', 'user_1'], ['notes', null, null, null, '2026-07-16', 'user_1']]);
  // The words of the retained record stand again, not an empty one that nobody ever wrote.
  assert.equal(w.must('get_document', { documentId }).document.title, 'Umbau Lager');
  const no = edit(w, documentId, { title: 'Wieder' });
  assert.equal(no.error, 'contact_erased');
  assert.throws(() => w.store.db.prepare("UPDATE document_issued_change SET new_value = 'x'").run(), /immutable/, 'the guard is back');
});

test('an invoice without a sheet of its own has no current paper, and its words change all the same', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  w.store.db.exec('DROP TRIGGER document_snapshot_no_delete');
  w.store.db.prepare('DELETE FROM document_snapshot WHERE document_id = ?').run(documentId);
  assert.ok(edit(w, documentId, { reference: 'PO 2' }).ok);
  assert.deepEqual([w.run('document_sheet', { documentId, version: 'current' }).reason, w.must('get_document', { documentId, include: ['pdf_current'] }).pdfCurrent.reason], ['issued_before_the_sheet', 'issued_before_the_sheet']);
  assert.equal(w.run('document_sheet', { documentId, version: 'morgen' }).field, 'version');
});

test('a restored copy of the book carries the changes under its own ids', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-issued-change-'));
  try {
    const w = on(company(book()));
    const documentId = invoice(w);
    edit(w, documentId, { reference: 'PO 8' }, { reason: 'Nachtrag' });
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1', backupDir: dir };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.ok(backup.ok, JSON.stringify(backup));
    const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.ok(copy.ok, JSON.stringify(copy));
    const id = w.store.db.prepare('SELECT id FROM document WHERE workspace_id = ?').get(copy.workspaceId).id;
    const there = w.must('get_document', { workspaceId: copy.workspaceId, documentId: id });
    assert.deepEqual([there.document.reference, there.afterIssue.issued.reference, there.afterIssue.changes[0].reason], ['PO 8', 'PO 4711', 'Nachtrag']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an agent proposes, a person decides: nothing is written before, and a word changed in between asks again', () => {
  const w = on(company(book()));
  const documentId = invoice(w);
  const propose = (title, key) => JSON.parse(callTool({ store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'agent' }, 'issued_document_edit', { workspaceId: w.workspaceId, documentId, fields: { title }, idempotencyKey: key }).content[0].text);
  const approve = (actionId) => getAction('approve_drafted_action').run({ store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' }, { workspaceId: w.workspaceId, actionId });
  const title = () => w.must('get_document', { documentId }).document.title;

  const first = propose('Umbau Lager Nord', 'p1');
  assert.deepEqual([first.drafted, first.dialCapability], [true, 'issue'], JSON.stringify(first));
  assert.equal(changes(w).length, 0);
  assert.equal(edit(w, documentId, { title: 'Umbau Lager Ost' }).ok, true, 'a person changes it meanwhile');
  assert.equal(approve(first.actionId).ok, false, 'the words it was proposed on have moved');
  assert.equal(title(), 'Umbau Lager Ost');

  const second = propose('Umbau Lager Nord', 'p2');
  const done = approve(second.actionId);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(title(), 'Umbau Lager Nord');
  assert.equal(changes(w).length, 2);
});

/** Every row of every table, `except` left out. */
const everyRow = (db, except) =>
  Object.fromEntries(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name).filter((t) => !except.includes(t)).map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]),
  );

test('a book from before the saved sets and the changed words opens: its rows stay as they are, and both work in it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-older-book-'));
  const path = join(dir, 'book.sqlite');
  const clock = fixedClock('2026-07-16T00:00:00.000Z');
  const NEW = ['line_set', 'line_set_row', 'document_issued_change'];
  try {
    const w = company(book({ store: new SqliteStore({ location: path, clock }) }));
    const documentId = invoice(w);
    w.store.db.close();
    // The file as a TILL without the three tables left it. They need no generation: the schema makes them on every open.
    const older = new Database(path);
    for (const table of [...NEW].reverse()) older.exec(`DROP TABLE ${table}`);
    const before = everyRow(older, NEW);
    older.close();

    const store = new SqliteStore({ location: path, clock });
    assert.deepEqual(everyRow(store.db, NEW), before, 'opening it changes no row');
    assert.deepEqual(NEW.map((t) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n), [0, 0, 0]);
    const run = (verb, input) => getAction(verb).run({ ...w.ctx, store, origin: undefined }, { workspaceId: w.workspaceId, ...input });
    assert.equal(run('issued_document_edit', { documentId, fields: { reference: 'PO 1' }, idempotencyKey: 'off' }).error, 'setting_off', 'an older book issues and keeps its words as before');
    assert.ok(run('settings_set', { key: SETTING, value: 'on', idempotencyKey: 'on' }).ok);
    assert.ok(run('issued_document_edit', { documentId, fields: { reference: 'PO 1' }, idempotencyKey: 'e' }).ok);
    assert.throws(() => store.db.prepare("UPDATE document_issued_change SET new_value = 'x'").run(), /document_issued_change_immutable/, 'the guard of the table came with it');
    assert.ok(run('line_set_save', { name: 'Montage', from: { documentId }, idempotencyKey: 's' }).ok);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
