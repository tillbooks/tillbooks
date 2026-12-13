// @ts-nocheck
/**
 * Non-author critic probes, ROUND 2, for `claude/sales-book-day` at tip `3a7ffb55b` (09.12.2026). A probe named
 * `DEFECT` fails on that tip and reproduces a finding in `docs/planning/sales-book-day-critic-verdict-r2.md`; a probe
 * named `GUARD` passes and pins a round 2 claim the critic attacked and could not break.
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

function countAfterIssue(w) {
  const { itemId, locationId, noteId } = shippable(w);
  // 00:20 on 01.01.2027 in Zurich: the Lieferschein ships 2 of 5.
  must(at(w, '2026-12-31T23:20:00.000Z', 'delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('dni') }), 'issue');
  // 00:30: the count opens on "today" (no freezeAt given), ten minutes after the goods left.
  const opened = must(at(w, WINDOW, 'inventory_stocktake_create', { locationIds: [locationId], itemIds: [itemId], idempotencyKey: w.key('stk') }), 'stocktake');
  const sessionId = opened.session?.id ?? opened.sessionId;
  return {
    issueDay: row(w, "SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND reason = 'issue'", w.workspaceId).moved_at,
    freezeAt: row(w, 'SELECT freeze_at FROM cycle_count_session WHERE workspace_id = ? AND id = ?', w.workspaceId, sessionId).freeze_at,
    bookQty: row(w, 'SELECT book_qty FROM cycle_count_line WHERE workspace_id = ? AND session_id = ? AND item_id = ?', w.workspaceId, sessionId, itemId).book_qty,
  };
}

// --- R2-S: the stock ledger now carries book days (the Lieferschein) next to UTC days (the stocktake default) ------

test('DEFECT R2-S1 a stocktake opened after a Lieferschein issue in the hour after local midnight freezes goods that already left', () => {
  const got = countAfterIssue(book('r2s1'));
  // Expected: one calendar for the issue and the count, so the frozen book quantity is what is left (3).
  // Observed on 3a7ffb55b: the issue is dated 2027-01-01 (book day), the freeze 2026-12-31 (UTC day), the
  // snapshot is 5, and a physical count of 3 books a shrinkage of 2 for goods that left on a Lieferschein.
  assert.deepEqual(got, { issueDay: got.issueDay, freezeAt: got.issueDay, bookQty: 3 });
});

test('DEFECT R2-S1b the consequence: counting the 3 that are on the shelf and committing leaves the ledger at 1', () => {
  const w = book('r2s1b');
  const { itemId, locationId, noteId } = shippable(w);
  must(at(w, '2026-12-31T23:20:00.000Z', 'delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('dni') }), 'issue');
  const opened = must(at(w, WINDOW, 'inventory_stocktake_create', { locationIds: [locationId], itemIds: [itemId], idempotencyKey: w.key('stk') }), 'stocktake');
  const sessionId = opened.session?.id ?? opened.sessionId;
  must(at(w, WINDOW, 'inventory_stocktake_count', { sessionId, lines: [{ itemId, locationId, countedQty: 3 }], idempotencyKey: w.key('cnt') }), 'count');
  at(w, WINDOW, 'inventory_stocktake_approve_lines', { sessionId, lineIds: 'all_review_required', idempotencyKey: w.key('apr') });
  must(at(w, WINDOW, 'inventory_stocktake_commit', { sessionId, idempotencyKey: w.key('com') }), 'commit');
  const onHand = row(w, 'SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ?', w.workspaceId, itemId, locationId).q;
  // 5 received, 2 shipped, 3 counted on the shelf: the ledger must say 3. Observed on 3a7ffb55b: 1 (a -2 adjustment).
  assert.equal(onHand, 3);
});

test('GUARD R2-S2 UTC book: the Lieferschein issue and the stocktake agree on the day (as on develop)', () => {
  assert.deepEqual(countAfterIssue(book('r2s2', { zone: 'UTC' })), { issueDay: '2026-12-31', freezeAt: '2026-12-31', bookQty: 3 });
});

test('GUARD R2-S3 a Lieferschein issued 31.12 and reversed 01.01 (local): the return is not dated before the issue and cancels it', () => {
  const w = book('r2s3');
  const { itemId, noteId } = shippable(w);
  must(at(w, '2026-12-31T22:50:00.000Z', 'delivery_note_issue', { deliveryNoteId: noteId, idempotencyKey: w.key('dni') }), 'issue');
  must(at(w, '2026-12-31T23:10:00.000Z', 'delivery_note_reverse', { deliveryNoteId: noteId, reason: 'Nicht abgeholt', idempotencyKey: w.key('dnr') }), 'reverse');
  const moves = rows(w, 'SELECT reason, qty, moved_at FROM stock_movement WHERE workspace_id = ? AND item_id = ? ORDER BY rowid', w.workspaceId, itemId);
  // engine-book-day (12.12.2026): the stock ledger is on the book's day now, so the 23:10Z return (00:10 on 01.01 in
  // Zurich) is dated 01.01, the day after its issue (22:50Z, 31.12 local). The guard's point stands: the return is
  // not dated before the issue, and it cancels it (the ledger is back at 5). (After decision A in r3 both were 31.12.)
  assert.deepEqual(moves.map((m) => [m.reason, m.qty, m.moved_at]), [['receipt', 5, '2026-12-01'], ['issue', -2, '2026-12-31'], ['return', 2, '2027-01-01']]);
  assert.equal(moves.reduce((sum, m) => sum + m.qty, 0), 5, 'the return cancels the issue');
});

// --- R2-T: the internal `TransitionOptions.at` seam ---------------------------------------------------------------

test('GUARD R2-T1 no verb input reaches `TransitionOptions.at`: a caller-supplied `at` never dates an issue, a send or an acceptance', () => {
  const w = book('r2t1');
  const FAR = '2031-06-15T10:00:00.000Z';
  const draft = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft');
  const id = draft.document?.id ?? draft.documentId;
  at(w, WINDOW, 'transition_document', { documentId: id, to: 'issued', at: FAR, options: { at: FAR }, idempotencyKey: w.key('t') });
  const q = must(at(w, SETUP, 'quotes_create', { contactId: w.contactId, lines: [{ description: 'Plan', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('q') }), 'quote');
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  at(w, WINDOW, 'quotes_send', { quoteId: qid, at: FAR, idempotencyKey: w.key('qs') });
  at(w, WINDOW, 'quotes_accept', { quoteId: qid, at: FAR, idempotencyKey: w.key('qa') });
  const docs = rows(w, 'SELECT id, status, issue_date FROM document WHERE workspace_id = ? ORDER BY id', w.workspaceId);
  assert.deepEqual(docs.map((d) => [d.status, d.issue_date]), [['issued', '2027-01-01'], ['accepted', '2027-01-01']]);
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  for (const t of tables) {
    let all;
    try { all = JSON.stringify(w.store.db.prepare(`SELECT * FROM "${t}"`).all()); } catch { continue; }
    assert.ok(!/2031-06-15/.test(all.replace(/"(args_json|input_json|request_json|args|input)":"(\\.|[^"\\])*"/g, '')), `${t} carries the caller's instant as a date`);
  }
});

test('GUARD R2-T2 the in-process `at` is format-checked: an instant without an offset is refused with nothing written', () => {
  const w = book('r2t2');
  const draft = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft');
  const id = draft.document?.id ?? draft.documentId;
  w.clock.set(WINDOW);
  const res = transitionDocument(w.ctx(), { documentId: id, to: 'issued' }, { at: '2026-12-31T23:30:00' });
  assert.equal(res.ok, false);
  assert.match(JSON.stringify(res), /instant_without_offset/);
  assert.equal(row(w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, id).status, 'draft');
});

// --- R2-F1: price_resolve `at` shapes ----------------------------------------------------------------------------

test('GUARD R2-F1 price_resolve `at`: bare day, Z instant and offset instant on one book calendar; offset-less refused; far dates resolve', () => {
  const w = book('r2f1');
  const item = priceChange(w);
  const price = (x) => {
    const r = at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, ...(x === undefined ? {} : { at: x }) });
    return r.ok ? r.unitPriceMinor ?? r.priceMinor ?? r.price?.unitPriceMinor ?? r.resolved?.unitPriceMinor ?? JSON.stringify(r).slice(0, 160) : `${r.error}`;
  };
  assert.equal(price(undefined), 7000, 'omitted: the book day 01.01.2027');
  assert.equal(price('2027-01-01'), 7000);
  assert.equal(price('2026-12-31'), 4000);
  assert.equal(price('2026-12-31T23:30:00.000Z'), 7000, 'a Z instant is cut on the book calendar');
  assert.equal(price('2027-01-01T00:30:00+01:00'), 7000, 'the same instant written with its offset');
  assert.equal(price('2026-12-31T23:59:00+01:00'), 4000, 'one minute before local midnight');
  assert.equal(price('2026-12-31T23:30:00'), 'invalid_input', 'an instant without an offset is refused');
  assert.equal(price('2026-12-31T23:30'), 'invalid_input');
  assert.equal(price('2999-12-31T12:00:00Z'), 7000, 'far future: the latest price');
  assert.equal(typeof price('1990-06-30'), 'number', 'far past resolves (the item base price) without throwing');
});
