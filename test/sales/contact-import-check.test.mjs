// C00 US-C00.5, the owner's pick «Liste daneben» (25.12.2026): the look before an import. It writes nothing, names what
// the import would hold with the known contact and what is equal, and says the same as the import itself.
// Counted on ROWS of the tables, never on what the answer says. Invented data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createContact, importContacts, checkContactImport } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, newWorkspace } from './support.mjs';

const KNOWN = { partyRole: 'customer', name: 'Muster Metallbau AG', email: 'info@metallbau.example', vatNumber: 'CHE-999.111.222 MWST', address: { street: 'Werkweg', houseNo: '4', zip: '8999', city: 'Probedorf' } };
const NEW = { partyRole: 'customer', name: 'Neue Beispiel GmbH', email: 'post@neu.example' };

function book() {
  const { ctx, store, workspaceId, ...rest } = setup();
  const known = createContact(ctx, KNOWN).contact.id;
  const count = (table) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const state = () => ['contact', 'audit_log', 'idempotency'].map((t) => { try { return count(t); } catch { return null; } });
  return { ctx, store, workspaceId, known, state, ...rest };
}

test('the look names the known contact, why, and only what the file says differently, and writes no row anywhere', () => {
  const b = book();
  const before = b.state();
  const rows = [
    NEW,
    { name: 'Metallbau Muster', email: 'INFO@metallbau.example', address: { zip: '8998', city: 'Neuprobe' } },
    { name: 'Muster Metallbau AG', address: { zip: '8999' }, vatNumber: 'che-999.111.222 mwst' },
  ];
  const look = checkContactImport(b.ctx, { rows });
  assert.equal(look.ok, true, JSON.stringify(look));
  assert.deepEqual([look.rows, look.usual, look.known.map((k) => k.row)], [3, 'review', [1, 2]]);
  const byMail = look.known[0].candidates;
  assert.deepEqual(byMail.map((c) => [c.contactId, c.name, c.archived, c.why]), [[b.known, KNOWN.name, false, ['email']]]);
  assert.deepEqual(byMail[0].differs, [
    { field: 'name', file: 'Metallbau Muster', known: KNOWN.name },
    { field: 'address.zip', file: '8998', known: '8999' },
    { field: 'address.city', file: 'Neuprobe', known: 'Probedorf' },
  ]);
  assert.deepEqual(look.known[1].candidates[0].why, ['uid', 'name_zip']);
  assert.deepEqual(look.known[1].candidates[0].differs, [], 'equal apart from upper and lower case is no difference');
  assert.deepEqual(b.state(), before, 'a look writes nothing');
  // Asked twice it says the same and still writes nothing.
  assert.deepEqual(checkContactImport(b.ctx, { rows }), look);
  assert.deepEqual(b.state(), before);
});

test('the look and the import hold the same rows, rows of the same file included', () => {
  const b = book();
  const rows = [
    NEW,
    { name: 'Zweimal GmbH', email: 'doppelt@zweimal.example' },
    { name: 'Muster Metallbau Filiale', email: 'info@metallbau.example' },
    { name: 'Zweimal, GmbH', email: 'doppelt@zweimal.example' },
    { name: 'Neue Beispiel GmbH', address: { zip: '1999' } },
  ];
  const look = checkContactImport(b.ctx, { rows });
  assert.deepEqual(look.known.map((k) => k.row), [2, 3]);
  assert.deepEqual(look.known[1].candidates, []);
  assert.deepEqual(look.known[1].sameAsRows, [{ row: 1, why: ['email'] }]);
  const done = importContacts(b.ctx, { rows, idempotencyKey: 'look-1' });
  assert.deepEqual(done.duplicates.map((d) => d.row), look.known.map((k) => k.row));
  assert.equal(done.created, 3);
});

test('the look warns wider than the import holds: a row like an earlier row that is itself left out', () => {
  // Found by the independent check (26.12.2026): row 1 shares only the UID of row 0, and row 0 is a known contact.
  // The import leaves row 0 out, so nothing stands against row 1 and it is created. The look names both, on purpose:
  // whoever answers sees that the two rows of the file are one party.
  const b = book();
  const rows = [
    { name: 'Metallbau, neu geschrieben', email: KNOWN.email, vatNumber: 'CHE-999.333.444 MWST' },
    { name: 'Werkstatt Beispiel', email: 'werkstatt@beispiel.example', vatNumber: 'CHE-999.333.444 MWST' },
  ];
  const look = checkContactImport(b.ctx, { rows });
  assert.deepEqual(look.known.map((k) => k.row), [0, 1]);
  assert.deepEqual([look.known[1].candidates, look.known[1].sameAsRows], [[], [{ row: 0, why: ['uid'] }]]);
  const done = importContacts(b.ctx, { rows, idempotencyKey: 'wide-1' });
  assert.deepEqual([done.duplicates.map((d) => d.row), done.created], [[0], 1]);
  // With the answer the look asks for, the row stays out.
  const c = book();
  const said = importContacts(c.ctx, { rows, resolutions: [{ row: 0, action: 'skip' }, { row: 1, action: 'skip' }], idempotencyKey: 'wide-2' });
  assert.equal(said.created, 0);
});

test('a merged contact is named as the one that absorbed it, an archived one says so, and the setting is told', () => {
  const b = book();
  const twin = createContact(b.ctx, { partyRole: 'customer', name: 'Muster Metallbau', email: 'alt@metallbau.example' }).contact.id;
  const merged = getAction('contacts_merge').run(b.ctx, { workspaceId: b.workspaceId, sourceId: twin, targetId: b.known, idempotencyKey: 'm-1' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  const old = createContact(b.ctx, { partyRole: 'customer', name: 'Praxis Beispiel', email: 'praxis@beispiel.example' }).contact.id;
  const archived = getAction('archive_contact').run(b.ctx, { workspaceId: b.workspaceId, contactId: old, idempotencyKey: 'a-1' });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.equal(settingsSet(b.ctx, { key: 'contacts.import_duplicate', value: 'import', idempotencyKey: 's-1' }).ok, true);

  const look = checkContactImport(b.ctx, { rows: [{ name: 'Wieder da', email: 'alt@metallbau.example' }, { name: 'Praxis', email: 'praxis@beispiel.example' }] });
  assert.equal(look.usual, 'import');
  assert.deepEqual(look.known[0].candidates.map((c) => c.contactId), [b.known]);
  assert.deepEqual(look.known[1].candidates.map((c) => [c.contactId, c.archived]), [[old, true]]);
});

test('a file the import refuses is refused by the look the same way, and another book is never looked into (H-TENANT)', () => {
  const b = book();
  assert.equal(checkContactImport(b.ctx, { rows: 'x' }).error, 'invalid_import_format');
  assert.equal(checkContactImport(b.ctx, { rows: [NEW, null] }).error, 'invalid_import_format');
  const bad = checkContactImport(b.ctx, { rows: [NEW, { name: 'Falsch AG', paymentTermsDays: 'dreissig' }] });
  assert.deepEqual([bad.error, bad.row, bad.field], ['invalid_import_row', 1, 'paymentTermsDays']);
  assert.deepEqual([bad.error, bad.row], [importContacts(b.ctx, { rows: [NEW, { name: 'Falsch AG', paymentTermsDays: 'dreissig' }], idempotencyKey: 'bad-1' }).error, 1]);

  const other = newWorkspace(b.deps, 'Nachbar GmbH');
  const look = checkContactImport(other, { rows: [{ name: 'Fremd', email: KNOWN.email, vatNumber: KNOWN.vatNumber }] });
  assert.deepEqual(look.known, [], 'the same e-mail in another book is nobody known here');
});

test('through the registry the look answers the same, and asks for the right to read contacts, no more', () => {
  const b = book();
  const through = getAction('contacts_import_check').run(b.ctx, { workspaceId: b.workspaceId, rows: [{ name: 'Wer', email: KNOWN.email }] });
  assert.equal(through.ok, true, JSON.stringify(through));
  assert.deepEqual(through.known.map((k) => k.candidates[0].contactId), [b.known]);
  assert.equal(CAPABILITY_FOR_ACTION.contacts_import_check, CAPABILITY_FOR_ACTION.list_contacts, 'the look shows nothing the contact list does not');
  assert.equal(CAPABILITY_FOR_ACTION.contacts_import_check, 'read_master_data');
});

test('the look says what TILL holds for the known contact: mail, place, UID, role and the day of the last invoice', () => {
  const b = book();
  const rows = [{ name: 'Metallbau Muster', email: KNOWN.email }];
  const first = checkContactImport(b.ctx, { rows }).known[0].candidates[0];
  assert.deepEqual(
    [first.email, first.zip, first.city, first.vatNumber, first.partyRole, first.lastInvoiceDate],
    [KNOWN.email, '8999', 'Probedorf', KNOWN.vatNumber, 'customer', null],
  );
  const invoice = (id, workspaceId, contactId, status, day) =>
    b.store.db.prepare("INSERT INTO document (id, workspace_id, type, status, contact_id, issue_date, created_at) VALUES (?, ?, 'invoice', ?, ?, ?, ?)").run(id, workspaceId, status, contactId, day, b.AT);
  invoice('doc_a', b.workspaceId, b.known, 'issued', '2026-05-04');
  invoice('doc_b', b.workspaceId, b.known, 'paid', '2026-06-12');
  invoice('doc_c', b.workspaceId, b.known, 'draft', '2026-07-01');
  invoice('doc_d', b.workspaceId, b.known, 'cancelled', '2026-07-02');
  const before = b.state();
  assert.equal(checkContactImport(b.ctx, { rows }).known[0].candidates[0].lastInvoiceDate, '2026-06-12', 'a draft and a cancelled invoice do not count');
  assert.deepEqual(b.state(), before, 'still nothing written');

  // H-TENANT: an invoice of another book, even one that names this contact, is never read.
  const c = book();
  const other = newWorkspace(c.deps, 'Nachbar GmbH');
  c.store.db.prepare("INSERT INTO document (id, workspace_id, type, status, contact_id, issue_date, created_at) VALUES ('doc_y', ?, 'invoice', 'issued', ?, '2026-09-09', ?)").run(other.workspaceId, c.known, c.AT);
  assert.equal(checkContactImport(c.ctx, { rows }).known[0].candidates[0].lastInvoiceDate, null);
});

test('the day of the last invoice belongs to the sales side: without read_sales it stays blank, the rest is answered', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', 'imp-role');
  let n = 0;
  const own = (verb, input = {}) => {
    const r = getAction(verb).run(deps, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const known = own('create_contact', KNOWN).contact.id;
  deps.store.db.prepare("INSERT INTO document (id, workspace_id, type, status, contact_id, issue_date, created_at) VALUES ('doc_r', ?, 'invoice', 'issued', ?, '2026-06-12', '2026-06-12T08:00:00.000Z')").run(workspaceId, known);
  own('invite_member', { email: 'stamm@muster.example', role: own('define_role', { name: 'Nur Stammdaten', capabilities: ['read_master_data'] }).roleId });
  const memberId = own('list_members').members.find((m) => m.actorId === 'agent').memberId;
  const look = (capabilities, name) => {
    own('set_role', { memberId, role: own('define_role', { name, capabilities }).roleId });
    const r = getAction('contacts_import_check').run({ ...deps, actor: 'agent' }, { workspaceId, rows: [{ name: 'Metallbau Muster', email: KNOWN.email }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.known[0].candidates[0];
  };
  const master = look(['read_master_data'], 'Stamm');
  assert.deepEqual([master.contactId, master.email, master.lastInvoiceDate], [known, KNOWN.email, null]);
  assert.equal(look(['read_master_data', 'read_sales'], 'Stamm und Verkauf').lastInvoiceDate, '2026-06-12');
});

test('the look is open to a reader, the import itself is refused without the right and writes nothing', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', 'imp-refused');
  let n = 0;
  const own = (verb, input = {}) => {
    const r = getAction(verb).run(deps, { workspaceId, idempotencyKey: `r-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  own('invite_member', { email: 'stamm@muster.example', role: own('define_role', { name: 'Stamm', capabilities: ['read_master_data'] }).roleId });
  const memberId = own('list_members').members.find((m) => m.actorId === 'agent').memberId;
  own('set_role', { memberId, role: own('define_role', { name: 'Nur lesen', capabilities: ['read_master_data'] }).roleId });
  const rows = [{ name: 'Probe AG', partyRole: 'customer' }];
  const agent = { ...deps, actor: 'agent' };
  assert.equal(getAction('contacts_import_check').run(agent, { workspaceId, rows }).ok, true);
  const refused = getAction('contacts_import').run(agent, { workspaceId, rows, idempotencyKey: 'r-refused' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'permission_denied');
  assert.equal(deps.store.db.prepare('SELECT count(*) AS n FROM contact WHERE workspace_id = ?').get(workspaceId).n, 0);
});
