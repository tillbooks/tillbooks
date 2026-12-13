// @ts-nocheck
/**
 * The sales dates on the book's day (09.12.2026, branch `claude/sales-book-day`): every quote, document and invoice
 * "today" that is a calendar day of the book (a price day, a number year, a validity, a VAT or registration day, a
 * posting fallback) is the book's day in its `time.zone` (D172; Europe/Zurich by default, `UTC` keeps the old cut),
 * never the UTC day of the clock. No new setting. Sales orders and Lieferscheine stayed on D03's UTC day in the r5
 * cut; engine-book-day (12.12.2026) moved them, with the stock ledger and the year-end accrual, to the book's day, so
 * their cases now assert the book's day in Zurich and develop's values under UTC, and their ONCE cases cross LOCAL
 * midnight like every other case here.
 *
 * The window: 23:30 UTC on 31.12.2026 is 00:30 on 01.01.2027 in Zurich (CET, UTC+1). Each case runs there under the
 * default zone, where the day is 01.01.2027, and under `time.zone = UTC`, where it is still 31.12.2026. Cases that
 * need another boundary say so (the published 7.7 to 8.1 % VAT change on 01.01.2024, the QR-IBAN CHF-only cutover on
 * 14.11.2026). Cases named "ONCE" run on a clock that crosses local midnight inside one act.
 *
 * The mutation table (each fix reverted, the case that goes red) is `docs/planning/sales-book-day-critic-brief.md`.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, invented amounts and rates; published SIX sample IBANs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { runDueRecurring } from '../../dist/core/recurring/index.js';
import { ISSUE_DAY } from '../../dist/core/sales/document.js';
import {
  transitionDocument,
  sendQuote,
  issueDeliveryNote,
  createDeliveryNote,
  createSalesOrder,
  updateSalesOrder,
  buildInvoicePosting,
  buildCreditNotePosting,
  buildQrBillFromLiveRows,
  issuedArtifacts,
  prepareEbill,
} from '../../dist/core/sales/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

/** 00:30 on 01.01.2027 in Zurich, still 31.12.2026 in UTC. */
const WINDOW = '2026-12-31T23:30:00.000Z';
const SETUP = '2026-12-01T09:00:00.000Z';
const ZONES = [
  [undefined, 'Europe/Zurich'],
  ['UTC', 'UTC'],
];
const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** One VAT-registered book on a clock the test moves; `zone` undefined keeps the default (Europe/Zurich). */
function book(seed, { zone, start = SETUP, actor = 'agent' } = {}) {
  let now = start;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor };
  const workspaceId = must(call(deps, 'create_workspace', { name: `Werkstatt ${seed}`, idempotencyKey: `${seed}-ws` }), 'create_workspace').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: `Werkstatt ${seed} GmbH`,
      address: { street: 'Erfundenweg', buildingNo: '7', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Gartenbau AG',
      address: { street: 'Wiesenstrasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'buchhaltung@fiktiv-gartenbau.example',
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const w = { seed, deps, store, clock, workspaceId, contactId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  w.ctx = () => wiredContext(w.deps, w.workspaceId);
  if (zone !== undefined) setSetting(w, 'time.zone', zone);
  return w;
}

function setSetting(w, key, value) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), SETUP, 'owner');
}

/** Run a verb on this book at an instant. */
function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

const row = (w, sql, ...args) => w.store.db.prepare(sql).get(...args);

/** The window's day of a zone: 01.01.2027 in Zurich, 31.12.2026 in UTC. */
const dayOf = (zone, zurich = '2027-01-01', utc = '2026-12-31') => (zone === 'UTC' ? utc : zurich);

/** An item whose contact price list raises the price on 01.01.2027 (50.00 to 60.00), synthetic. */
function priceChange(w) {
  const item = must(at(w, SETUP, 'create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }), 'create_item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Gartenbau', contactId: w.contactId, idempotencyKey: w.key('pl') }), 'price_lists_upsert');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: w.key('p1') }), 'p1');
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: w.key('p2') }), 'p2');
  return item;
}

/** EUR rates: 0.9500 from 31.12.2026, 0.9300 from 01.01.2027 (invented). */
function fxChange(w) {
  must(at(w, SETUP, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: '2026-12-31', source: 'manual', method: 'daily', idempotencyKey: w.key('fx1') }), 'fx1');
  must(at(w, SETUP, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2027-01-01', source: 'manual', method: 'daily', idempotencyKey: w.key('fx2') }), 'fx2');
}

/** 31.12 23:59:59 in Zurich on the first read, 01.01 00:00:01 on every later one. */
const BEFORE_MIDNIGHT = '2026-12-31T22:59:59.000Z';
const AFTER_MIDNIGHT = '2026-12-31T23:00:01.000Z';

/** A clock whose first read is before local midnight and every later read after it: midnight inside one act. */
function crossingClock(w) {
  w.clock.set(AFTER_MIDNIGHT);
  let reads = 0;
  return { now: () => (reads++ === 0 ? BEFORE_MIDNIGHT : AFTER_MIDNIGHT) };
}
const crossingCtx = (w) => wiredContext({ ...w.deps, clock: crossingClock(w) }, w.workspaceId);

const orderRow = (w, id) => row(w, 'SELECT order_date, number, fx_rate FROM sales_order WHERE workspace_id = ? AND id = ?', w.workspaceId, id);
const soPrices = (w, id) =>
  w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id).map((r) => r.p);
const SERVICE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };

// --- D03 sales orders -------------------------------------------------------------------------------------------

test('D03 create in the window: order_date, price, FX rate and AU number year are the book\'s day (Zurich 01.01, UTC 31.12)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`so1-${label}`, { zone });
    const item = priceChange(w);
    fxChange(w);
    for (const [mode, line] of [['fill', { itemId: item.id, quantityMilli: 1000, fillFromItem: true }], ['legacy', { itemId: item.id, quantityMilli: 1000 }]]) {
      const so = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [line], idempotencyKey: w.key(`so-${mode}`) }), 'sales_order_create');
      const o = orderRow(w, so.salesOrder.id);
      assert.equal(o.order_date.slice(0, 10), dayOf(zone), `${label} ${mode}: order_date`);
      assert.deepEqual(soPrices(w, so.salesOrder.id), [dayOf(zone, 6000, 5000)], `${label} ${mode}: priced on its own date`);
      assert.match(o.number, new RegExp(dayOf(zone).slice(0, 4)), `${label} ${mode}: numbered in its own year (${o.number})`);
    }
    const eur = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, currency: 'EUR', lines: [SERVICE], idempotencyKey: w.key('so-eur') }), 'EUR order');
    assert.equal(Number(orderRow(w, eur.salesOrder.id).fx_rate), dayOf(zone, 0.93, 0.95), `${label}: the FX rate of its own date`);
  }
});

test('D03 create reads its day ONCE: across local midnight the order is dated, priced and numbered on the first read', () => {
  const w = book('so2');
  const item = priceChange(w);
  const so = must(createSalesOrder(crossingCtx(w), { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000, fillFromItem: true }] }), 'create');
  const o = orderRow(w, so.salesOrder.id);
  assert.deepEqual([o.order_date.slice(0, 10), soPrices(w, so.salesOrder.id)[0]], ['2026-12-31', 5000]);
  assert.match(o.number, /2026/);
});

test('D03 update in the window: an added line and a new currency read the book\'s day (Zurich 01.01, UTC 31.12)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`so3-${label}`, { zone });
    const item = priceChange(w);
    fxChange(w);
    const so = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('so') }), 'create');
    const id = so.salesOrder.id;
    const current = row(w, 'SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?', w.workspaceId, id).id;
    must(at(w, WINDOW, 'sales_order_update', { salesOrderId: id, currency: 'EUR', idempotencyKey: w.key('cur') }), 'currency');
    assert.equal(Number(orderRow(w, id).fx_rate), dayOf(zone, 0.93, 0.95), `${label}: FX of the edit day`);
    must(
      at(w, WINDOW, 'sales_order_update', { salesOrderId: id, currency: 'CHF', lines: [{ soLineId: current }, { itemId: item.id, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: w.key('up') }),
      'add line',
    );
    const added = row(w, 'SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? AND item_id = ?', w.workspaceId, id, item.id);
    assert.equal(added?.p, dayOf(zone, 6000, 5000), `${label}: the added line's price day`);
  }
});

test('D03 update reads its edit day ONCE: across local midnight the FX rate and an added line price on the first read', () => {
  const w = book('so4');
  const item = priceChange(w);
  fxChange(w);
  const so = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('so') }), 'create');
  const current = row(w, 'SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?', w.workspaceId, so.salesOrder.id).id;
  must(updateSalesOrder(crossingCtx(w), { salesOrderId: so.salesOrder.id, currency: 'EUR' }), 'update');
  assert.equal(Number(orderRow(w, so.salesOrder.id).fx_rate), 0.95, 'the edit day is 31.12, read once');
  must(updateSalesOrder(crossingCtx(w), { salesOrderId: so.salesOrder.id, currency: 'CHF', lines: [{ soLineId: current }, { itemId: item.id, quantityMilli: 1000, fillFromItem: true }] }), 'add');
  const added = row(w, 'SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? AND item_id = ?', w.workspaceId, so.salesOrder.id, item.id);
  assert.equal(added?.p, 5000, 'the added line prices on the first read');
});

/** VAT registration starts 01.01.2027: a closed method era `none` until 31.12.2026, the workspace row `effektiv`. */
function registeredFrom2027(w) {
  w.store.db
    .prepare("INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by) VALUES (?, '2000-01-01', '2026-12-31', 'none', 'soll', ?, 'owner')")
    .run(w.workspaceId, SETUP);
}

test('needs_tax_code: orders judge registration on the book\'s day (registered from 01.01.2027: Zurich refuses, UTC does not)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`tc-${label}`, { zone });
    registeredFrom2027(w);
    const free = { description: 'Beratung ohne Code', quantityMilli: 1000, unitPriceMinor: 10000 };
    const so = at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [free], idempotencyKey: w.key('so') });
    if (zone === 'UTC') must(so, `${label}: the order's day is 31.12, not registered`);
    else assert.equal(so.error, 'needs_tax_code', `${label}: the order's day is 01.01, registered ${JSON.stringify(so)}`);
    const draft = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('so2') }), 'so2').salesOrder.id;
    const current = row(w, 'SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?', w.workspaceId, draft).id;
    const up = at(w, WINDOW, 'sales_order_update', { salesOrderId: draft, lines: [{ soLineId: current }, free], idempotencyKey: w.key('up') });
    if (zone === 'UTC') must(up, `${label}: update on 31.12`);
    else assert.equal(up.error, 'needs_tax_code', `${label}: update on 01.01 ${JSON.stringify(up)}`);
  }
});

test('needs_tax_code at quotes_send reads the registration on the book day (registered from 01.01.2027: Zurich refuses, UTC does not)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`tq-${label}`, { zone });
    registeredFrom2027(w);
    const free = { description: 'Beratung ohne Code', quantityMilli: 1000, unitPriceMinor: 10000 };
    const q = must(at(w, SETUP, 'quotes_create', { contactId: w.contactId, lines: [free], idempotencyKey: w.key('q') }), 'quote');
    const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
    const sent = at(w, WINDOW, 'quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') });
    if (zone === 'UTC') must(sent, `${label}: quote send`);
    else assert.equal(sent.error, 'needs_tax_code', `${label}: quote send ${JSON.stringify(sent)}`);
  }
});

test('needs_tax_code at sales_order_invoice reads the book\'s day (an uncoded line written before the guard: Zurich refuses, UTC does not)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`ti-${label}`, { zone });
    registeredFrom2027(w);
    const so = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [SERVICE], idempotencyKey: w.key('so') }), 'so').salesOrder.id;
    must(at(w, SETUP, 'sales_order_confirm', { salesOrderId: so, idempotencyKey: w.key('conf') }), 'confirm');
    w.store.db.prepare('UPDATE so_line SET tax_code = NULL WHERE workspace_id = ? AND sales_order_id = ?').run(w.workspaceId, so);
    const inv = at(w, WINDOW, 'sales_order_invoice', { salesOrderId: so, idempotencyKey: w.key('inv') });
    if (zone === 'UTC') assert.notEqual(inv.error, 'needs_tax_code', `${label}: ${JSON.stringify(inv)}`);
    else assert.equal(inv.error, 'needs_tax_code', `${label}: ${JSON.stringify(inv)}`);
  }
});

test('D03 totals: a line without a Leistungsdatum is taxed on the book\'s day (real eras: Zurich 01.01.2024 8.1 %, UTC 31.12.2023 7.7 %)', () => {
  const start = '2023-12-01T09:00:00.000Z';
  const edge = '2023-12-31T23:30:00.000Z';
  for (const [zone, label] of ZONES) {
    const w = book(`tot-${label}`, { zone, start });
    const so = must(at(w, start, 'sales_order_create', { contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('so') }), 'create');
    const got = must(at(w, edge, 'sales_order_get', { salesOrderId: so.salesOrder.id }), 'get');
    const totals = got.totals ?? got.salesOrder?.totals;
    assert.equal(totals.taxMinor, zone === 'UTC' ? 7700 : 8100, `${label}: ${JSON.stringify(totals)}`);
  }
});

test('D03 mixed charge under normal_rate: the normal-rate code is the book day\'s (UTC 31.12.2023: the 7.7 % code; Zurich 01.01.2024: not it)', () => {
  const start = '2023-12-01T09:00:00.000Z';
  const edge = '2023-12-31T23:30:00.000Z';
  for (const [zone, label] of ZONES) {
    const w = book(`chg-${label}`, { zone, start });
    // An invented 7.7 % output code, as a book carried it before 2024.
    w.store.db
      .prepare("INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active) VALUES (?, ?, 'UST77', 'output', 770, '302', 'Normalsatz alt', 1)")
      .run(`tax-77-${label}`, w.workspaceId);
    setSetting(w, 'sales_orders.shipping_vat_split', 'normal_rate');
    const so = must(
      at(w, start, 'sales_order_create', {
        contactId: w.contactId,
        lines: [
          { description: 'Gerät', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2023-12-15' },
          { description: 'Buch', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST26', supplyDate: '2023-12-15' },
          { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1000, ancillary: true },
        ],
        idempotencyKey: w.key('so'),
      }),
      'create',
    );
    const got = must(at(w, edge, 'sales_order_get', { salesOrderId: so.salesOrder.id }), 'get');
    const totals = got.totals ?? got.salesOrder?.totals;
    const codes = totals.byCode.map((c) => c.taxCode);
    assert.equal(codes.includes('UST77'), zone === 'UTC', `${label}: ${JSON.stringify(totals.byCode)}`);
  }
});

test('deals_to_quote seeds the VAT code on the book day, the day quotes_send judges registration on (critic r1 F5)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`dq-${label}`, { zone });
    registeredFrom2027(w);
    // The revenue account a line without an item books carries a default code (the seed's source).
    w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
    const dealId = must(at(w, SETUP, 'deals_create', { contactId: w.contactId, title: 'Gartenumbau', valueMinor: 250000, idempotencyKey: w.key('dc') }), 'deal').deal?.id;
    const seeded = must(at(w, WINDOW, 'deals_to_quote', { dealId, idempotencyKey: w.key('dq') }), 'deals_to_quote');
    const code = row(w, 'SELECT tax_code FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position', w.workspaceId, seeded.quoteId).tax_code;
    // Zurich: 01.01.2027, registered, the line carries the revenue account's code. UTC: 31.12.2026, not registered.
    if (zone === 'UTC') assert.equal(code, null, label);
    else assert.ok(typeof code === 'string' && code.length > 0, `${label}: ${code}`);
    // And the send agrees with the seed: it does not refuse a code the seed gave on the same day.
    must(at(w, WINDOW, 'quotes_send', { quoteId: seeded.quoteId, idempotencyKey: w.key('qs') }), `${label}: send`);
  }
});

// --- Delivery notes ---------------------------------------------------------------------------------------------

/** A confirmed order of one stock line, five on hand at one location. */
function shippableOrder(w) {
  const item = must(at(w, SETUP, 'create_item', { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }), 'item').item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = must(at(w, SETUP, 'stock_location_upsert', { name: 'Lager', idempotencyKey: w.key('loc') }), 'location');
  const locationId = loc.location?.id ?? loc.locationId;
  must(at(w, SETUP, 'stock_move', { itemId: item.id, locationId, qty: 5, reason: 'receipt', unitCostMinor: 2000, movedAt: SETUP.slice(0, 10), idempotencyKey: w.key('recv') }), 'receipt');
  const so = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, description: 'Holzregal', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('so') }), 'so');
  must(at(w, SETUP, 'sales_order_confirm', { salesOrderId: so.salesOrder.id, idempotencyKey: w.key('conf') }), 'confirm');
  return { orderId: so.salesOrder.id, locationId };
}

test('Lieferschein in the window: LS number year, ship day and issued day are the book\'s day; the next day is after the issue day', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`dn1-${label}`, { zone });
    const { orderId, locationId } = shippableOrder(w);
    const note = must(at(w, WINDOW, 'delivery_note_create', { salesOrderId: orderId, locationId, idempotencyKey: w.key('dnc') }), 'dn create');
    const dnId = note.deliveryNote.id;
    assert.match(note.deliveryNote.number, new RegExp(dayOf(zone).slice(0, 4)), `${label}: ${note.deliveryNote.number}`);
    const named = at(w, WINDOW, 'delivery_note_issue', { deliveryNoteId: dnId, shippedOn: dayOf(zone, '2027-01-02', '2027-01-01'), idempotencyKey: w.key('dni-named') });
    assert.deepEqual([named.error, named.reason], ['invalid_input', 'after_issue_day'], `${label}: ${JSON.stringify(named)}`);
    must(at(w, WINDOW, 'delivery_note_issue', { deliveryNoteId: dnId, idempotencyKey: w.key('dni') }), 'dn issue');
    const r = row(w, 'SELECT issued_at, shipped_on FROM delivery_note WHERE workspace_id = ? AND id = ?', w.workspaceId, dnId);
    assert.deepEqual([r.issued_at, r.shipped_on], [dayOf(zone), dayOf(zone)], label);
    const moved = row(w, 'SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND qty < 0', w.workspaceId).moved_at;
    assert.equal(moved, dayOf(zone), `${label}: the stock movement is dated with the issue`);
  }
});

test('Lieferschein issue reads its day ONCE: across local midnight the ship day, the issued day and the movement day agree', () => {
  const w = book('dn2');
  const { orderId, locationId } = shippableOrder(w);
  const note = must(at(w, SETUP, 'delivery_note_create', { salesOrderId: orderId, locationId, idempotencyKey: w.key('dnc') }), 'dn create');
  must(issueDeliveryNote(crossingCtx(w), { deliveryNoteId: note.deliveryNote.id }), 'issue');
  const r = row(w, 'SELECT issued_at, shipped_on FROM delivery_note WHERE workspace_id = ? AND id = ?', w.workspaceId, note.deliveryNote.id);
  assert.deepEqual([r.issued_at, r.shipped_on], ['2026-12-31', '2026-12-31']);
  assert.equal(row(w, 'SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND qty < 0', w.workspaceId).moved_at, '2026-12-31');
});

test('Lieferschein create reads its clock ONCE: across local midnight the LS number year is the book year of its created_at (G11)', () => {
  const w = book('dn3');
  const { orderId, locationId } = shippableOrder(w);
  const note = must(createDeliveryNote(crossingCtx(w), { salesOrderId: orderId, locationId }), 'create');
  const r = row(w, 'SELECT number, created_at FROM delivery_note WHERE workspace_id = ? AND id = ?', w.workspaceId, note.deliveryNote.id);
  assert.deepEqual([r.created_at.slice(0, 4), /2026/.test(r.number)], ['2026', true], JSON.stringify(r));
});

// --- Year-end accrual -------------------------------------------------------------------------------------------

test('year-end accrual: a service order confirmed at 23:30Z on 31.12 is delivered by 31.12 under UTC, not in Zurich (01.01)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`ye1-${label}`, { zone });
    setSetting(w, 'sales_orders.year_end_accrual', 'propose');
    const so = must(at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 480000, taxCode: 'UST81' }], idempotencyKey: w.key('so') }), 'so');
    must(at(w, WINDOW, 'sales_order_confirm', { salesOrderId: so.salesOrder.id, idempotencyKey: w.key('conf') }), 'confirm');
    const res = must(at(w, '2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'propose');
    assert.equal(res.proposals.length, zone === 'UTC' ? 1 : 0, `${label}: ${JSON.stringify(res.proposals.map((p) => p.amountMinor))}`);
  }
});

test('year-end accrual: a Lieferschein reversed at 23:30Z on 31.12 is reversed by 31.12 under UTC; in Zurich (01.01) it still counts as delivered', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`ye2-${label}`, { zone });
    setSetting(w, 'sales_orders.year_end_accrual', 'propose');
    const { orderId, locationId } = shippableOrder(w);
    const note = must(at(w, SETUP, 'delivery_note_create', { salesOrderId: orderId, locationId, idempotencyKey: w.key('dnc') }), 'dn');
    must(at(w, SETUP, 'delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni') }), 'issue');
    must(at(w, WINDOW, 'delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Falsch geliefert', idempotencyKey: w.key('rev') }), 'reverse');
    const res = must(at(w, '2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'propose');
    assert.equal(res.proposals.length, zone === 'UTC' ? 0 : 1, `${label}: ${JSON.stringify(res.proposals.map((p) => p.amountMinor))}`);
  }
});

// --- price_resolve ------------------------------------------------------------------------------------------------

test('price_resolve without `at` answers the book day\'s price (Zurich 60.00, UTC 50.00); a given bare day is taken as written', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`pr-${label}`, { zone });
    const item = priceChange(w);
    const r = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId }), 'price_resolve');
    assert.equal(r.priceMinor, zone === 'UTC' ? 5000 : 6000, label);
    assert.equal(must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: '2026-12-31' }), 'given').priceMinor, 5000, `${label}: given day`);
  }
});

test('price_resolve with a given instant cuts it on the book calendar, the same price as an omitted `at` at that moment (critic r1 F1)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`pri-${label}`, { zone });
    const item = priceChange(w);
    const omitted = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId }), 'omitted').priceMinor;
    const instant = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: WINDOW }), 'instant').priceMinor;
    assert.equal(instant, omitted, `${label}: one instant, one price`);
    assert.equal(instant, zone === 'UTC' ? 5000 : 6000, label);
    // An explicit offset is honoured: 00:30 local on 01.01 written with +01:00 is 23:30Z on 31.12.
    const offset = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: '2027-01-01T00:30:00+01:00' }), 'offset').priceMinor;
    assert.equal(offset, zone === 'UTC' ? 5000 : 6000, `${label}: +01:00`);
    // A bare day stays as written in both zones.
    assert.equal(must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: '2027-01-01' }), 'day').priceMinor, 6000, `${label}: bare day`);
  }
});

test('price_resolve refuses an instant without an offset (it would be read in the host zone)', () => {
  const w = book('pr-nooffset', { zone: 'Europe/Zurich' });
  const item = priceChange(w);
  for (const given of ['2026-12-31T23:30:00', '2026-12-31T23:30', '2026-12-31T23:30:00.000']) {
    const r = at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: given });
    assert.equal(r.ok, false, given);
    assert.equal(r.error, 'invalid_input', given);
    assert.equal(r.field ?? r.details?.field, 'at', given);
    assert.equal(r.reason ?? r.details?.reason, 'instant_without_offset', given);
  }
  // Still refused as before: not a date at all.
  assert.equal(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: 'heute' }).error, 'invalid_input');
});

// --- Quotes ---------------------------------------------------------------------------------------------------------

function quote(w, iso, extra = {}) {
  const q = must(
    at(w, iso, 'quotes_create', { contactId: w.contactId, lines: [{ description: 'Gartenplan', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('q'), ...extra }),
    'quotes_create',
  );
  return q.quote?.id ?? q.document?.id ?? q.quoteId;
}

test('quote validity on the book day: valid until 31.12 is in the past at 00:30 on 01.01 Zurich (create, update)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`qv-${label}`, { zone });
    const created = at(w, WINDOW, 'quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ description: 'Gartenplan', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('q') });
    if (zone === 'UTC') must(created, `${label}: create`);
    else assert.equal(created.error, 'validity_in_past', `${label}: create`);
    const qid = quote(w, SETUP);
    const updated = at(w, WINDOW, 'quotes_update', { quoteId: qid, patch: { validUntil: '2026-12-31' }, idempotencyKey: w.key('qu') });
    if (zone === 'UTC') must(updated, `${label}: update`);
    else assert.equal(updated.error, 'validity_in_past', `${label}: update`);
  }
});

test('quote expiry on the book day: the read flag, the list flag, accept and the sweep (valid until 31.12, at 00:30 on 01.01)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`qe-${label}`, { zone });
    const qid = quote(w, SETUP, { validUntil: '2026-12-31' });
    must(at(w, SETUP, 'quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') }), 'send');
    const read = must(at(w, WINDOW, 'quotes_get', { quoteId: qid }), 'get');
    assert.equal(read.document?.expired, zone !== 'UTC', `${label}: read flag ${JSON.stringify(read.document)}`);
    const listed = must(at(w, WINDOW, 'quotes_list', {}), 'list');
    const entry = (listed.quotes ?? listed.documents).find((d) => d.id === qid);
    assert.equal(entry?.expired, zone !== 'UTC', `${label}: list flag ${JSON.stringify(entry)}`);
    const accepted = at(w, WINDOW, 'quotes_accept', { quoteId: qid, idempotencyKey: w.key('qa') });
    if (zone === 'UTC') must(accepted, `${label}: accept`);
    else assert.equal(accepted.error, 'quote_expired', `${label}: accept`);
    const w2 = book(`qs-${label}`, { zone });
    const q2 = quote(w2, SETUP, { validUntil: '2026-12-31' });
    must(at(w2, SETUP, 'quotes_send', { quoteId: q2, idempotencyKey: w2.key('qs') }), 'send');
    const swept = must(at(w2, WINDOW, 'quotes_expire_sweep', { idempotencyKey: w2.key('sweep') }), 'sweep');
    assert.equal(swept.expired, zone === 'UTC' ? 0 : 1, `${label}: sweep ${JSON.stringify(swept)}`);
  }
});

test('quote VAT basis on the book day: an unissued quote and the accepted figures (real eras around 01.01.2024)', () => {
  const start = '2023-12-01T09:00:00.000Z';
  const edge = '2023-12-31T23:30:00.000Z';
  for (const [zone, label] of ZONES) {
    const w = book(`qb-${label}`, { zone, start });
    const draft = quote(w, start);
    const preview = must(at(w, edge, 'quotes_get', { quoteId: draft }), 'get draft');
    const figures = preview.figures ?? preview.quote?.figures;
    assert.equal(figures?.vatBasisDate, zone === 'UTC' ? '2023-12-31' : '2024-01-01', `${label}: draft basis ${JSON.stringify(figures)}`);
    const sent = quote(w, start);
    must(at(w, start, 'quotes_send', { quoteId: sent, idempotencyKey: w.key('qs') }), 'send');
    must(at(w, edge, 'quotes_accept', { quoteId: sent, idempotencyKey: w.key('qa') }), 'accept');
    const read = must(at(w, '2024-01-05T09:00:00.000Z', 'quotes_get', { quoteId: sent }), 'get accepted');
    const acc = (read.figures ?? read.quote?.figures)?.accepted;
    assert.deepEqual([acc?.vatBasisDate, acc?.vatMinor], zone === 'UTC' ? ['2023-12-31', 7700] : ['2024-01-01', 8100], `${label}: accepted ${JSON.stringify(acc)}`);
  }
});

test('a duplicated quote keeps a validity that has not ended on the book day (31.12 dropped at 00:30 on 01.01 Zurich)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`qd-${label}`, { zone });
    const qid = quote(w, SETUP, { validUntil: '2026-12-31' });
    const dup = must(at(w, WINDOW, 'duplicate_document', { documentId: qid, idempotencyKey: w.key('dup') }), 'duplicate');
    const copyId = dup.document?.id ?? dup.documentId;
    const v = row(w, 'SELECT valid_until FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, copyId).valid_until;
    assert.equal(v, zone === 'UTC' ? '2026-12-31' : null, label);
  }
});

test('quotes_send reads its day ONCE: across midnight the issue date is the day its checks read', () => {
  const w = book('qx');
  const qid = quote(w, SETUP);
  must(sendQuote(crossingCtx(w), { quoteId: qid }), 'send');
  const r = row(w, 'SELECT issue_date, number FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, qid);
  assert.equal(r.issue_date, '2026-12-31', JSON.stringify(r));
});

// --- A10 issue day handed down --------------------------------------------------------------------------------------

test('A12 auto-issue across midnight: the invoice is issued on the tick\'s day, priced on it, numbered in its year', () => {
  const w = book('rc');
  const item = priceChange(w);
  setSetting(w, 'recurring.item_price', 'item_current');
  const s = must(
    at(w, SETUP, 'create_recurring_schedule', {
      contactId: w.contactId,
      lines: [{ itemId: item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }],
      interval: 'yearly',
      anchorDate: '2026-12-31',
      dueDays: 30,
      autoIssue: true,
      idempotencyKey: w.key('s'),
    }),
    'schedule',
  ).schedule;
  const crossing = crossingClock(w);
  const ctx = wiredContext({ ...w.deps, clock: crossing }, w.workspaceId);
  const invoke = (tool, input, actor) => getAction(tool).run({ ...w.deps, clock: crossing, actor }, input);
  const res = must(runDueRecurring(ctx, invoke, {}), 'tick');
  assert.equal(res.asOf, '2026-12-31');
  const doc = row(
    w,
    `SELECT d.id, d.status, d.issue_date, d.due_date, d.number FROM document d JOIN recurring_run_log l ON l.document_id = d.id AND l.workspace_id = d.workspace_id
      WHERE d.workspace_id = ? AND l.schedule_id = ? AND l.outcome = 'issued'`,
    w.workspaceId,
    s.id,
  );
  assert.ok(doc, JSON.stringify(res));
  const price = row(w, 'SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?', w.workspaceId, doc.id).p;
  assert.deepEqual([doc.issue_date, doc.due_date, price], ['2026-12-31', '2027-01-30', 5000], JSON.stringify(doc));
  assert.match(doc.number, /2026/);
});

test('the handed issue day cannot be reached from outside and is never after today', () => {
  const w = book('iss');
  const draft = () =>
    must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
  // A string key named like the channel is ignored: JSON, MCP and REST carry no symbols.
  const a = draft();
  must(at(w, WINDOW, 'issue_invoice', { invoiceId: a, issueDay: '2026-06-01', ISSUE_DAY: '2026-06-01', idempotencyKey: w.key('ia') }), 'issue a');
  assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', a).issue_date, '2027-01-01', 'the clock decides for an outside caller');
  // The in-process key is honoured, and a day after today is refused with nothing written.
  const b = draft();
  must(at(w, WINDOW, 'issue_invoice', { invoiceId: b, [ISSUE_DAY]: '2026-12-31', idempotencyKey: w.key('ib') }), 'issue b');
  assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', b).issue_date, '2026-12-31');
  const c = draft();
  w.clock.set(WINDOW);
  const late = transitionDocument(w.ctx(), { documentId: c, to: 'issued' }, { issueDay: '2027-01-02' });
  assert.deepEqual([late.error, late.field, late.reason], ['invalid_input', 'issueDay', 'after_today']);
  assert.equal(row(w, 'SELECT status FROM document WHERE id = ?', c).status, 'draft');
});

// --- Fallbacks on a missing issue date ------------------------------------------------------------------------------

const invoiceDraft = (w, iso, currency = 'CHF') =>
  must(
    at(w, iso, 'create_document', { type: 'invoice', contactId: w.contactId, currency, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }),
    'draft',
  ).document.id;

test('the invoice poster\'s entry date without an issue date is the book day (a direct call; A10 always hands one)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`pi-${label}`, { zone });
    const id = invoiceDraft(w, SETUP);
    const doc = row(w, 'SELECT * FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, id);
    w.clock.set(WINDOW);
    const posted = must(buildInvoicePosting(w.ctx(), { ...doc, number: 'R-T-1', issue_date: null }), 'post');
    const entry = row(w, 'SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?', w.workspaceId, posted.postedEntryId);
    assert.equal(entry.date, dayOf(zone), label);
  }
});

test('the credit note poster\'s entry date without an issue date is the book day (a direct call)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`pc-${label}`, { zone });
    const id = invoiceDraft(w, SETUP);
    must(at(w, SETUP, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }), 'issue');
    const cn = must(at(w, SETUP, 'create_credit_note', { fromInvoiceId: id, mode: 'full', reason: 'Storno', idempotencyKey: w.key('cn') }), 'credit note');
    const cnId = cn.document?.id ?? cn.creditNote?.id ?? cn.documentId;
    const doc = row(w, 'SELECT * FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, cnId);
    w.clock.set(WINDOW);
    const posted = must(buildCreditNotePosting(w.ctx(), { ...doc, number: 'G-T-1', issue_date: null }), 'post');
    const entry = row(w, 'SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?', w.workspaceId, posted.postedEntryId);
    assert.equal(entry.date, dayOf(zone), label);
  }
});

/** 00:30 on 14.11.2026 in Zurich (the QR-IBAN CHF-only cutover day), still 13.11 in UTC. */
const CUTOVER_EVE = '2026-11-13T23:30:00.000Z';
const NOVEMBER = '2026-11-01T09:00:00.000Z';

/** An issued invoice turned into an old-style row: no frozen snapshot (legacy_live) and no issue date. */
function legacyUndated(w, currency) {
  const id = invoiceDraft(w, NOVEMBER, currency);
  must(at(w, NOVEMBER, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }), 'issue');
  w.store.db.exec('DROP TRIGGER IF EXISTS document_snapshot_no_delete');
  w.store.db.prepare('DELETE FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').run(w.workspaceId, id);
  w.store.db.prepare('UPDATE document SET issue_date = NULL WHERE workspace_id = ? AND id = ?').run(w.workspaceId, id);
  return id;
}

const eurRate = (w) =>
  must(at(w, NOVEMBER, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9400', asOf: '2026-11-01', source: 'manual', method: 'daily', idempotencyKey: w.key('fx') }), 'fx');

test('QR-bill of an undated row: the QR-IBAN cutover and the Swico voucher date read the book day', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`qr-${label}`, { zone, start: NOVEMBER });
    eurRate(w);
    const eur = legacyUndated(w, 'EUR');
    w.clock.set(CUTOVER_EVE);
    const built = buildQrBillFromLiveRows(w.ctx(), eur, { iban: QR_IBAN });
    if (zone === 'UTC') must(built, `${label}: before the cutover`);
    else assert.equal(built.error, 'qr_iban_chf_only', `${label}: ${JSON.stringify(built)}`);
    const chf = legacyUndated(w, 'CHF');
    w.clock.set(CUTOVER_EVE);
    const payload = must(buildQrBillFromLiveRows(w.ctx(), chf, { iban: QR_IBAN }), 'chf').qr.swissQrPayload;
    assert.match(payload, zone === 'UTC' ? /\/11\/261113/ : /\/11\/261114/, `${label}: Swico invoice date`);
  }
});

test('issued artifacts of an undated legacy row: the account is chosen on the book day (Zurich: the plain EUR account)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`ia-${label}`, { zone, start: NOVEMBER });
    eurRate(w);
    const ledger = row(w, "SELECT id FROM account WHERE workspace_id = ? AND number = '1020'", w.workspaceId).id;
    must(at(w, NOVEMBER, 'create_bank_account', { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', ledgerAccountId: ledger, idempotencyKey: w.key('ba') }), 'bank account');
    setSetting(w, 'invoices.currency_account_fallback', 'use');
    const eur = legacyUndated(w, 'EUR');
    w.clock.set(CUTOVER_EVE);
    const served = must(issuedArtifacts(w.ctx(), eur), 'artifacts');
    assert.equal(served.source, 'legacy_live');
    assert.ok(served.qr, `${label}: ${JSON.stringify(served.qrUnavailable)}`);
    assert.match(served.qr.swissQrPayload, new RegExp(zone === 'UTC' ? QR_IBAN : PLAIN_IBAN), label);
  }
});

test('settings_set of the currency mapping judges the QR-IBAN cutover on the book day', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`am-${label}`, { zone, start: NOVEMBER, actor: 'studio' });
    const ledger = row(w, "SELECT id FROM account WHERE workspace_id = ? AND number = '1020'", w.workspaceId).id;
    const ba = must(at(w, NOVEMBER, 'create_bank_account', { name: 'EUR QR', iban: QR_IBAN, currency: 'EUR', ledgerAccountId: ledger, idempotencyKey: w.key('ba') }), 'bank account').bankAccountId;
    const r = at(w, CUTOVER_EVE, 'settings_set', { key: 'invoices.bank_account_by_currency', value: `EUR=${ba}`, reason: 'EUR-Konto', idempotencyKey: w.key('map') });
    if (zone === 'UTC') must(r, `${label}: before the cutover`);
    else assert.equal(r.error, 'qr_iban_chf_only', `${label}: ${JSON.stringify(r)}`);
  }
});

// --- e-bill, sets ---------------------------------------------------------------------------------------------------

test('e-bill prepare in the window: the payload is retained from the book day\'s year (Zurich 2027 + 10, UTC 2026 + 10)', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`eb-${label}`, { zone });
    const id = invoiceDraft(w, SETUP);
    must(at(w, SETUP, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }), 'issue');
    w.clock.set(WINDOW);
    const p = must(prepareEbill(w.ctx(), { invoiceId: id, idempotencyKey: w.key('eb') }), 'prepare');
    const f = row(w, 'SELECT retention_until FROM stored_file WHERE workspace_id = ? AND id = ?', w.workspaceId, p.delivery.artifactDocumentId);
    assert.equal(f.retention_until, zone === 'UTC' ? '2036-12-31' : '2037-12-31', label);
  }
});

test('a set\'s Art. 19 test without a supply date runs on the book day', () => {
  for (const [zone, label] of ZONES) {
    const w = book(`set-${label}`, { zone });
    const mk = (name, price, code) => must(at(w, SETUP, 'create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: code, idempotencyKey: w.key(name) }), name).item.id;
    const set = mk('Geschenkkorb', 10000, 'UST81');
    const a = mk('Wein', 6000, 'UST81');
    const b = mk('Brot', 4000, 'UST26');
    const r = must(at(w, WINDOW, 'item_components_set', { itemId: set, components: [{ itemId: a, quantityMilli: 1000 }, { itemId: b, quantityMilli: 1000 }], dryRun: true }), 'dry run');
    assert.equal(r.check?.basis?.supplyDate ?? r.check?.detail?.basis?.supplyDate, dayOf(zone), `${label}: ${JSON.stringify(r.check)}`);
  }
});
