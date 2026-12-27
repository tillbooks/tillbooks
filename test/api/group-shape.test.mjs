/**
 * A group of fields that came as something else is refused, and what is stored stays (25.12.2026).
 *
 * `update_contact { patch: { address: 'Musterweg 1, 8000 Zürich' } }` answered ok and emptied the stored address. The
 * check stands in the shared dispatch, so it is asked here through both doors and over EVERY verb whose
 * schema declares a group below the top level. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { updateContact } from '../../dist/core/sales/contact.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from './support.mjs';

const ADDRESS = { street: 'Musterweg', houseNo: '1', zip: '8000', city: 'Zürich', country: 'CH' };
const UNREADABLE = ['Beispielgasse 2, 3000 Bern', ['Beispielgasse 2'], 7, true];
/** @type {[string, (deps: any, verb: string, input: any) => any][]} */
const DOORS = [
  ['MCP', (deps, verb, input) => JSON.parse(/** @type {any} */ (callTool(deps, verb, input)).content[0].text)],
  ['REST', (deps, verb, input) => handleRest(verb, input, deps).body],
];
let n = 0;
const key = () => `gs-${(n += 1)}`;

function book(actor = 'studio') {
  const deps = { ...freshDeps(), actor };
  const { workspaceId } = mintWorkspace(deps);
  const run = (/** @type {string} */ verb, /** @type {any} */ input) => /** @type {any} */ (getAction(verb)?.run(deps, { workspaceId, idempotencyKey: key(), ...input }));
  const contactId = run('create_contact', { partyRole: 'customer', name: 'Muster AG', address: ADDRESS }).contact.id;
  const stored = () => run('get_contact', { contactId }).contact;
  return { deps, workspaceId, run, contactId, stored };
}

test('update_contact refuses an address it cannot read, on both doors, and changes nothing', () => {
  const b = book();
  for (const [door, call] of DOORS) {
    for (const address of UNREADABLE) {
      const r = call(b.deps, 'update_contact', { workspaceId: b.workspaceId, contactId: b.contactId, patch: { name: 'Anders AG', address }, idempotencyKey: key() });
      assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'patch.address'], `${door} ${JSON.stringify(address)}`);
      assert.deepEqual([b.stored().name, b.stored().address], ['Muster AG', ADDRESS]);
    }
  }
});

test('update_contact: null and an empty group empty it, a readable one is stored', () => {
  const b = book();
  const patch = (/** @type {any} */ address) => b.run('update_contact', { contactId: b.contactId, patch: { address } });
  assert.equal(patch({ ...ADDRESS, houseNo: '3' }).contact.address.houseNo, '3');
  for (const empty of [null, {}]) {
    assert.equal(patch(ADDRESS).ok, true);
    assert.equal(patch(empty).contact.address, null);
  }
});

test('the engine’s own callers meet the same refusal', () => {
  const b = book();
  const ctx = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'studio', clock: b.deps.clock, ids: b.deps.ids });
  for (const address of UNREADABLE) assert.equal(updateContact(ctx, { contactId: b.contactId, patch: { address: /** @type {any} */ (address) } }).ok, false);
  assert.deepEqual(b.stored().address, ADDRESS);
});

test('create_contact, contacts_import and set_creditor_profile store nothing of an address they cannot read', () => {
  const b = book();
  const count = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM contact').get().n;
  const before = count();
  for (const address of UNREADABLE) {
    const made = b.run('create_contact', { partyRole: 'customer', name: 'Beispiel AG', address });
    assert.deepEqual([made.error, made.field], ['invalid_input', 'address']);
    const rows = [{ name: 'Eins AG', address: ADDRESS }, { name: 'Zwei AG', address }];
    const imported = b.run('contacts_import', { rows });
    assert.deepEqual([imported.error, imported.field], ['invalid_input', 'rows[1].address']);
    const creditor = b.run('set_creditor_profile', { creditorName: 'Muster AG', address });
    assert.deepEqual([creditor.error, creditor.field], ['invalid_input', 'address']);
  }
  assert.equal(count(), before);
});

test('an address that names none of its fields is refused by the engine too, where no unknown name is asked about', () => {
  const b = book();
  const ctx = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'studio', clock: b.deps.clock, ids: b.deps.ids });
  const r = /** @type {any} */ (updateContact(ctx, { contactId: b.contactId, patch: { address: /** @type {any} */ ({ strasse: 'Beispielgasse' }) } }));
  assert.deepEqual([r.error, r.field, b.stored().address], ['invalid_input', 'patch.address', ADDRESS]);
});

test('roles and segments that are no list are refused, and the stored ones stay', () => {
  const b = book();
  b.run('update_contact', { contactId: b.contactId, patch: { roles: ['kunde'], segments: ['stamm'] } });
  for (const field of ['roles', 'segments']) {
    for (const value of ['partner', '', 7, { a: 1 }, null]) {
      const r = b.run('update_contact', { contactId: b.contactId, patch: { [field]: value } });
      assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', field], JSON.stringify(value));
      const imported = b.run('contacts_import', { rows: [{ name: 'Zwei AG', [field]: value }] });
      if (value !== null) assert.equal(imported.ok, false, JSON.stringify(value));
    }
  }
  assert.deepEqual([b.stored().roles, b.stored().segments], [['kunde'], ['stamm']]);
  assert.equal(b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM contact WHERE roles LIKE '%\"p\"%' OR segments LIKE '%\"p\"%'").get().n, 0);
});

test('quotes_update refuses lines that are no list, and the quote keeps its own', () => {
  const b = book();
  const made = b.run('quotes_create', { contactId: b.contactId, currency: 'CHF', lines: [{ description: 'Muster', quantityMilli: 1000, unitPriceMinor: 10000 }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  const quoteId = made.document.id;
  const lines = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM document_line WHERE document_id = ?').get(quoteId).n;
  assert.equal(lines(), 1);
  for (const value of [{ description: 'B' }, '', 'B', 7, true, null]) {
    const r = b.run('quotes_update', { quoteId, patch: { lines: value } });
    assert.deepEqual([r.ok, r.error, r.field, lines()], [false, 'invalid_input', 'patch.lines', 1], JSON.stringify(value));
  }
  assert.equal(b.run('quotes_update', { quoteId, patch: { intro: 'Guten Tag' } }).ok, true);
  assert.equal(lines(), 1);
});

/** Every declared group below the top level of a verb, with an input that holds text in its place. */
function* groups(/** @type {any} */ spec, /** @type {string} */ path, /** @type {(x: any) => any} */ wrap) {
  for (const [name, child] of Object.entries(spec.properties ?? {})) {
    const at = path === '' ? name : `${path}.${name}`;
    const put = (/** @type {any} */ x) => wrap({ [name]: x });
    if (path !== '' && child.type === 'object' && child.properties !== undefined) yield { at, input: put('one line of text') };
    if (child.type === 'object') yield* groups(child, at, put);
    if (child.type === 'array' && child.items?.type === 'object') yield* groups(child.items, `${at}[0]`, (/** @type {any} */ x) => put([x]));
  }
}

test('every verb with a group of fields inside another refuses text in its place, by its path', () => {
  const b = book();
  let asked = 0;
  for (const action of ACTIONS) {
    for (const { at, input } of groups(action.inputSchema, '', (x) => x)) {
      const r = /** @type {any} */ (action.run(b.deps, { workspaceId: b.workspaceId, ...input }));
      assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', at], action.name);
      asked += 1;
    }
  }
  assert.ok(asked >= 10, `asked ${asked}`);
});
