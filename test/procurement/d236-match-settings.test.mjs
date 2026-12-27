/**
 * D236 Einkauf, match slice: every behaviour of the one match engine is a setting with a default (D172), and each
 * default and each alternative is asserted here on the figures the engine decides on.
 *
 *  - ek-match-fx (e14): `purchasing.match_currency` document (new books) | base (pinned for old books).
 *  - ek-match-vat (N25): `purchasing.match_vat_check` flag | off; a flag, never a hold.
 *  - ek-match-charges (N26): `purchasing.bill_charges` variance | split | landed_cost.
 *  - ek-match-policy (e4): `purchasing.bill_control` received | ordered.
 *  - ek-use-match-price: `purchasing.match_price_basis` order | receipt.
 *  - ek-use-pay-gate (e3): `purchasing.match_pay_gate` show | hold, through the A18 seam.
 *  - ek-match-capture: `purchasing.capture_proposes_po` off | on (a proposal, never a match).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { matchPayGate, matchHoldRefusal } from '../../dist/core/procurement/index.js';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input */
const call = (deps, name, input) => getAction(name).run(deps, input);
/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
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
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf AG', `d236s-${key}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Kabel', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'location').location.id;
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  return { deps, workspaceId, accId, vendor, item, location };
}

/** @param {any} s @param {string} key @param {Record<string, unknown>} line @param {number} receive @param {Record<string, unknown>} extra */
function po(s, key, line, receive, extra = {}) {
  const p = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, ...line }], idempotencyKey: `${key}-po`, ...extra }), 'po_upsert');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: `${key}-send` }), 'po_send');
  const lineId = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId }).lines[0].id;
  if (receive > 0) must(call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: p.poId, locationId: s.location, lines: [{ poLineId: lineId, qty: receive }], idempotencyKey: `${key}-r` }), 'receipt_record');
  return { poId: p.poId, lineId };
}

/** @param {any} s @param {string} key @param {Record<string, unknown>} fields */
function bill(s, key, fields, post = true) {
  const id = must(
    call(s.deps, 'create_vendor_bill', { workspaceId: s.workspaceId, vendorId: s.vendor, billDate: '2026-03-05', amountIsGross: false, expenseAccountId: s.accId('6500'), idempotencyKey: `${key}-b`, ...fields }),
    'create_vendor_bill',
  ).vendorBillId;
  if (post) must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: id, idempotencyKey: `${key}-bp` }), 'post');
  return id;
}

/** @param {any} s @param {string} billId @param {Record<string, unknown>} extra */
const evaluate = (s, billId, extra = {}) => must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId, ...extra }), 'evaluate').evaluation;

test('ek-match-fx: a EUR order and its EUR bill compare in EUR (document); a book pinned to base reads the rate move as a variance', () => {
  const s = seed('fx');
  must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '0.9500', asOf: '2026-07-16', idempotencyKey: 'fx-r' }), 'rate');
  const a = po(s, 'fx', { qty: 10, unitPriceRappen: 10000 }, 10, { currency: 'EUR' }); // EUR 1000.00
  // The bill is EUR 1000.00 exactly, at a rate 3 % higher: CHF 980 against CHF 950 expected.
  const b = bill(s, 'fx', { currency: 'EUR', amountMinor: 100000, fxRate: '0.9800' }, false);
  const doc = evaluate(s, b);
  assert.equal(doc.matchCurrency, 'EUR');
  assert.equal(doc.valueVarianceMinor, 0, 'no variance in the document currency');
  assert.equal(doc.status, 'matched');
  assert.equal(doc.billConvertible, true, 'a foreign DRAFT is matchable in its own currency');
  assert.equal(doc.totalExpectedRappen, 95000, 'the CHF figures ride along');
  assert.equal(doc.totalBilledRappen, 98000);

  setSetting(s.deps, s.workspaceId, 'purchasing.match_currency', 'base');
  const base = evaluate(s, b);
  assert.equal(base.matchCurrency, 'CHF');
  assert.equal(base.valueVarianceMinor, 3000, 'in CHF the rate move is a 3 % variance');
  assert.equal(base.status, 'variance');
  assert.equal(a.poId.length > 0, true);
});

test('ek-match-vat: 2.6 % billed against an 8.1 % order line is flagged (never held); off checks nothing', () => {
  const s = seed('vat');
  po(s, 'vat', { qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }, 10);
  const b = bill(s, 'vat', { amountMinor: 10000, taxCode: 'VST-M26' });
  const ev = evaluate(s, b);
  assert.equal(ev.vat.status, 'mismatch');
  assert.deepEqual(ev.vat.expectedTaxCodes, ['VST-M']);
  assert.equal(ev.status, 'matched', 'the VAT flag never holds the match');
  setSetting(s.deps, s.workspaceId, 'purchasing.match_vat_check', 'off');
  assert.equal(evaluate(s, b).vat.status, 'off');

  const s2 = seed('vat2');
  po(s2, 'v2', { qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }, 10);
  const same = bill(s2, 'v2', { amountMinor: 10000, taxCode: 'VST-M' });
  assert.equal(evaluate(s2, same).vat.status, 'ok');
});

test('ek-match-charges: freight on the bill is a variance by default, set apart under split, proposed as landed cost under landed_cost', () => {
  const s = seed('chg');
  po(s, 'chg', { qty: 10, unitPriceRappen: 1000 }, 10); // CHF 100
  const b = bill(s, 'chg', { amountMinor: 11500 }); // CHF 115 = 100 goods + 15 freight
  const def = evaluate(s, b, { chargesNetRappen: 1500 });
  assert.equal(def.chargesMinor, 0, 'variance (default): the input is ignored');
  assert.equal(def.status, 'variance');
  setSetting(s.deps, s.workspaceId, 'purchasing.bill_charges', 'split');
  const split = evaluate(s, b, { chargesNetRappen: 1500 });
  assert.equal(split.chargesMinor, 1500);
  assert.equal(split.totalBilledMinor, 10000);
  assert.equal(split.status, 'matched');
  assert.equal(split.landedCostProposal, null);
  setSetting(s.deps, s.workspaceId, 'purchasing.bill_charges', 'landed_cost');
  const lc = evaluate(s, b, { chargesNetRappen: 1500 });
  assert.deepEqual(lc.landedCostProposal, { amountMinor: 1500, currency: 'CHF' });
  const m = must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b, chargesNetRappen: 1500, idempotencyKey: 'chg-m' }), 'create with charges');
  assert.equal(m.match.totalBilledMinor, 10000);
  const ext = s.deps.store.db.prepare('SELECT charges_minor FROM three_way_match_ext WHERE workspace_id = ?').get(s.workspaceId);
  assert.equal(ext.charges_minor, 1500, 'the freight set apart is on the record');
});

test('ek-match-policy: a service with no receipt is matched against the ordered quantity only under ordered', () => {
  const s = seed('pol');
  const a = po(s, 'pol', { qty: 4, unitPriceRappen: 25000 }, 0); // CHF 1000, nothing received
  const b = bill(s, 'pol', { amountMinor: 100000 });
  assert.equal(evaluate(s, b).status, 'no_candidate_po', 'received (default): no order has anything to bill');
  assert.equal(evaluate(s, b, { poId: a.poId }).status, 'nothing_received', 'received (default): a bill before the receipt is refused');
  setSetting(s.deps, s.workspaceId, 'purchasing.bill_control', 'ordered');
  const ev = evaluate(s, b);
  assert.equal(ev.status, 'matched');
  assert.equal(ev.billControl, 'ordered');
  must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: b, idempotencyKey: 'pol-m' }), 'create');
  const billed = s.deps.store.db.prepare('SELECT billed_qty FROM po_line WHERE workspace_id = ? AND id = ?').get(s.workspaceId, a.lineId).billed_qty;
  assert.equal(billed, 4);
});

test('ek-use-match-price: receipt prices the received quantity at the cost the receipt froze', () => {
  const s = seed('price');
  const p = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 10, unitPriceRappen: 1000 }], idempotencyKey: 'pr-po' }), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'pr-send' }), 'send');
  const lineId = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId }).lines[0].id;
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: p.poId, receivedAt: '2026-03-04', defaultLocationId: s.location, idempotencyKey: 'pr-gc' }), 'gr').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: [{ op: 'add', poLineId: lineId, qty: 10 }], idempotencyKey: 'pr-gl' }), 'gr lines');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: 'pr-gp' }), 'gr post');
  // A later price change on the order (as an amendment would make): CHF 12.00 instead of the CHF 10.00 received.
  // An amendment re-writes the micro price and the line totals with the unit (poAmendment), and the match reads the totals.
  s.deps.store.db
    .prepare('UPDATE po_line SET unit_price_rappen = 1200, unit_price_base_rappen = 1200, unit_price_micro = 12000000, line_total_rappen = 12000, line_total_base_rappen = 12000 WHERE workspace_id = ? AND id = ?')
    .run(s.workspaceId, lineId);
  const b = bill(s, 'price', { amountMinor: 10000 });
  const order = evaluate(s, b);
  assert.equal(order.totalExpectedMinor, 12000, 'order (default): the live order price');
  assert.equal(order.status, 'variance');
  setSetting(s.deps, s.workspaceId, 'purchasing.match_price_basis', 'receipt');
  const rec = evaluate(s, b);
  assert.equal(rec.totalExpectedMinor, 10000, 'receipt: the frozen cost of the receipt');
  assert.equal(rec.status, 'matched');
});

test('ek-use-pay-gate: show marks and never blocks; hold keeps a linked bill with a price variance until an override', () => {
  const s = seed('gate');
  const a = po(s, 'gate', { qty: 10, unitPriceRappen: 1000 }, 10);
  const b = bill(s, 'gate', { amountMinor: 13000 });
  const db = s.deps.store.db;
  // Not linked to an order: no mark, never held.
  assert.deepEqual(matchPayGate(db, s.workspaceId, b).mark, 'none');
  db.prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, source, created_by, created_at) VALUES (?, ?, ?, '[]', 'draft_from_po', 'studio', '2026-03-05')").run(s.workspaceId, b, a.poId);
  const show = matchPayGate(db, s.workspaceId, b);
  assert.deepEqual([show.mode, show.mark, show.hold], ['show', 'variance', false], 'show (default): marked, not held');
  assert.equal(matchHoldRefusal(db, s.workspaceId, b), undefined);
  const listed = must(call(s.deps, 'list_payable', { workspaceId: s.workspaceId }), 'payable list');
  const item = listed.items.find((/** @type {any} */ i) => i.billId === b);
  assert.equal(item.matchGate.mark, 'variance', 'the payment run shows the mark');
  // The bills' work list says the same (US-A17.39): marked and to be paid, then held, and free again after the override.
  const work = () => must(call(s.deps, 'list_vendor_bills', { workspaceId: s.workspaceId, worklist: true, payWithinDays: 366 }), 'bills').bills.find((/** @type {any} */ x) => x.id === b).work;
  assert.deepEqual([work().step, work().differsFromOrder], ['pay', true]);

  setSetting(s.deps, s.workspaceId, 'purchasing.match_pay_gate', 'hold');
  const hold = matchPayGate(db, s.workspaceId, b);
  assert.equal(hold.hold, true);
  const refusal = matchHoldRefusal(db, s.workspaceId, b);
  assert.equal(refusal?.error, 'match_variance_held');
  const st = must(call(s.deps, 'match_status_for_bill', { workspaceId: s.workspaceId, billId: b }), 'status');
  assert.equal(st.payGate.hold, true);
  assert.equal(work().step, 'held');

  must(call(s.deps, 'match_three_way_override', { workspaceId: s.workspaceId, billId: b, idempotencyKey: 'gate-o' }), 'override');
  const after = matchPayGate(db, s.workspaceId, b);
  assert.deepEqual([after.mark, after.hold], ['overridden', false], 'an override releases the hold');
  assert.deepEqual([work().step, work().differsFromOrder], ['pay', undefined]);

  // D100: a quantity-only gap (nothing received) never holds.
  const s2 = seed('gate2');
  const a2 = po(s2, 'g2', { qty: 10, unitPriceRappen: 1000 }, 0);
  const b2 = bill(s2, 'g2', { amountMinor: 10000 });
  s2.deps.store.db.prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, source, created_by, created_at) VALUES (?, ?, ?, '[]', 'draft_from_po', 'studio', '2026-03-05')").run(s2.workspaceId, b2, a2.poId);
  setSetting(s2.deps, s2.workspaceId, 'purchasing.match_pay_gate', 'hold');
  const q = matchPayGate(s2.deps.store.db, s2.workspaceId, b2);
  assert.deepEqual([q.mark, q.hold], ['nothing_received', false]);
});

test('D340 bills-fix, parked: a bill of an order is not corrected in one step, drafted from it or matched to it; the goods are billed once', () => {
  const s = seed('fix');
  const a = po(s, 'fix', { qty: 10, unitPriceRappen: 1000 }, 10);
  setSetting(s.deps, s.workspaceId, 'bills.correct_booked', 'booking_day');
  const ws = { workspaceId: s.workspaceId };
  const db = s.deps.store.db;
  const refused = (id, key) => {
    const entries = db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
    const r = call(s.deps, 'correct_vendor_bill', { ...ws, vendorBillId: id, idempotencyKey: key });
    assert.deepEqual([r.ok, r.error, r.reason], [false, 'unsupported', 'bill_of_an_order']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries);
    assert.equal(must(call(s.deps, 'get_vendor_bill', { ...ws, vendorBillId: id }), 'bill').vendorBill.canCorrect, undefined, 'and not offered');
  };
  const drafted = must(call(s.deps, 'po_bill_draft', { ...ws, poId: a.poId, billDate: '2026-03-10', expenseAccountId: s.accId('4000'), idempotencyKey: 'fix-d' }), 'draft').bills[0].vendorBillId;
  must(call(s.deps, 'post_vendor_bill', { ...ws, vendorBillId: drafted, idempotencyKey: 'fix-p' }), 'post');
  refused(drafted, 'c1');
  // Typed and matched: the critic's own steps.
  const b = po(s, 'fix2', { qty: 10, unitPriceRappen: 1000 }, 10);
  const typed = bill(s, 'fix2', { amountMinor: 10000 });
  must(call(s.deps, 'match_three_way_create', { ...ws, billId: typed, poId: b.poId, idempotencyKey: 'fix-m' }), 'match');
  refused(typed, 'c2');
  assert.equal(call(s.deps, 'po_bill_draft', { ...ws, poId: b.poId, billDate: '2026-03-10', expenseAccountId: s.accId('4000'), idempotencyKey: 'again' }).ok, false);
});

test('ek-match-capture: off (default) proposes nothing; on proposes the order named in the bill reference', () => {
  const s = seed('cap');
  po(s, 'cap1', { qty: 10, unitPriceRappen: 1000 }, 10);
  const second = po(s, 'cap2', { qty: 2, unitPriceRappen: 1000 }, 2);
  const number = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: second.poId }).po.number;
  const b = bill(s, 'cap', { amountMinor: 2000, vendorReference: `RE-77 zu ${number}` });
  assert.equal(must(call(s.deps, 'po_bill_links', { workspaceId: s.workspaceId, billId: b }), 'links').proposal, null);
  setSetting(s.deps, s.workspaceId, 'purchasing.capture_proposes_po', true);
  const res = must(call(s.deps, 'po_bill_links', { workspaceId: s.workspaceId, billId: b }), 'links on');
  assert.deepEqual([res.proposal.poId, res.proposal.basis], [second.poId, 'reference']);
  assert.equal(s.deps.store.db.prepare('SELECT COUNT(*) AS n FROM three_way_match WHERE workspace_id = ?').get(s.workspaceId).n, 0, 'a proposal is never a match');
});
