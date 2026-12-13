// @ts-nocheck
/**
 * Critic r5 probes on `claude/sales-book-day` (tip 8fee7577e, the final cut), 09.12.2026. A non-author critic.
 *
 * GUARD probes pass on the tip and pin what the critic verified:
 * - R5-G1: the D03 cluster (orders, Lieferscheine, their stock movements, the stocktake freeze, the year-end accrual)
 *   is one calendar at 23:30Z on 31.12. On the r5 tip that calendar was develop's UTC day in both books; since
 *   engine-book-day (12.12.2026) a UTC book still writes develop's rows and a Zurich book writes 01.01.2027 in every
 *   module of the cluster.
 * - R5-G2: the book's day of the sites this branch introduced (price_resolve's default, quote validity) is right in
 *   SUMMER time and on both DST switch days. The r1 `GUARD DST` probe was retargeted to an invoice issue, which A10
 *   already dated on the book's day on develop, so it no longer reaches a site this branch introduced; a
 *   fixed-offset `bookToday` (UTC+1 all year) passed every pre-existing book-day test.
 * - R5-G3 / R5-G4: quotes_send and quotes_accept judge their refusal (registration, binding window) on the same
 *   instant they date. The class guard cannot see a second read on these two verbs: a refusal answers with one
 *   witness only, so "two days in one act" never shows. Mutating the registration day or the validity day to a
 *   fresh read survived the guard and every earlier spot test.
 *
 * The two MINOR probes were `todo` on the r5 tip; engine-book-day (12.12.2026) closes both, so they run as tests:
 * - R5-M1: a quote sent and accepted on the book's day 01.01, in a book whose VAT registration ENDS on 31.12, cannot
 *   become an order in the hour after local midnight: `sales_order_from_quote` judges `needs_tax_code` on D03's UTC
 *   day (31.12, registered). The brief's claim that the quote-to-order seam "checks only the accepted status, nothing
 *   is judged on a day" is not exact. Fail-closed, one hour, no money; new against develop (develop refused the send).
 * - R5-M2: `price_resolve` takes an `at` whose time or offset is no time ('...T99:99Z', '...+99:99') as the written
 *   day instead of refusing it (Date.parse gives NaN, dayInZone falls back to the slice). Read-only; develop sliced
 *   any `T...` the same way.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, amounts and rates; a published SIX sample QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { sendQuote, acceptQuote } from '../../dist/core/sales/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

const SETUP = '2026-12-01T09:00:00.000Z';
const WINDOW = '2026-12-31T23:30:00.000Z';
const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function book(seed, { zone, start = SETUP } = {}) {
  let now = start;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  const workspaceId = must(call(deps, 'create_workspace', { name: 'Probe Werkhof', idempotencyKey: `${seed}-ws` }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Probe Werkhof GmbH',
      address: { street: 'Erfundenstrasse', buildingNo: '11', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Erfunden Gartenhof AG',
      address: { street: 'Mattenweg', houseNo: '4', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'rechnung@erfunden-gartenhof.example',
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const w = { seed, deps, store, clock, workspaceId, contactId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  if (zone !== undefined) setSetting(w, 'time.zone', zone);
  return w;
}

function setSetting(w, key, value) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), SETUP, 'owner');
}

function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

const row = (w, sql, ...args) => w.store.db.prepare(sql).get(...args);
const all = (w, sql, ...args) => w.store.db.prepare(sql).all(...args);
const quoteId = (q) => q.quote?.id ?? q.document?.id ?? q.quoteId;

/** First read 31.12 23:59:59 in Zurich, every later read 01.01 00:00:01: local midnight inside one act. */
function crossingCtx(w) {
  w.clock.set('2026-12-31T23:00:01.000Z');
  let reads = 0;
  const clock = { now: () => (reads++ === 0 ? '2026-12-31T22:59:59.000Z' : '2026-12-31T23:00:01.000Z') };
  return wiredContext({ ...w.deps, clock }, w.workspaceId);
}

// --- R5-G1: the D03 cluster is one calendar, zone-independent -------------------------------------------------------

/** Orders, a Lieferschein, a reversal, a stocktake and the accrual, all in the hour after local midnight on 01.01. */
function d03Scenario(zone) {
  const w = book('g1', { zone }); // one seed: the two books are separate stores, so their keys and ids may agree
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  const item = must(at(w, SETUP, 'create_item', { name: 'Pflanzkübel', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }), 'item').item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = must(at(w, SETUP, 'stock_location_upsert', { name: 'Lager Nord', idempotencyKey: w.key('loc') }), 'loc');
  const locationId = loc.location?.id ?? loc.locationId;
  must(at(w, SETUP, 'stock_move', { itemId: item.id, locationId, qty: 10, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-12-01', idempotencyKey: w.key('recv') }), 'receipt');
  const stock = (q) => ({ itemId: item.id, description: 'Pflanzkübel', quantityMilli: q, unitPriceMinor: 5000, taxCode: 'UST81' });
  const service = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' };

  const a = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [stock(2000), service], idempotencyKey: w.key('a') }), 'a').salesOrder.id;
  must(at(w, WINDOW, 'sales_order_confirm', { salesOrderId: a, idempotencyKey: w.key('ac') }), 'confirm a');
  const dn = must(at(w, WINDOW, 'delivery_note_create', { salesOrderId: a, locationId, idempotencyKey: w.key('dn') }), 'dn').deliveryNote.id;
  must(at(w, WINDOW, 'delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: w.key('dni') }), 'dn issue');
  const b = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [stock(1000)], idempotencyKey: w.key('b') }), 'b').salesOrder.id;
  must(at(w, SETUP, 'sales_order_confirm', { salesOrderId: b, idempotencyKey: w.key('bc') }), 'confirm b');
  const dnB = must(at(w, SETUP, 'delivery_note_create', { salesOrderId: b, locationId, idempotencyKey: w.key('dnb') }), 'dn b').deliveryNote.id;
  must(at(w, SETUP, 'delivery_note_issue', { deliveryNoteId: dnB, idempotencyKey: w.key('dnbi') }), 'dn b issue');
  must(at(w, WINDOW, 'delivery_note_reverse', { deliveryNoteId: dnB, reason: 'Falsch geliefert', idempotencyKey: w.key('rev') }), 'reverse');
  const opened = must(at(w, '2026-12-31T23:40:00.000Z', 'inventory_stocktake_create', { locationIds: [locationId], itemIds: [item.id], idempotencyKey: w.key('stk') }), 'stocktake');
  const sessionId = opened.session?.id ?? opened.sessionId;
  must(at(w, '2026-12-31T23:40:00.000Z', 'inventory_stocktake_count', { sessionId, lines: [{ itemId: item.id, locationId, countedQty: 8 }], idempotencyKey: w.key('cnt') }), 'count');
  at(w, '2026-12-31T23:40:00.000Z', 'inventory_stocktake_approve_lines', { sessionId, lineIds: 'all_review_required', idempotencyKey: w.key('apr') });
  must(at(w, '2026-12-31T23:40:00.000Z', 'inventory_stocktake_commit', { sessionId, idempotencyKey: w.key('com') }), 'commit');
  const accruals = must(at(w, '2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'accruals');
  const dump = {};
  for (const t of ['sales_order', 'so_line', 'delivery_note', 'dn_line', 'stock_movement', 'cycle_count_session', 'cycle_count_line']) {
    dump[t] = all(w, `SELECT * FROM "${t}" WHERE workspace_id = ? ORDER BY rowid`, w.workspaceId);
  }
  dump.accruals = accruals.proposals.map((p) => [p.orderNumber, p.amountMinor]);
  return dump;
}

test('GUARD R5-G1 the D03 cluster is one calendar: UTC writes develop\'s rows, Zurich writes the book\'s day in every module', () => {
  const zurich = d03Scenario(undefined);
  const utc = d03Scenario('UTC');
  // UTC: develop's values, unchanged (the order on 31.12, the ship and the freeze on 31.12, 8 counted, 8 left,
  // 40.00 + 300.00 delivered and not invoiced).
  assert.equal(utc.sales_order[0].order_date, '2026-12-31');
  assert.deepEqual([utc.delivery_note[0].issued_at, utc.delivery_note[0].shipped_on], ['2026-12-31', '2026-12-31']);
  assert.equal(utc.cycle_count_session[0].freeze_at, '2026-12-31');
  assert.equal(utc.stock_movement.reduce((s, m) => s + m.qty, 0), 8);
  assert.deepEqual(utc.accruals, [['AU-2026-0001', 40000]]);
  // Zurich (engine-book-day, 12.12.2026, the intended change from r5's "Zurich equals UTC"): 23:30Z on 31.12 is
  // 00:30 on 01.01 in the book, and every module says so. The order, the ship day, the return, the stock movements of
  // both acts and the stocktake freeze all name 01.01.2027; the stock still balances at 8.
  const orderA = zurich.sales_order.find((o) => o.order_date !== '2026-12-01');
  assert.equal(orderA.order_date, '2027-01-01');
  assert.match(orderA.number, /^AU-2027-/);
  const noteA = zurich.delivery_note.find((n) => n.sales_order_id === orderA.id);
  assert.deepEqual([noteA.issued_at, noteA.shipped_on], ['2027-01-01', '2027-01-01']);
  assert.equal(zurich.cycle_count_session[0].freeze_at, '2027-01-01');
  const windowMoves = zurich.stock_movement.filter((m) => m.moved_at !== '2026-12-01');
  assert.ok(windowMoves.length >= 2, JSON.stringify(zurich.stock_movement));
  assert.deepEqual([...new Set(windowMoves.map((m) => m.moved_at))], ['2027-01-01']);
  assert.equal(zurich.stock_movement.reduce((s, m) => s + m.qty, 0), 8);
  // The accrual at 31.12 sees the book's year: order A was confirmed and shipped on 01.01, so it is not in 2026;
  // order B shipped on 01.12 and came back on 01.01, so on 31.12 it was delivered and not invoiced (1 x 50.00).
  assert.deepEqual(zurich.accruals, [['AU-2026-0001', 5000]]);
});

// --- R5-G2: the book's day of the branch's own sites in summer time and on the switch days --------------------------

test('GUARD R5-G2 price_resolve and quote validity cut the book\'s day in summer time and on both DST switch days', () => {
  const w = book('g2');
  const item = must(at(w, SETUP, 'create_item', { name: 'Gartenpflege', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }), 'item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Gartenhof', contactId: w.contactId, idempotencyKey: w.key('pl') }), 'pl');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  // One price per local day under test, so the answer names the day (invented prices).
  const days = ['2027-03-27', '2027-03-28', '2027-07-31', '2027-08-01', '2027-10-30', '2027-10-31'];
  days.forEach((d, i) => must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 2000 + i * 100, currency: 'CHF', validFrom: d, idempotencyKey: w.key('p') }), d));
  const priceOf = (d) => 2000 + days.indexOf(d) * 100;
  const cases = [
    ['2027-03-27T22:59:59.000Z', '2027-03-27'], // 23:59:59 CET, the evening before the March switch
    ['2027-03-27T23:00:00.000Z', '2027-03-28'], // 00:00 CET on the switch day
    ['2027-07-31T21:59:59.000Z', '2027-07-31'], // 23:59:59 CEST
    ['2027-07-31T22:30:00.000Z', '2027-08-01'], // 00:30 CEST: a UTC+1 cut would still say 31.07
    ['2027-10-30T21:59:59.000Z', '2027-10-30'], // 23:59:59 CEST, the evening before the October switch
    ['2027-10-30T22:30:00.000Z', '2027-10-31'], // 00:30 CEST on the switch day
  ];
  for (const [iso, day] of cases) {
    const r = must(at(w, iso, 'price_resolve', { itemId: item.id, contactId: w.contactId }), `price ${iso}`);
    assert.equal(r.priceMinor, priceOf(day), `price_resolve default at ${iso} is ${day}`);
    const given = must(at(w, SETUP, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: iso }), `price at ${iso}`);
    assert.equal(given.priceMinor, priceOf(day), `price_resolve at=${iso} is ${day}`);
    // A quote valid until the day before is in the past on that book day; one valid until the day itself is not.
    const prev = new Date(Date.parse(`${day}T00:00:00.000Z`) - 86400000).toISOString().slice(0, 10);
    const past = at(w, iso, 'quotes_create', { contactId: w.contactId, validUntil: prev, lines: [{ description: 'Plan', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('qp') });
    assert.equal(past.error, 'validity_in_past', `valid until ${prev} at ${iso}`);
    must(at(w, iso, 'quotes_create', { contactId: w.contactId, validUntil: day, lines: [{ description: 'Plan', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('qt') }), `valid until ${day} at ${iso}`);
  }
});

// --- R5-G3 / R5-G4: the refusal of send and accept is judged on the instant they date --------------------------------

test('GUARD R5-G3 quotes_send across local midnight: the registration is judged on the day the quote is dated (registered from 01.01)', () => {
  const w = book('g3');
  // Registration starts 01.01.2027: a closed `none` era until 31.12.2026.
  w.store.db
    .prepare("INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by) VALUES (?, '2000-01-01', '2026-12-31', 'none', 'soll', ?, 'owner')")
    .run(w.workspaceId, SETUP);
  const qid = quoteId(must(at(w, SETUP, 'quotes_create', { contactId: w.contactId, lines: [{ description: 'Plan ohne Code', quantityMilli: 1000, unitPriceMinor: 10000 }], idempotencyKey: w.key('q') }), 'quote'));
  // The send's one instant is 31.12 23:59:59: not registered on that day, so no code is needed and it dates 31.12.
  const sent = sendQuote(crossingCtx(w), { quoteId: qid });
  assert.equal(sent.ok, true, `refused on a day other than its date: ${JSON.stringify(sent)}`);
  assert.equal(row(w, 'SELECT issue_date FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, qid).issue_date, '2026-12-31');
});

test('GUARD R5-G4 quotes_accept across local midnight: the binding window is judged on the instant the acceptance carries', () => {
  const w = book('g4');
  const qid = quoteId(must(at(w, SETUP, 'quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ description: 'Plan', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('q') }), 'quote'));
  must(at(w, SETUP, 'quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') }), 'send');
  const accepted = acceptQuote(crossingCtx(w), { quoteId: qid });
  assert.equal(accepted.ok, true, `refused on a day other than the acceptance's: ${JSON.stringify(accepted)}`);
  const hist = row(w, "SELECT at FROM document_status_history WHERE workspace_id = ? AND document_id = ? AND to_status = 'accepted'", w.workspaceId, qid);
  assert.equal(hist.at, '2026-12-31T22:59:59.000Z');
  assert.equal(accepted.figures?.accepted?.vatBasisDate, '2026-12-31');
});

// --- Minor findings r5, closed by engine-book-day (no longer todo) -------------------------------------------------

test('R5-M1 (closed by engine-book-day) a quote sent and accepted on the book\'s day becomes an order in the hour after local midnight (registration ends 31.12)', () => {
  const w = book('m1');
  // Registered (effektiv) until 31.12.2026 as a closed era; the workspace row carries `none` from 01.01.2027.
  w.store.db
    .prepare("INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by) VALUES (?, '2000-01-01', '2026-12-31', 'effektiv', 'soll', ?, 'owner')")
    .run(w.workspaceId, SETUP);
  w.store.db.prepare("UPDATE workspace SET vat_method = 'none' WHERE id = ?").run(w.workspaceId);
  const qid = quoteId(must(at(w, SETUP, 'quotes_create', { contactId: w.contactId, lines: [{ description: 'Plan ohne Code', quantityMilli: 1000, unitPriceMinor: 10000 }], idempotencyKey: w.key('q') }), 'quote'));
  // 00:30 on 01.01 in Zurich: not registered on the book's day, the send needs no code.
  must(at(w, WINDOW, 'quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') }), 'send on 01.01');
  must(at(w, WINDOW, 'quotes_accept', { quoteId: qid, idempotencyKey: w.key('qa') }), 'accept on 01.01');
  // The order of that accepted quote, the same minute: D03 judges needs_tax_code on its UTC day 31.12 (registered).
  const order = at(w, '2026-12-31T23:31:00.000Z', 'sales_order_from_quote', { quoteId: qid, idempotencyKey: w.key('so') });
  assert.equal(order.ok, true, `the accepted quote cannot become an order: ${JSON.stringify(order)}`);
});

test('R5-M2 (closed by engine-book-day) price_resolve refuses an `at` whose time or offset is not a time instead of reading the written day', () => {
  const w = book('m2');
  const item = must(at(w, SETUP, 'create_item', { name: 'Gartenpflege', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }), 'item').item;
  for (const bad of ['2026-12-31T99:99Z', '2026-12-31T23:30:00+99:99']) {
    const r = at(w, SETUP, 'price_resolve', { itemId: item.id, at: bad });
    assert.equal(r.error, 'invalid_input', `${bad}: ${JSON.stringify(r)}`);
  }
});
