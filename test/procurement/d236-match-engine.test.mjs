/**
 * D236 Einkauf, match slice: the ONE three-way match engine (I04) with D02 `match_bill` as its facade. Written to
 * BITE on row counts and summed quantities, never on a returned `ok:true`:
 *
 *  - ek-use-two-matches: one tolerance and one table for both verbs; a bill matched through one verb is refused by
 *    the other (and by an older `po_match` row); a franc of a bill is counted once.
 *  - ek-match-tolerance: the registry pair decides both verbs; the U3 pin keeps the I04 pair for old books.
 *  - ek-match-multi-po: one bill over two orders splits its net ONCE (the shares sum to the bill).
 *  - ek-match-draft (e16): a draft previews, consumes only on post, gives back on void; a second draft whose
 *    quantity another bill took is released on post instead of double-billing.
 *  - ek-match-override: the override needs `purchasing.match_override` on both verbs and records who.
 *  - a refused match writes ZERO rows; §H-TENANT.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { pinMatchToleranceI04, pinMatchCurrencyBase, splitOnce } from '../../dist/core/procurement/index.js';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input */
const call = (deps, name, input) => getAction(name).run(deps, input);

/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
/** @param {any} res @param {string} code @param {string} what */
function refused(res, code, what) {
  assert.equal(res.ok, false, `${what} should be refused: ${JSON.stringify(res)}`);
  assert.equal(res.error, code, `${what}: wrong code (${JSON.stringify(res)})`);
  return res;
}

/** @param {any} deps @param {string} table @param {string} ws */
const count = (deps, table, ws) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ws).n;
/** @param {any} deps @param {string} ws @param {string} lineId */
const billed = (deps, ws, lineId) => deps.store.db.prepare('SELECT billed_qty FROM po_line WHERE workspace_id = ? AND id = ?').get(ws, lineId).billed_qty;
/** @param {any} deps @param {string} ws @param {string} poId */
const poStatus = (deps, ws, poId) => deps.store.db.prepare('SELECT status FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ws, poId).status;

const MATCH_TABLES = ['three_way_match', 'three_way_match_line', 'three_way_match_ext', 'three_way_match_po', 'po_bill_link', 'po_match'];
/** @param {any} deps @param {string} ws */
const snapshot = (deps, ws) => {
  /** @type {Record<string, number>} */
  const out = {};
  for (const t of MATCH_TABLES) out[t] = count(deps, t, ws);
  out.billed = deps.store.db.prepare('SELECT COALESCE(SUM(billed_qty), 0) AS n FROM po_line WHERE workspace_id = ?').get(ws).n;
  return out;
};

/** @param {any} deps @param {string} ws @param {string} key @param {unknown} value */
function setSetting(deps, ws, key, value) {
  deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-11-24T00:00:00.000Z', 'test') ON CONFLICT (workspace_id, key) DO UPDATE SET value_json = excluded.value_json")
    .run(ws, key, JSON.stringify(value));
}

/** @param {string} key */
function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf AG', `d236-${key}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'create_contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Schrauben', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'create_item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'location').location.id;
  return { deps, workspaceId, accId, vendor, item, location };
}

/** A sent order, fully received through D02, `qty` units at `unit` Rappen. @param {any} s @param {string} key @param {number} qty @param {number} unit */
function receivedPo(s, key, qty, unit, receive = qty) {
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty, unitPriceRappen: unit }], idempotencyKey: `${key}-po` }), 'po_upsert');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'po_send');
  const lineId = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: po.poId }).lines[0].id;
  if (receive > 0) must(call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: po.poId, locationId: s.location, lines: [{ poLineId: lineId, qty: receive }], idempotencyKey: `${key}-r` }), 'receipt_record');
  return { poId: po.poId, lineId };
}

/** A CHF bill (net, no VAT); posted unless `draft`. @param {any} s @param {string} key @param {number} net */
function bill(s, key, net, draft = false) {
  const id = must(
    call(s.deps, 'create_vendor_bill', { workspaceId: s.workspaceId, vendorId: s.vendor, billDate: '2026-03-05', amountMinor: net, amountIsGross: false, expenseAccountId: s.accId('6500'), idempotencyKey: `${key}-b` }),
    'create_vendor_bill',
  ).vendorBillId;
  if (!draft) must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: id, idempotencyKey: `${key}-bp` }), 'post_vendor_bill');
  return id;
}

// --- ek-use-two-matches + ek-match-tolerance -------------------------------------------------------

test('ek-use-two-matches: a bill of CHF 105 for CHF 100 expected gets the SAME answer from both verbs', () => {
  const s = seed('same');
  const a = receivedPo(s, 'a', 10, 1000); // CHF 100.00
  const b1 = bill(s, 'a', 10500);
  const before = snapshot(s.deps, s.workspaceId);
  refused(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: a.poId, billId: b1, idempotencyKey: 'a-mb' }), 'variance_exceeded', 'match_bill at 5 %');
  refused(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b1, poId: a.poId, idempotencyKey: 'a-tw' }), 'out_of_tolerance', 'I04 at 5 %');
  assert.deepEqual(snapshot(s.deps, s.workspaceId), before, 'both refusals wrote zero rows and billed nothing');

  // With the I04 pair pinned (CHF 10.00 floor) both verbs match it.
  setSetting(s.deps, s.workspaceId, 'purchasing.match_tolerance_floor_rappen', 1000);
  const ev = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId: b1 }), 'evaluate').evaluation;
  assert.equal(ev.status, 'matched');
  assert.equal(ev.toleranceMinor, 1000);
  must(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: a.poId, billId: b1, idempotencyKey: 'a-mb2' }), 'match_bill at the I04 floor');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 10);
});

test('ek-use-two-matches: a bill matched by match_bill is refused by I04 (and vice versa), billed once, never an exception', () => {
  const s = seed('cross');
  const a = receivedPo(s, 'x', 10, 1000);
  const b1 = bill(s, 'x', 10000);
  must(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: a.poId, billId: b1, idempotencyKey: 'x-mb' }), 'match_bill');
  assert.equal(count(s.deps, 'po_match', s.workspaceId), 0, 'the facade writes no po_match row');
  assert.equal(count(s.deps, 'three_way_match', s.workspaceId), 1);
  assert.equal(poStatus(s.deps, s.workspaceId, a.poId), 'closed', 'fully billed closes the order');
  const before = snapshot(s.deps, s.workspaceId);
  refused(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b1, idempotencyKey: 'x-tw' }), 'match_already_exists', 'I04 after match_bill');
  refused(call(s.deps, 'match_three_way_override', { workspaceId: s.workspaceId, billId: b1, idempotencyKey: 'x-two' }), 'match_already_exists', 'override after match_bill');
  assert.deepEqual(snapshot(s.deps, s.workspaceId), before, 'zero rows');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 10, 'billed exactly once');
  const exc = must(call(s.deps, 'match_three_way_exceptions', { workspaceId: s.workspaceId }), 'exceptions').exceptions;
  assert.equal(exc.length, 0, 'a bill matched in the editor is no exception (was nothing_received)');
  const ev = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId: b1 }), 'evaluate').evaluation;
  assert.equal(ev.status, 'already_matched');

  // The reverse gives back exactly what it took and reopens the order the match closed.
  const matchId = s.deps.store.db.prepare('SELECT id FROM three_way_match WHERE workspace_id = ?').get(s.workspaceId).id;
  must(call(s.deps, 'match_three_way_reverse', { workspaceId: s.workspaceId, matchId, idempotencyKey: 'x-rev' }), 'reverse');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 0);
  assert.equal(poStatus(s.deps, s.workspaceId, a.poId), 'received', 'the order the match closed is open again');
});

test('ek-use-two-matches: an older active po_match row still counts as the bill\'s match (U2)', () => {
  const s = seed('legacy');
  const a = receivedPo(s, 'l', 10, 1000);
  const b1 = bill(s, 'l', 10000);
  s.deps.store.db
    .prepare("INSERT INTO po_match (id, workspace_id, po_id, bill_id, status, qty_variance, price_variance_rappen, expected_base_rappen, bill_base_rappen, overridden_by, matched_at, created_at) VALUES ('pomatch_old', ?, ?, ?, 'matched', 0, 0, 10000, 10000, NULL, '2026-03-05', '2026-03-05')")
    .run(s.workspaceId, a.poId, b1);
  const before = snapshot(s.deps, s.workspaceId);
  refused(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b1, idempotencyKey: 'l-tw' }), 'match_already_exists', 'I04 over a po_match row');
  refused(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: a.poId, billId: b1, idempotencyKey: 'l-mb' }), 'already_matched', 'match_bill over its own older row');
  assert.deepEqual(snapshot(s.deps, s.workspaceId), before, 'zero rows');
  const gate = must(call(s.deps, 'match_status_for_bill', { workspaceId: s.workspaceId, billId: b1 }), 'status');
  assert.equal(gate.status, 'matched');
  assert.equal(gate.payGate.mark, 'matched');
  const rows = must(call(s.deps, 'match_three_way_exceptions', { workspaceId: s.workspaceId }), 'exc').exceptions;
  assert.equal(rows.length, 0);
});

test('ek-match-tolerance: the U3 pin writes the I04 pair for books with matches only, once', () => {
  const s = seed('pin');
  const other = mintWorkspace(s.deps, 'Leer AG', 'd236-pin-empty').workspaceId;
  const a = receivedPo(s, 'p', 10, 1000);
  const b1 = bill(s, 'p', 10000);
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b1, poId: a.poId, idempotencyKey: 'p-m' }), 'create');
  pinMatchToleranceI04(s.deps.store.db);
  pinMatchToleranceI04(s.deps.store.db);
  const rows = s.deps.store.db.prepare("SELECT workspace_id, key, value_json FROM workspace_setting WHERE key LIKE 'purchasing.match_tolerance%' ORDER BY key").all();
  assert.deepEqual(
    rows.map((/** @type {any} */ r) => [r.workspace_id, r.key, r.value_json]),
    [
      [s.workspaceId, 'purchasing.match_tolerance_bp', '200'],
      [s.workspaceId, 'purchasing.match_tolerance_floor_rappen', '1000'],
    ],
    'only the book with matches is pinned, to 200 bp and CHF 10.00, and a second run adds nothing',
  );
  assert.equal(s.deps.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE key LIKE 'purchasing.match_tolerance%'").get().n, 2, 'one history row per key');
  assert.equal(s.deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?').get(other).n >= 0, true);
  pinMatchCurrencyBase(s.deps.store.db);
  pinMatchCurrencyBase(s.deps.store.db);
  const cur = s.deps.store.db.prepare("SELECT workspace_id, value_json FROM workspace_setting WHERE key = 'purchasing.match_currency'").all();
  assert.deepEqual(cur.map((/** @type {any} */ r) => [r.workspace_id, r.value_json]), [[s.workspaceId, '"base"']], 'the book with orders keeps CHF, the empty book takes the new default');
});

// --- ek-match-multi-po ---------------------------------------------------------------------------

test('ek-match-multi-po: one bill over two orders splits its net ONCE and consumes both', () => {
  const s = seed('multi');
  const a = receivedPo(s, 'm1', 5, 1000); // CHF 50
  const b = receivedPo(s, 'm2', 3, 1000); // CHF 30
  const b1 = bill(s, 'm', 8001);
  const res = must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b1, poIds: [a.poId, b.poId], idempotencyKey: 'm-m' }), 'create');
  assert.deepEqual(res.match.poIds, [a.poId, b.poId]);
  const shares = s.deps.store.db.prepare('SELECT po_id, billed_share_base_rappen AS s FROM three_way_match_po WHERE workspace_id = ? ORDER BY rowid').all(s.workspaceId);
  assert.equal(shares.length, 2);
  assert.equal(shares.reduce((/** @type {number} */ t, /** @type {any} */ r) => t + r.s, 0), 8001, 'the shares sum to the bill net exactly: no franc twice');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 5);
  assert.equal(billed(s.deps, s.workspaceId, b.lineId), 3);
  // The second order cannot take the same bill again through the facade.
  const before = snapshot(s.deps, s.workspaceId);
  refused(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: b.poId, billId: b1, idempotencyKey: 'm-mb' }), 'already_matched', 'facade on the second order');
  assert.deepEqual(snapshot(s.deps, s.workspaceId), before, 'zero rows');
  // Both orders list the one match.
  for (const poId of [a.poId, b.poId]) {
    const list = must(call(s.deps, 'match_three_way_list', { workspaceId: s.workspaceId, poId }), 'list').matches;
    assert.equal(list.length, 1);
    assert.equal(list[0].id, res.match.id);
  }
});

test('splitOnce: largest remainder, the parts always sum to the total', () => {
  assert.deepEqual(splitOnce(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(splitOnce(8001, [5000, 3000]), [5001, 3000]);
  assert.equal(splitOnce(-10, [1, 2]).reduce((t, x) => t + x, 0), -10);
  assert.deepEqual(splitOnce(7, [0, 0]), [7, 0]);
});

// --- ek-match-draft (decision e16) -----------------------------------------------------------------

test('ek-match-draft: a draft previews, consumes only on post, and a voided draft gives back what it held', () => {
  const s = seed('draft');
  const a = receivedPo(s, 'd', 10, 1000);
  const draft = bill(s, 'd', 10000, true);
  const m = must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: draft, idempotencyKey: 'd-m' }), 'create on a draft');
  assert.equal(m.match.consumption, 'pending');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 0, 'a draft match consumes nothing');
  assert.equal(poStatus(s.deps, s.workspaceId, a.poId), 'received', 'and closes nothing');

  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: draft, idempotencyKey: 'd-post' }), 'post');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 10, 'posting the bill consumes the preview');
  assert.equal(poStatus(s.deps, s.workspaceId, a.poId), 'closed');
  const st = must(call(s.deps, 'match_status_for_bill', { workspaceId: s.workspaceId, billId: draft }), 'status');
  assert.equal(st.consumption, 'applied');

  // A second order and a draft that is voided: everything it held comes back.
  const b = receivedPo(s, 'd2', 4, 1000);
  const draft2 = bill(s, 'd2', 4000, true);
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: draft2, poId: b.poId, idempotencyKey: 'd2-m' }), 'create 2');
  must(call(s.deps, 'void_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: draft2, idempotencyKey: 'd2-void' }), 'void');
  assert.equal(billed(s.deps, s.workspaceId, b.lineId), 0);
  const after = must(call(s.deps, 'match_status_for_bill', { workspaceId: s.workspaceId, billId: draft2 }), 'status 2');
  assert.equal(after.status, 'reversed', 'the voided draft has no active match any more');
  // A posted then voided bill also gives back (the void seam reverses an applied match).
  const posted = bill(s, 'd3', 4000);
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: posted, poId: b.poId, idempotencyKey: 'd3-m' }), 'create 3');
  assert.equal(billed(s.deps, s.workspaceId, b.lineId), 4);
  must(call(s.deps, 'void_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: posted, idempotencyKey: 'd3-void' }), 'void posted');
  assert.equal(billed(s.deps, s.workspaceId, b.lineId), 0, 'a voided posted bill releases the order');
  assert.equal(poStatus(s.deps, s.workspaceId, b.poId), 'received');
});

test('ek-match-draft: two drafts previewing the same quantity never bill it twice', () => {
  const s = seed('stale');
  const a = receivedPo(s, 's', 10, 1000);
  const d1 = bill(s, 's1', 10000, true);
  const d2 = bill(s, 's2', 10000, true);
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: d1, idempotencyKey: 's1-m' }), 'preview 1');
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: d2, idempotencyKey: 's2-m' }), 'preview 2');
  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: d1, idempotencyKey: 's1-p' }), 'post 1');
  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: d2, idempotencyKey: 's2-p' }), 'post 2');
  assert.equal(billed(s.deps, s.workspaceId, a.lineId), 10, 'the received quantity is billed once, not twice');
  const st = must(call(s.deps, 'match_status_for_bill', { workspaceId: s.workspaceId, billId: d2 }), 'status');
  assert.equal(st.status, 'reversed', 'the stale preview is released on post');
  const rev = s.deps.store.db.prepare("SELECT reason FROM three_way_match WHERE workspace_id = ? AND bill_id = ? AND status = 'reversed'").get(s.workspaceId, d2);
  assert.equal(rev.reason, 'stale_on_post');
});

// --- ek-match-override -----------------------------------------------------------------------------

test('ek-match-override: without purchasing.match_override both verbs refuse, writing nothing; with it the record keeps who', () => {
  const s = seed('ovr');
  const a = receivedPo(s, 'o', 10, 1000);
  const b1 = bill(s, 'o', 13000);
  must(call(s.deps, 'invite_member', { workspaceId: s.workspaceId, email: 'einkauf@example.ch', role: 'bookkeeper', idempotencyKey: 'o-inv' }), 'invite');
  const role = must(call(s.deps, 'define_role', { workspaceId: s.workspaceId, name: 'Nur Abgleich', capabilities: ['manage_master_data', 'read_master_data', 'purchasing.match'], idempotencyKey: 'o-role' }), 'define_role');
  const seat = call(s.deps, 'list_members', { workspaceId: s.workspaceId }).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  must(call(s.deps, 'set_role', { workspaceId: s.workspaceId, memberId: seat.memberId, role: role.roleId }), 'set_role');
  s.deps.actor = 'agent';
  const before = snapshot(s.deps, s.workspaceId);
  refused(call(s.deps, 'match_bill', { workspaceId: s.workspaceId, poId: a.poId, billId: b1, override: true, idempotencyKey: 'o-1' }), 'permission_denied', 'facade override');
  refused(call(s.deps, 'match_three_way_override', { workspaceId: s.workspaceId, billId: b1, idempotencyKey: 'o-2' }), 'permission_denied', 'I04 override');
  assert.deepEqual(snapshot(s.deps, s.workspaceId), before, 'zero rows');
  s.deps.actor = 'studio';
  const forced = must(call(s.deps, 'match_three_way_override', { workspaceId: s.workspaceId, billId: b1, idempotencyKey: 'o-3' }), 'override');
  assert.equal(forced.match.overriddenBy, 'studio');
  const row = s.deps.store.db.prepare('SELECT overridden_by, status FROM three_way_match WHERE workspace_id = ?').get(s.workspaceId);
  assert.deepEqual([row.overridden_by, row.status], ['studio', 'overridden']);
});

// --- §H-TENANT ---------------------------------------------------------------------------------------

test('§H-TENANT: another workspace can neither evaluate, match nor link a bill', () => {
  const s = seed('ten');
  const a = receivedPo(s, 't', 10, 1000);
  const b1 = bill(s, 't', 10000);
  const other = mintWorkspace(s.deps, 'Fremd AG', 'd236-ten-b').workspaceId;
  refused(call(s.deps, 'match_three_way_evaluate', { workspaceId: other, billId: b1 }), 'not_found', 'cross evaluate');
  refused(call(s.deps, 'match_three_way_create', { workspaceId: other, billId: b1, poId: a.poId, idempotencyKey: 't-x' }), 'not_found', 'cross create');
  refused(call(s.deps, 'po_bill_links', { workspaceId: other, billId: b1 }), 'not_found', 'cross links');
  refused(call(s.deps, 'po_bill_draft', { workspaceId: other, poId: a.poId, idempotencyKey: 't-d' }), 'not_found', 'cross draft');
  for (const t of MATCH_TABLES) assert.equal(count(s.deps, t, other), 0, `${t}: nothing in the other book`);
  assert.equal(count(s.deps, 'vendor_bill', other), 0);
});
