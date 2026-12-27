// C00 US-C00.10, defect 3: a row of a contact file that looks like a known contact is no longer skipped without a choice.
// Counted on ROWS of the table, never on what the answer says. Invented data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createContact, importContacts } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, newWorkspace } from './support.mjs';

const KNOWN = { partyRole: 'customer', name: 'Muster Metallbau AG', email: 'info@metallbau.example' };
const TWIN = { ...KNOWN, name: 'Muster Metallbau Filiale' };
const NEW = { partyRole: 'customer', name: 'Neue Beispiel GmbH', email: 'post@neu.example' };

function book() {
  const { ctx, store, workspaceId, ...rest } = setup();
  const known = createContact(ctx, KNOWN).contact.id;
  const names = (ws = workspaceId) => store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? ORDER BY name').all(ws).map((r) => r.name);
  return { ctx, store, workspaceId, known, names, ...rest };
}

test('a row that looks known is held back by default, and made when somebody says so for this row', () => {
  const b = book();
  const first = importContacts(b.ctx, { rows: [TWIN, NEW], idempotencyKey: 'r-1' });
  assert.deepEqual([first.ok, first.created, first.skipped, first.duplicates], [true, 1, 1, [{ row: 0, candidateIds: [b.known] }]]);
  assert.equal('importedAnyway' in first, false);
  assert.deepEqual(b.names(), [KNOWN.name, NEW.name]);

  const second = importContacts(b.ctx, { rows: [TWIN], resolutions: [{ row: 0, action: 'import' }], idempotencyKey: 'r-2' });
  assert.deepEqual([second.created, second.skipped, second.duplicates, second.importedAnyway], [1, 0, [], [{ row: 0, candidateIds: [b.known] }]]);
  assert.deepEqual(b.names(), [KNOWN.name, TWIN.name, NEW.name].sort());

  // The same call again makes nothing.
  assert.deepEqual(importContacts(b.ctx, { rows: [TWIN], resolutions: [{ row: 0, action: 'import' }], idempotencyKey: 'r-2' }), second);
  assert.equal(b.names().length, 3);
});

test('skip leaves out a row that looks new, and says so in the count only', () => {
  const b = book();
  const said = importContacts(b.ctx, { rows: [NEW, TWIN], resolutions: [{ row: 0, action: 'skip' }], idempotencyKey: 's-1' });
  assert.deepEqual([said.created, said.skipped, said.duplicates.map((d) => d.row)], [0, 2, [1]]);
  assert.deepEqual(b.names(), [KNOWN.name]);
});

test('contacts.import_duplicate = import makes every such row, a single row can still be left out, and another book is untouched', () => {
  const b = book();
  const other = newWorkspace(b.deps, 'Nachbar GmbH').workspaceId;
  const elsewhere = b.names(other);
  assert.equal(settingsSet(b.ctx, { key: 'contacts.import_duplicate', value: 'import', idempotencyKey: 'set-1' }).ok, true);
  const all = importContacts(b.ctx, { rows: [TWIN, TWIN, TWIN], resolutions: [{ row: 1, action: 'skip' }], idempotencyKey: 'i-1' });
  assert.deepEqual([all.created, all.skipped, all.importedAnyway.map((d) => d.row)], [2, 1, [0, 2]]);
  assert.equal(b.names().length, 3);
  assert.deepEqual(b.names(other), elsewhere);
});

test('a resolution that fits no row, a doubled one and another word are refused before anything is written', () => {
  const b = book();
  for (const resolutions of ['import', [{ row: 5, action: 'import' }], [{ row: -1, action: 'skip' }], [{ row: 0, action: 'merge_later' }], [{ row: 0, action: 'import' }, { row: 0, action: 'skip' }], [null]]) {
    const said = importContacts(b.ctx, { rows: [NEW], resolutions, idempotencyKey: `x-${JSON.stringify(resolutions)}` });
    assert.deepEqual([said.ok, said.error, said.field], [false, 'invalid_input', 'resolutions'], JSON.stringify(resolutions));
  }
  assert.deepEqual(b.names(), [KNOWN.name]);
});
