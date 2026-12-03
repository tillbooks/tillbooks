// D236 Einkauf (REQ): requests for quotation (decision e10: a draft PO, linked, never a new document type).
// ek-rfq-alternatives (copy a draft to another supplier), ek-rfq-compare (line by line in CHF base, the
// cheapest named), ek-rfq-close-others (cancel by default, keep on request), ek-rfq-print (the title seam). All
// off by default: a refusal writes zero rows. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { poDocumentTitle } from '../../dist/core/procurement/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Schreinerei Muster', `rfq-${key}`);
  const run = (name, input) => call(deps, name, { workspaceId, ...input });
  const vendor = (name, k) => must(run('create_contact', { partyRole: 'vendor', name, idempotencyKey: `${key}-${k}` }), 'vendor').contact.id;
  const a = vendor('Holzhandel Beispiel AG', 'va');
  const b = vendor('Sägerei Muster GmbH', 'vb');
  const board = must(run('create_item', { name: 'Eichenbrett 2 m', defaultUnitPriceMinor: 9000, idempotencyKey: `${key}-i1` }), 'item').item.id;
  const glue = must(run('create_item', { name: 'Holzleim 1 kg', defaultUnitPriceMinor: 1500, idempotencyKey: `${key}-i2` }), 'item').item.id;
  const price = (sup, item, rappen, k) => must(run('supplier_price_upsert', { supplierContactId: sup, itemId: item, priceRappen: rappen, validFrom: '2026-01-01', idempotencyKey: `${key}-${k}` }), 'price');
  price(a, board, 4000, 'p1');
  price(a, glue, 900, 'p2');
  price(b, board, 3600, 'p3');
  price(b, glue, 1100, 'p4');
  const origin = must(run('po_upsert', { supplierContactId: a, lines: [{ itemId: board, qty: 10 }, { itemId: glue, qty: 4 }], idempotencyKey: `${key}-po` }), 'po').poId;
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  let n = 0;
  const set = (k, value) => {
    n += 1;
    must(run('settings_set', { key: k, value, reason: 'Testfall', idempotencyKey: `${key}-set-${n}` }), `set ${k}`);
  };
  return { deps, workspaceId, run, a, b, board, glue, origin, count, set };
}

test('ek-rfq-alternatives: off by default, refused alternatives_off and nothing is written', () => {
  const s = seed('off');
  const pos = s.count('purchase_order');
  const r = s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'off-alt' });
  assert.equal(r.error, 'alternatives_off');
  assert.equal(s.count('purchase_order'), pos);
  assert.equal(s.count('po_rfq_member'), 0);
});

test('ek-rfq-alternatives + compare: the copy carries the other supplier price; compare names the cheapest per line', () => {
  const s = seed('cmp');
  s.set('purchasing.alternatives', true);
  const alt = must(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'cmp-alt' }), 'alt');
  // A retry with the same key mints no second draft.
  must(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'cmp-alt' }), 'replay');
  assert.equal(s.count('po_rfq_member'), 2);
  assert.equal(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'cmp-alt-2' }).error, 'supplier_already_asked');
  const cmp = must(s.run('po_alternatives_compare', { poId: alt.alternativePoId }), 'compare');
  assert.equal(cmp.members.length, 2);
  const board = cmp.lines.find((l) => l.itemId === s.board);
  const glue = cmp.lines.find((l) => l.itemId === s.glue);
  assert.equal(board.cheapestPoId, alt.alternativePoId, 'board: 36.00 at B beats 40.00 at A');
  assert.equal(glue.cheapestPoId, s.origin, 'glue: 9.00 at A beats 11.00 at B');
  // The alternative is not counted as incoming a second time.
  s.deps.store.db.prepare('UPDATE item SET track_stock = 1, reorder_point_qty = 5 WHERE id = ?').run(s.board);
  const line = must(s.run('reorder_list', { includeDismissed: true }), 'list');
  assert.equal(line.count, 0, '10 on the origin draft cover the point 5; the copy does not double it');
});

test('po_rfq_list: the open groups in the compare shape; a closed group leaves the list unless includeClosed', () => {
  const s = seed('ls');
  s.set('purchasing.alternatives', true);
  const alt = must(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'ls-alt' }), 'alt');
  const open = must(s.run('po_rfq_list', {}), 'list');
  assert.equal(open.groups.length, 1);
  assert.equal(open.groups[0].members.length, 2);
  must(s.run('po_alternative_choose', { poId: alt.alternativePoId, idempotencyKey: 'ls-ch' }), 'choose');
  assert.equal(must(s.run('po_rfq_list', {}), 'list').groups.length, 0);
  assert.equal(must(s.run('po_rfq_list', { includeClosed: true }), 'list').groups.length, 1);
});

test('ek-rfq-close-others: ordering one cancels the others by default; keep leaves them open', () => {
  const s = seed('cl');
  s.set('purchasing.alternatives', true);
  const alt = must(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'cl-alt' }), 'alt');
  const chosen = must(s.run('po_alternative_choose', { poId: alt.alternativePoId, idempotencyKey: 'cl-ch' }), 'choose');
  assert.deepEqual(chosen.cancelledPoIds, [s.origin]);
  const status = (id) => s.deps.store.db.prepare('SELECT status FROM purchase_order WHERE id = ?').get(id).status;
  assert.equal(status(s.origin), 'cancelled');
  assert.equal(status(alt.alternativePoId), 'draft', 'the chosen request stays a draft until a person sends it');
  assert.equal(s.run('po_alternative_choose', { poId: alt.alternativePoId, idempotencyKey: 'cl-ch-2' }).error, 'alternatives_closed');

  const k = seed('kp');
  k.set('purchasing.alternatives', true);
  const alt2 = must(k.run('po_alternative_create', { poId: k.origin, supplierContactId: k.b, idempotencyKey: 'kp-alt' }), 'alt');
  const kept = must(k.run('po_alternative_choose', { poId: k.origin, others: 'keep', idempotencyKey: 'kp-ch' }), 'keep');
  assert.deepEqual(kept.cancelledPoIds, []);
  assert.equal(k.deps.store.db.prepare('SELECT status FROM purchase_order WHERE id = ?').get(alt2.alternativePoId).status, 'draft');
});

test('ek-rfq-compare: cheapest_per_line leaves each line on its cheapest request', () => {
  const s = seed('pl');
  s.set('purchasing.alternatives', true);
  const alt = must(s.run('po_alternative_create', { poId: s.origin, supplierContactId: s.b, idempotencyKey: 'pl-alt' }), 'alt');
  const r = must(s.run('po_alternative_choose', { poId: s.origin, mode: 'cheapest_per_line', idempotencyKey: 'pl-ch' }), 'choose');
  assert.deepEqual(r.cancelledPoIds, []);
  const items = (id) => s.deps.store.db.prepare('SELECT item_id FROM po_line WHERE po_id = ?').all(id).map((x) => x.item_id);
  assert.deepEqual(items(s.origin), [s.glue]);
  assert.deepEqual(items(alt.alternativePoId), [s.board]);
});

test('ek-rfq-print: a draft is titled Anfrage only while purchasing.rfq_documents is on; a sent order is Bestellung', () => {
  const s = seed('pr');
  const ctx = makeContext(s.deps.store, { workspaceId: s.workspaceId, actor: 'studio', clock: s.deps.clock, ids: s.deps.ids });
  assert.equal(poDocumentTitle(ctx, s.origin), null);
  s.set('purchasing.rfq_documents', true);
  assert.equal(poDocumentTitle(ctx, s.origin), 'Anfrage');
  must(s.run('po_send', { poId: s.origin, idempotencyKey: 'pr-send' }), 'send');
  assert.equal(poDocumentTitle(ctx, s.origin), 'Bestellung');
});

test('§H-TENANT: another workspace can neither copy, compare nor close this request', () => {
  const s = seed('t');
  s.set('purchasing.alternatives', true);
  const { workspaceId: other } = mintWorkspace(s.deps, 'Andere AG', 'rfq-t-other');
  must(call(s.deps, 'settings_set', { workspaceId: other, key: 'purchasing.alternatives', value: true, reason: 'Testfall', idempotencyKey: 't-o-set' }), 'set');
  assert.equal(call(s.deps, 'po_alternative_create', { workspaceId: other, poId: s.origin, supplierContactId: s.b, idempotencyKey: 't-x' }).error, 'not_found');
  assert.equal(call(s.deps, 'po_alternatives_compare', { workspaceId: other, poId: s.origin }).error, 'not_found');
  assert.equal(call(s.deps, 'po_alternative_choose', { workspaceId: other, poId: s.origin, idempotencyKey: 't-y' }).error, 'not_found');
});
