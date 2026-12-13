// @ts-nocheck
/**
 * Non-author critic probes, ROUND 3, for `claude/sales-book-day` at tip `d0e138568` (09.12.2026). A probe named
 * `DEFECT` fails on that tip and reproduces a finding in `docs/planning/sales-book-day-critic-verdict-r3.md`; a probe
 * named `GUARD` passes and pins a round 3 claim the critic attacked and could not break.
 *
 * The window: 23:30 UTC on 31.12.2026 is 00:30 on 01.01.2027 in Zurich.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, invented amounts and rates; published SIX sample IBANs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { ISSUE_DAY } from '../../dist/core/sales/document.js';
import { transitionDocument, duplicateDocument, createQuote, acceptQuote } from '../../dist/core/sales/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

const WINDOW = '2026-12-31T23:30:00.000Z';
const SETUP = '2026-12-01T09:00:00.000Z';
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
  const workspaceId = must(call(deps, 'create_workspace', { name: `Probe ${seed}`, idempotencyKey: `${seed}-ws` }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: `Probe ${seed} GmbH`,
      address: { street: 'Erfundengasse', buildingNo: '2', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Erfunden Baumschule AG',
      address: { street: 'Feldweg', houseNo: '9', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'rechnung@erfunden-baumschule.example',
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

function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

const row = (w, sql, ...args) => w.store.db.prepare(sql).get(...args);
const rows = (w, sql, ...args) => w.store.db.prepare(sql).all(...args);

/** A contact price raised on 01.01.2027 (40.00 to 70.00), invented. */
function priceChange(w) {
  const item = must(at(w, SETUP, 'create_item', { name: 'Wartung', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }), 'item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Baumschule', contactId: w.contactId, idempotencyKey: w.key('pl') }), 'pl');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 4000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: w.key('p1') }), 'p1');
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 7000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: w.key('p2') }), 'p2');
  return item;
}

const BEFORE_MIDNIGHT = '2026-12-31T22:59:59.000Z';
const AFTER_MIDNIGHT = '2026-12-31T23:00:01.000Z';
function crossingCtx(w, before = BEFORE_MIDNIGHT, after = AFTER_MIDNIGHT) {
  w.clock.set(after);
  let reads = 0;
  return wiredContext({ ...w.deps, clock: { now: () => (reads++ === 0 ? before : after) } }, w.workspaceId);
}

const lineDay = (w, docId) => rows(w, 'SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position', w.workspaceId, docId).map((r) => r.p);

/** A confirmed order of one stock line (2 of 5 on hand) and its drafted Lieferschein, all at SETUP. */
function shippable(w) {
  const item = must(at(w, SETUP, 'create_item', { name: 'Pflanztrog', defaultUnitPriceMinor: 7700, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }), 'item').item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = must(at(w, SETUP, 'stock_location_upsert', { name: 'Lager Ost', idempotencyKey: w.key('loc') }), 'loc');
  const locationId = loc.location?.id ?? loc.locationId;
  must(at(w, SETUP, 'stock_move', { itemId: item.id, locationId, qty: 5, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-12-01', idempotencyKey: w.key('recv') }), 'receipt');
  const orderId = must(
    at(w, SETUP, 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, description: 'Pflanztrog', quantityMilli: 2000, unitPriceMinor: 7700, taxCode: 'UST81' }], idempotencyKey: w.key('so') }),
    'order',
  ).salesOrder.id;
  must(at(w, SETUP, 'sales_order_confirm', { salesOrderId: orderId, idempotencyKey: w.key('conf') }), 'confirm');
  const noteId = must(at(w, SETUP, 'delivery_note_create', { salesOrderId: orderId, locationId, idempotencyKey: w.key('dnc') }), 'dn').deliveryNote.id;
  return { itemId: item.id, locationId, orderId, noteId };
}


// --- R3-A: the year-end accrual (note's ship day) against the stock ledger (movement day) ----------------------------

/** 31.12 figures after a Lieferschein issued at `issueAt`: on-hand as of 31.12 and the accrual's delivered quantity. */
function yearEndAfterIssue(w, issueAt) {
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  const { itemId, locationId, noteId } = shippable(w);
  must(at(w, issueAt, 'delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('dni') }), 'issue');
  const acc = must(at(w, '2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'accruals');
  const onHand31 = row(w, "SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ? AND moved_at <= '2026-12-31'", w.workspaceId, itemId, locationId).q;
  return { onHand31, accruedMinor: acc.totalMinor, proposals: acc.proposals.length };
}

test('DEFECT R3-A1 Zurich, Lieferschein at 00:20 on 01.01: the 2 units are in neither 31.12 figure (left the stock, not accrued as delivered)', () => {
  const got = yearEndAfterIssue(book('r3a1'), '2026-12-31T23:20:00.000Z');
  // The two year-end figures must tell one story about the same 2 units: either they left in 2026 (on-hand 3 AND the
  // delivery accrued) or in 2027 (on-hand 5 AND nothing accrued). Develop cf546377b: on-hand 3, accrued (both UTC
  // 31.12). Observed on d0e138568: on-hand 3 (movement on the UTC day) and nothing accrued (ship day 01.01).
  const leftIn2026 = got.onHand31 === 3;
  const accruedIn2026 = got.proposals > 0;
  assert.equal(accruedIn2026, leftIn2026, `one calendar for the stock and the accrual: ${JSON.stringify(got)}`);
});

test('DEFECT R3-A4 Zurich, issued 23:00 on 31.12 and reversed 00:20 on 01.01: the 2 units are back in the 31.12 stock AND accrued as delivered', () => {
  const w = book('r3a4');
  setSetting(w, 'sales_orders.year_end_accrual', 'propose');
  const { itemId, locationId, noteId } = shippable(w);
  must(at(w, '2026-12-31T22:00:00.000Z', 'delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('dni') }), 'issue');
  must(at(w, '2026-12-31T23:20:00.000Z', 'delivery_note_reverse', { deliveryNoteId: noteId, reason: 'Nicht abgeholt', idempotencyKey: w.key('dnr') }), 'reverse');
  const acc = must(at(w, '2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'accruals');
  const onHand31 = row(w, "SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ? AND moved_at <= '2026-12-31'", w.workspaceId, itemId, locationId).q;
  // Develop: the return dated 31.12 (UTC) and the note not standing on 31.12 (reversed_at cut UTC): on-hand 5, nothing
  // accrued. Observed on d0e138568: on-hand 5 (return on the UTC day) and the delivery accrued (reversed 01.01 local).
  assert.equal(acc.proposals.length > 0, onHand31 === 3, `one calendar: ${JSON.stringify({ onHand31, proposals: acc.proposals.length })}`);
});

test('GUARD R3-A2 Zurich, Lieferschein at 22:50Z on 31.12 (23:50 local): left in 2026 and accrued in 2026', () => {
  const got = yearEndAfterIssue(book('r3a2'), '2026-12-31T22:50:00.000Z');
  assert.equal(got.onHand31, 3);
  assert.ok(got.proposals > 0, JSON.stringify(got));
});

test('GUARD R3-A3 UTC book, Lieferschein at 23:20Z on 31.12: left in 2026 and accrued in 2026 (as on develop)', () => {
  const got = yearEndAfterIssue(book('r3a3', { zone: 'UTC' }), '2026-12-31T23:20:00.000Z');
  assert.equal(got.onHand31, 3);
  assert.ok(got.proposals > 0, JSON.stringify(got));
});
