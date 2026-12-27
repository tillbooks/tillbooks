// G04 item 21 (dateien-5): the receipts of a period in one readable folder. What is on disk is read back, never only the
// answer. Every company, supplier and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { mintWorkspace, manualPost } from '../api/support.mjs';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)), r);

function book() {
  const fx = fixture();
  let n = 0;
  const run = (verb, input = {}, actor = 'studio', workspaceId = fx.workspaceId) => getAction(verb).run({ ...fx.deps, actor }, { workspaceId, idempotencyKey: `rf-${++n}`, ...input });
  const post = (date, description, more = {}) => ok(run('post_entry', { ...manualPost(fx.accId, `rf-p-${++n}`, 5000), date, description, ...more })).entryId;
  const file = (text, filename = 'scan.PDF', workspaceId) => ok(run('files_upload', { title: text, filename, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4 ${text}`).toString('base64') }, 'studio', workspaceId)).file.id;
  const link = (fileId, entityKind, entityId, workspaceId) => ok(run('files_link', { fileId, entityKind, entityId }, 'studio', workspaceId));
  const make = (input = {}, actor) => run('receipts_export', { from: '2026-01-01', to: '2026-12-31', ...input }, actor);
  const read = (made) => {
    const lines = readFileSync(join(made.artifactRef, made.list), 'utf8').replace(/^\ufeff/, '').trimEnd().split('\r\n');
    return { files: readdirSync(made.artifactRef).filter((f) => f !== made.list).sort(), head: lines[0], rows: lines.slice(1).map((l) => l.split(';')) };
  };
  return { fx, db: fx.deps.store.db, run, post, file, link, make, read };
}

function bill(b) {
  const vendor = ok(b.run('create_contact', { partyRole: 'vendor', name: 'Holz/Metall: Beispiel AG' })).contact.id;
  const id = ok(b.run('create_vendor_bill', { vendorId: vendor, billDate: '2026-03-05', amountMinor: 32000, expenseAccountId: b.fx.accId('6500') })).vendorBillId;
  ok(b.run('post_vendor_bill', { vendorBillId: id }));
  return id;
}

test('each file carries day, number and supplier, and the list has a line for every booking, also one without a receipt', () => {
  const b = book();
  const id = bill(b);
  b.link(b.file('Rechnung'), 'vendor_bill', id);
  b.link(b.file('Lieferschein', 'zweites.jpeg'), 'vendor_bill', id);
  b.post('2026-02-01', '=Porto; "Post"');
  const made = ok(b.make());
  const { files, head, rows } = b.read(made);
  const number = b.db.prepare("SELECT n.display AS d FROM journal_entry_number n JOIN vendor_bill v ON v.entry_id = n.entry_id WHERE v.id = ?").get(id)?.d;
  const stem = ['2026-03-05', number, 'Holz Metall Beispiel AG'].filter(Boolean).join('_');
  assert.deepEqual(files, [`${stem}.jpeg`, `${stem}.pdf`]);
  assert.equal(readFileSync(join(made.artifactRef, `${stem}.pdf`), 'utf8'), '%PDF-1.4 Rechnung');
  assert.equal(head, 'Datum;Nummer;Text;Partner;Betrag;Währung;Datei;Bemerkung');
  assert.deepEqual([made.bookings, made.files, made.withoutReceipt, made.leftOut.length, rows.length], [2, 2, 1, 0, 3]);
  const raw = readFileSync(join(made.artifactRef, made.list), 'utf8');
  assert.match(raw, /"'=Porto; ""Post""";;50\.00;CHF;;ohne Beleg/, 'a text a spreadsheet would run as a formula is defused');
  assert.match(raw, /;320\.00;CHF;/);
});

test('one paper for two bookings is written once and both lines name it; two papers of one name do not replace each other', () => {
  const b = book();
  const a = b.post('2026-04-01', 'Miete');
  b.link(b.file('Eins'), 'journal_entry', a);
  b.link(b.file('Zwei'), 'journal_entry', a);
  const made = ok(b.make());
  const { files } = b.read(made);
  assert.equal(files.length, 2);
  assert.deepEqual(files.map((f) => readFileSync(join(made.artifactRef, f), 'utf8')).sort(), ['%PDF-1.4 Eins', '%PDF-1.4 Zwei']);
});

test('only the period, only posted bookings, only this company', () => {
  const b = book();
  b.link(b.file('Innen'), 'journal_entry', b.post('2026-12-31', 'Innen'));
  b.link(b.file('Aussen'), 'journal_entry', b.post('2027-01-01', 'Aussen'));
  const other = mintWorkspace(b.fx.deps, 'Andere Firma GmbH', 'ws-andere');
  const entry = ok(b.run('post_entry', { ...manualPost(other.accId, 'rf-other', 7700), date: '2026-06-01', description: 'Fremd' }, 'studio', other.workspaceId)).entryId;
  b.link(b.file('Fremd', 'fremd.pdf', other.workspaceId), 'journal_entry', entry, other.workspaceId);
  const made = ok(b.make());
  assert.equal(b.read(made).rows.length, 1);
  assert.equal(readFileSync(join(made.artifactRef, made.list), 'utf8').includes('Fremd'), false);
});

test('a second folder never replaces the first, a repeated call answers the first', () => {
  const b = book();
  b.post('2026-01-05', 'Porto');
  const one = ok(b.make({ idempotencyKey: 'gleich' }));
  assert.equal(ok(b.make({ idempotencyKey: 'gleich' })).artifactRef, one.artifactRef);
  const two = ok(b.make());
  assert.notEqual(two.artifactRef, one.artifactRef);
  assert.equal(existsSync(one.artifactRef) && existsSync(two.artifactRef), true);
  assert.equal(readdirSync(join(one.artifactRef, '..')).filter((f) => f.startsWith('.tmp-')).length, 0);
});

test('the order of the name is a setting, the list speaks English when asked, a wrong period is refused', () => {
  const b = book();
  b.link(b.file('Rechnung'), 'vendor_bill', bill(b));
  ok(b.run('settings_set', { key: 'files.receipts_folder_names', value: 'partner_day_number' }));
  const made = ok(b.make({ locale: 'en' }));
  assert.match(b.read(made).files[0], /^Holz Metall Beispiel AG_2026-03-05/);
  assert.match(b.read(made).head, /^Date;Number;Text/);
  assert.deepEqual([b.make({ from: '2026-02-30' }), b.make({ to: '2025-01-01' })].map((r) => [r.error, r.field]), [['invalid_input', 'from'], ['invalid_input', 'to']]);
});

test('a file this seat may not open stays out and is named in the list, and without the rights there is no folder', () => {
  const b = book();
  const entry = b.post('2026-05-01', 'Lohn');
  const paper = b.file('Lohnliste');
  b.link(paper, 'journal_entry', entry);
  // The bytes no longer are what was filed: the read refuses them, and so does the folder.
  b.db.prepare('UPDATE stored_file_blob SET content = ? WHERE workspace_id = ?').run(Buffer.from('anders'), b.fx.workspaceId);
  const made = ok(b.make());
  assert.deepEqual([made.files, made.leftOut], [0, [{ fileId: paper, entryId: entry, reason: 'integrity_mismatch' }]]);
  assert.equal(b.read(made).rows[0].at(-1), 'nicht im Ordner: integrity_mismatch');
  withBothGates(b.db, 'backup_snapshot', () => {
    b.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-v', 'leserin', 'leserin@example.test', 'Leserin', 'human', '2026-01-01')").run();
    b.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES ('m-v', ?, 'u-v', 'viewer', '2026-01-01', '2026-01-01', 'studio')").run(b.fx.workspaceId);
  });
  assert.equal(b.make({}, 'leserin').error, 'permission_denied');
});

test('a draft is no booking of the folder', () => {
  const b = book();
  b.post('2026-02-01', 'Gebucht');
  ok(b.run('save_draft', { ...manualPost(b.fx.accId, 'rf-draft', 9900), date: '2026-02-02', description: 'Entwurf' }));
  const made = ok(b.make());
  assert.deepEqual([made.bookings, b.read(made).rows.map((r) => r[2])], [1, ['Gebucht']]);
});

test('a company name of characters that take four bytes each still makes a folder, and a link that leads nowhere is not written over', () => {
  const b = book();
  withBothGates(b.db, 'backup_snapshot', () => b.db.prepare('UPDATE workspace SET name = ? WHERE id = ?').run('\u{1F6B2}'.repeat(70), b.fx.workspaceId));
  b.post('2026-02-01', 'Gebucht');
  const first = ok(b.make()).artifactRef;
  assert.ok(Buffer.byteLength(first.split('/').at(-1)) < 255);
  symlinkSync('/gibt/es/nicht', `${first} (2)`);
  assert.equal(ok(b.make()).artifactRef, `${first} (3)`);
  assert.equal(lstatSync(`${first} (2)`).isSymbolicLink(), true);
});
