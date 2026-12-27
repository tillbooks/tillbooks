// US-C02.7 (sales errors S3 and S10, docs/ux/benchmarks/ERP-ERRORS-SALES-2312.md): a quote keeps the paper it was sent
// with. The snapshot is written with the move to `sent`; nothing later changes it; one sent before says "Stand heute"; the
// log names the language of the paper. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { documentSheet } from '../../dist/core/sales/issuedArtifacts.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-14T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book({ lang = 'fr-CH' } = {}) {
  const clock = fixedClock(AT);
  const ids = systemIdGen;
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids, actor: 'user_1' };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const { db } = store;
  seedTaxCodes(ctx);
  db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  db.prepare(
    `INSERT INTO contact (id, workspace_id, party_role, name, email, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
     VALUES ('ct_1', ?, 'customer', 'Fiktivglas AG', 'post@fiktivglas.example', 'Glasbläserstrasse', '5', '9998', 'Beispielen', 'CH', 'CHF', 30, ?, ?)`,
  ).run(workspaceId, lang, AT);
  db.prepare("INSERT INTO item (id, workspace_id, name, unit, item_sku, created_at) VALUES ('it_1', ?, 'Montage', 'Std', 'FG-10', ?)").run(workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  return { ctx, db, deps, workspaceId, run };
}
let n = 0;
const key = () => `q${(n += 1)}`;
const LINES = [
  { itemId: 'it_1', description: 'Montage', quantityMilli: 6000, unitPriceMinor: 12000, taxCode: 'UST81' },
  { description: 'Glasreinigung', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81', optional: true },
];
const draft = (b) => ok(b.run('quotes_create', { contactId: 'ct_1', validUntil: '2027-01-31', intro: 'Bonjour', outro: 'Meilleures salutations', lines: LINES, idempotencyKey: key() })).document.id;
const send = (b, quoteId) => ok(b.run('quotes_send', { quoteId, idempotencyKey: key() }));
const sent = (b) => {
  const id = draft(b);
  return { id, ...send(b, id) };
};
const sheet = (b, documentId, ctx = b.ctx) => ok(documentSheet(ctx, { documentId }));
const words = (s) => s.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text').map((t) => t.text).join('\n');
const codes = (s) => s.warnings.map((w) => w.code);
const rowOf = (b, id) => b.db.prepare('SELECT * FROM document_snapshot WHERE document_id = ?').get(id);
/** Everything the paper is made of, changed after the send. */
const changeAll = (b) => {
  b.db.prepare("UPDATE contact SET name = 'Fiktivglas Nord AG', address_street = 'Andere Gasse', address_city = 'Anderswil', lang = 'de-CH' WHERE id = 'ct_1'").run();
  b.db.prepare("UPDATE item SET unit = 'Tag', item_sku = 'FG-99' WHERE id = 'it_1'").run();
  setCreditorProfile(b.ctx, { creditorName: 'Feldmann Neu AG', address: { street: 'Neuer Weg', buildingNo: '1', zip: '9997', town: 'Neuhausen am Muster', country: 'CH' } });
  b.db.prepare("UPDATE workspace SET mwst_no = 'CHE-999.999.996 MWST' WHERE id = ?").run(b.workspaceId);
};
const legacy = (b, id) => {
  b.db.exec('DROP TRIGGER IF EXISTS document_snapshot_no_delete');
  b.db.prepare('DELETE FROM document_snapshot WHERE document_id = ?').run(id);
};

for (const [name, send2] of [
  ['quotes_send', (b, id) => send(b, id)],
  ['transition_document', (b, id) => {
    ok(b.run('transition_document', { documentId: id, to: 'issued', idempotencyKey: key() }));
    assert.equal(rowOf(b, id), undefined, 'an issued quote that did not leave keeps today\'s data');
    assert.equal(sheet(b, id).source, 'live');
    assert.ok(!codes(sheet(b, id)).includes('not_frozen_at_send'));
    ok(b.run('transition_document', { documentId: id, to: 'sent', idempotencyKey: key() }));
  }],
]) {
  test(`${name}: the paper of the day it was sent stays, whatever changes later`, () => {
    const b = book();
    const id = draft(b);
    const asDraft = sheet(b, id);
    send2(b, id);
    const before = sheet(b, id);
    assert.deepEqual([before.source, before.draft, before.cancelled, before.locale, before.paymentPart, before.qrUnavailable], ['snapshot', false, false, 'fr-CH', false, null]);
    assert.ok(!codes(before).includes('not_frozen_at_send'));
    for (const w of ['Fiktivglas AG', 'Glasbläserstrasse 5', 'Atelier Feldmann GmbH', 'Musterwil', 'Bonjour', 'Meilleures salutations', '31.01.2027', 'O-2026-0001', '778.32']) assert.ok(words(before).includes(w), `${w} in\n${words(before)}`);
    const optional = (s) => words(s).split('\n').filter((t) => /option/i.test(t));
    assert.deepEqual(optional(before), optional(asDraft), 'the option is still marked');
    assert.ok(optional(before).length > 0);

    const row = rowOf(b, id);
    const snap = JSON.parse(row.payload_json);
    assert.deepEqual([snap.type, snap.snapshotVersion, snap.head.validUntil, snap.head.totalMinor, snap.bank, snap.qrUnavailable], ['quote', 2, '2027-01-31', 77832, null, null]);
    assert.deepEqual([row.qr_payload, row.qr_reference, row.qrr_reference, row.scor_reference, row.stored_file_id, row.pdf_sha256], [null, null, null, null, null, null]);

    changeAll(b);
    assert.deepEqual(sheet(b, id), before);
    assert.deepEqual(rowOf(b, id), row);
    const file = ok(documentSheet(b.ctx, { documentId: id, include: ['pdf'] })).pdf;
    const drawn = Buffer.from(file.base64, 'base64').toString('latin1');
    assert.equal(file.draft, false);
    assert.ok(drawn.includes('Fiktivglas AG') && !drawn.includes('Fiktivglas Nord AG'), 'its file is drawn from what it froze');
    const read = ok(b.run('get_document', { documentId: id }));
    assert.deepEqual([read.legacyLive, read.snapshot.debtor.name, read.snapshot.sheet.locale], [false, 'Fiktivglas AG', 'fr-CH']);
  });
}

test('the log names the language of the paper', () => {
  for (const lang of ['fr-CH', 'it-CH', 'en', 'de-CH']) {
    const b = book({ lang });
    const { id } = sent(b);
    const [row] = ok(b.run('list_dispatches', { documentKind: 'quote' })).dispatches;
    assert.deepEqual([row.documentId, row.locale, row.locale], [id, lang, sheet(b, id).locale]);
  }
});

test('a quote sent before its paper was frozen stays live and says so', () => {
  const b = book();
  const { id } = sent(b);
  legacy(b, id);
  changeAll(b);
  const s = sheet(b, id);
  assert.equal(s.source, 'live');
  assert.ok(codes(s).includes('not_frozen_at_send'));
  assert.ok(words(s).includes('Fiktivglas Nord AG'), 'today\'s data, and the warning says it');
  const read = ok(b.run('get_document', { documentId: id }));
  assert.deepEqual([read.snapshot, read.legacyLive], [null, true]);
  ok(b.run('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: key() }));
  assert.ok(codes(sheet(b, id)).includes('not_frozen_at_send'), 'it did leave the house');
});

test('a quote cancelled before it was sent never claims a send', () => {
  const b = book();
  const id = draft(b);
  ok(b.run('transition_document', { documentId: id, to: 'issued', idempotencyKey: key() }));
  ok(b.run('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: key() }));
  const s = sheet(b, id);
  assert.deepEqual([s.source, s.cancelled, codes(s).includes('not_frozen_at_send')], ['live', true, false]);
  assert.equal('legacyLive' in ok(b.run('get_document', { documentId: id })), false);
});

test('accept and convert leave the paper alone; the invoice freezes its own parties at its own issue', () => {
  const b = book();
  const { id } = sent(b);
  const before = sheet(b, id);
  ok(b.run('quotes_accept', { quoteId: id, pickedOptions: [2], idempotencyKey: key() }));
  assert.deepEqual(sheet(b, id), before);
  changeAll(b);
  const made = ok(b.run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: key() }));
  assert.deepEqual(sheet(b, id), before);
  const inv = b.db.prepare("SELECT id FROM document WHERE type = 'invoice'").get().id;
  assert.equal(rowOf(b, inv), undefined, JSON.stringify(made).slice(0, 80));
  ok(b.run('issue_invoice', { invoiceId: inv, idempotencyKey: key() }));
  assert.equal(JSON.parse(rowOf(b, inv).payload_json).debtor.name, 'Fiktivglas Nord AG');
  assert.equal(JSON.parse(rowOf(b, id).payload_json).debtor.name, 'Fiktivglas AG');
});

test('a revision is a draft on today\'s data with no paper of its own yet; the sent one keeps its own', () => {
  const b = book();
  const { id } = sent(b);
  const before = sheet(b, id);
  changeAll(b);
  const next = ok(b.run('quotes_revise', { quoteId: id, idempotencyKey: key() })).document.id;
  assert.notEqual(next, id);
  assert.equal(rowOf(b, next), undefined);
  assert.ok(words(sheet(b, next)).includes('Fiktivglas Nord AG'));
  assert.deepEqual(sheet(b, id), before);
  send(b, next);
  assert.equal(JSON.parse(rowOf(b, next).payload_json).debtor.name, 'Fiktivglas Nord AG');
  assert.deepEqual(sheet(b, id), before);
});

test('a snapshot that cannot be written takes the whole send back', () => {
  const b = book();
  const id = draft(b);
  b.db.exec("CREATE TRIGGER no_snap BEFORE INSERT ON document_snapshot BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.equal(b.run('quotes_send', { quoteId: id, idempotencyKey: 'once' }).ok, false);
  const row = b.db.prepare('SELECT status, number, accept_token_hash FROM document WHERE id = ?').get(id);
  assert.deepEqual({ ...row }, { status: 'draft', number: null, accept_token_hash: null });
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM dispatches').get().n, 0);
  b.db.exec('DROP TRIGGER no_snap');
  ok(b.run('quotes_send', { quoteId: id, idempotencyKey: 'once' }));
  ok(b.run('quotes_send', { quoteId: id, idempotencyKey: 'once' }));
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM document_snapshot').get().n, 1);
});

test('after the erasure of the contact the paper is served to a person holding export alone, and the read is masked', () => {
  const b = book();
  const { id } = sent(b);
  const before = sheet(b, id);
  ok(b.run('transition_document', { documentId: id, to: 'declined', idempotencyKey: key() }));
  ok(b.run('contacts_anonymise', { contactId: 'ct_1', idempotencyKey: key() }));
  assert.deepEqual(sheet(b, id), before);
  const agent = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'agent', clock: b.deps.clock, ids: b.deps.ids });
  const refused = documentSheet(agent, { documentId: id });
  assert.equal(refused.ok, false);
  assert.ok(!JSON.stringify(refused).includes('Fiktivglas'));
  const { snapshot } = ok(b.run('get_document', { documentId: id }));
  assert.equal(snapshot.debtor.name, 'Anonymisiert');
  assert.ok(!JSON.stringify(snapshot).includes('Bonjour'));
  const preview = ok(b.run('dispatch_preview', { documentKind: 'quote', documentId: id }));
  assert.equal(preview.messages.length, 1);
  assert.ok(!JSON.stringify(preview).includes('Fiktivglas'), 'the frozen name of an erased contact reaches no mail text');
});

test('a merge of the contact changes nothing on the paper', () => {
  const b = book();
  const { id } = sent(b);
  const before = sheet(b, id);
  b.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, lang, created_at) VALUES ('ct_2', ?, 'customer', 'Fiktivglas Holding AG', 'de-CH', ?)").run(b.workspaceId, AT);
  ok(b.run('contacts_merge', { sourceId: 'ct_1', targetId: 'ct_2', idempotencyKey: key() }));
  assert.equal(b.db.prepare('SELECT contact_id FROM document WHERE id = ?').get(id).contact_id, 'ct_2');
  assert.deepEqual(sheet(b, id), before);
});

test('a restored book and a masked copy carry the paper: the first unchanged, the second without a real name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-quote-paper-'));
  try {
    const b = book();
    const { id } = sent(b);
    const before = words(sheet(b, id));
    const deps = { ...b.deps, backupDir: dir };
    const backup = ok(createBackup(deps, { workspaceId: b.workspaceId, idempotencyKey: 'bk' }));
    const copy = ok(restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true }));
    const ctx = makeContext(b.deps.store, { workspaceId: copy.workspaceId, actor: 'user_1', clock: b.deps.clock, ids: b.deps.ids });
    const twin = b.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'quote'").get(copy.workspaceId).id;
    const s = sheet(b, twin, ctx);
    assert.deepEqual([s.source, words(s)], ['snapshot', before]);

    const saved = b.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all();
    for (const t of saved) b.db.exec(`DROP TRIGGER "${t.name}"`);
    applySanitization(b.db, { level: 'structure_synthetic', workspaceIds: [b.workspaceId] });
    for (const t of saved) b.db.exec(t.sql);
    assert.doesNotMatch(rowOf(b, id).payload_json, /Fiktivglas|Glasbläserstrasse|Feldmann|Bonjour|Meilleures/);
    assert.equal(sheet(b, id).source, 'snapshot');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a discount on a sent quote stays on its paper the way it was sent, whatever documents.show_discount says later (D04.3a)', () => {
  const b = book({ lang: 'de-CH' });
  const quoteId = ok(b.run('quotes_create', { contactId: 'ct_1', validUntil: '2027-01-31', lines: [{ ...LINES[0], discount: { percentBp: 1000 } }, LINES[1]], idempotencyKey: key() })).document.id;
  const before = words(sheet(b, quoteId));
  assert.match(before, /Rabatt/);
  send(b, quoteId);
  assert.equal(words(sheet(b, quoteId)).includes('Rabatt'), true);
  const paper = sheet(b, quoteId);
  assert.equal(paper.source, 'snapshot');
  ok(b.run('settings_set', { key: 'documents.show_discount', value: 'price_only', idempotencyKey: key() }));
  assert.deepEqual(sheet(b, quoteId).pages, paper.pages);
  const other = ok(b.run('quotes_create', { contactId: 'ct_1', validUntil: '2027-01-31', lines: [{ ...LINES[0], discount: { percentBp: 1000 } }], idempotencyKey: key() })).document.id;
  assert.doesNotMatch(words(sheet(b, other)), /Rabatt/, 'a new quote follows the setting');
});
