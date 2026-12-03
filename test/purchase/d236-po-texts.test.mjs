/**
 * D236 Einkauf (slice D), ek-po-texts (US-D02.30): a new order's header and footer text default from the workspace
 * settings `purchasing.header_text` / `purchasing.footer_text` (empty default: none), a text given on create wins,
 * and the order's own text is edited (or cleared) after without the default coming back.
 * All fixtures are synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Text Muster AG', `d236-texts-${key}`);
  const supplier = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Papier Muster GmbH', idempotencyKey: `${key}-v` }), 'vendor').contact.id;
  return { deps, workspaceId, supplier };
}

const create = (s, extra, key) =>
  must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.supplier, lines: [{ description: 'Papier A4', qty: 5, unitPriceRappen: 900 }], idempotencyKey: key, ...extra }), 'po_upsert');

test('ek-po-texts: by default a new order carries no header or footer text', () => {
  const s = seed('none');
  const r = create(s, {}, 'n-1');
  assert.equal(r.po.headerText, null);
  assert.equal(r.po.footerText, null);
});

test('ek-po-texts: the workspace texts fill a new order; a text given on create wins; edits stay the order\'s own', () => {
  const s = seed('def');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.header_text', value: 'Bitte bestätigen Sie den Liefertermin.', idempotencyKey: 'd-h' }), 'header');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.footer_text', value: 'Es gelten unsere Einkaufsbedingungen.', idempotencyKey: 'd-f' }), 'footer');
  const a = create(s, {}, 'd-1');
  assert.equal(a.po.headerText, 'Bitte bestätigen Sie den Liefertermin.');
  assert.equal(a.po.footerText, 'Es gelten unsere Einkaufsbedingungen.');

  const b = create(s, { headerText: 'Eilauftrag', footerText: null }, 'd-2');
  assert.equal(b.po.headerText, 'Eilauftrag', 'a text given on create wins');
  assert.equal(b.po.footerText, null, 'an explicit null on create keeps the order without the default');

  const edited = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, poId: a.poId, footerText: null, idempotencyKey: 'd-3' }), 'edit');
  assert.equal(edited.po.footerText, null, 'a cleared text does not come back on an edit');
  assert.equal(edited.po.headerText, 'Bitte bestätigen Sie den Liefertermin.');
});
