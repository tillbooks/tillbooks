// @ts-nocheck
/**
 * Non-author critic probes for the recurring book's-day change (D254 extension, owner 09.12.2026).
 *
 * P1: under `recurring.item_price = item_current` the tick decides WHICH period is due on the book's day, but the
 * item price "of the run day" is resolved by Artikel's line filler on the UTC day (`lineFill.ts` `today()`), so in
 * the local-midnight window a period that only became due on the book's day is priced on the day before. A price
 * list row valid from 01.01 (the usual yearly price change) is missed on the January invoice, and the invoice is
 * auto-issued with the old price. On develop this cannot happen: the tick and the filler both read the UTC day.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, invented amounts; a published-format test QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const WINDOW = '2026-12-31T23:30:00.000Z'; // 00:30 on 01.01.2027 in Zurich
const SETUP = '2026-12-01T09:00:00.000Z';

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function book(seed, zone) {
  let now = SETUP;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  const workspaceId = must(call(deps, 'create_workspace', { name: `Werkstatt ${seed}`, idempotencyKey: `${seed}-ws` }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: `Werkstatt ${seed} GmbH`,
      address: { street: 'Erfundenweg', buildingNo: '7', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Gartenbau AG',
      address: { street: 'Wiesenstrasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' },
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const set = (key, value) =>
    store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, key, JSON.stringify(value), SETUP, 'owner');
  if (zone !== undefined) set('time.zone', zone);
  return { deps, store, clock, workspaceId, contactId, set };
}

function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

/** A Serie on an item whose contact price list raises the price from 01.01.2027 (50.00 -> 60.00). */
function priceChangeWorld(seed, zone) {
  const w = book(seed, zone);
  w.set('recurring.item_price', 'item_current');
  const item = must(at(w, SETUP, 'create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: `${seed}-i` }), 'create_item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Gartenbau', contactId: w.contactId, idempotencyKey: `${seed}-pl` }), 'price_lists_upsert');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: `${seed}-p1` }), 'p1');
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: `${seed}-p2` }), 'p2');
  const s = must(
    at(w, SETUP, 'create_recurring_schedule', {
      contactId: w.contactId,
      lines: [{ itemId: item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-12-01',
      dueDays: 30,
      autoIssue: true,
      idempotencyKey: `${seed}-s`,
    }),
    'create_recurring_schedule',
  ).schedule;
  must(at(w, SETUP, 'run_due_recurring'), 'december tick');
  return { w, s };
}

function januaryInvoice(w, scheduleId) {
  return w.store.db
    .prepare(
      `SELECT d.id, d.status, d.issue_date, dl.unit_price_minor AS price FROM recurring_run_log l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
         JOIN document_line dl ON dl.workspace_id = d.workspace_id AND dl.document_id = d.id
        WHERE l.workspace_id = ? AND l.schedule_id = ? AND l.period_key = '2027-01-01' AND l.outcome IN ('drafted', 'issued')`,
    )
    .all(w.workspaceId, scheduleId);
}

test('P1 item_current, Zurich, 00:30 on 01.01: the January invoice is priced on the book day (60.00), not the UTC day', () => {
  const { w, s } = priceChangeWorld('cp1');
  must(at(w, WINDOW, 'run_due_recurring'), 'window tick');
  const rows = januaryInvoice(w, s.id);
  assert.equal(rows.length, 1, 'January is billed on the book day');
  assert.equal(rows[0].issue_date, '2027-01-01');
  assert.equal(rows[0].price, 6000, `issued 01.01.2027 for the January period, priced ${rows[0].price}: the 01.01 list price is 6000`);
});

test('P1 control, UTC book at the same instant: nothing is due yet, and at 00:30Z the January invoice is 60.00', () => {
  const { w, s } = priceChangeWorld('cp1u', 'UTC');
  must(at(w, WINDOW, 'run_due_recurring'), 'window tick');
  assert.equal(januaryInvoice(w, s.id).length, 0);
  must(at(w, '2027-01-01T00:30:00.000Z', 'run_due_recurring'), 'utc morning tick');
  assert.equal(januaryInvoice(w, s.id)[0].price, 6000);
});

test('P1b dry run in the window lists the book-day price', () => {
  const { w, s } = priceChangeWorld('cp1p');
  const dry = must(at(w, WINDOW, 'run_due_recurring', { dryRun: true }), 'dry run');
  const due = dry.results.find((r) => r.scheduleId === s.id && r.outcome === 'due');
  assert.ok(due !== undefined, 'January is due on the book day');
  assert.equal(due.amountMinor, 6000, `dry run lists ${due.amountMinor}`);
});

// --- Controls the critic ran that hold (kept as regression guards) -----------------------------------------------

function plainSerie(w, seed, extra = {}) {
  return must(
    at(w, SETUP, 'create_recurring_schedule', {
      contactId: w.contactId,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-12-01',
      dueDays: 30,
      autoIssue: true,
      idempotencyKey: `${seed}-s`,
      ...extra,
    }),
    'create_recurring_schedule',
  ).schedule;
}

const count = (w, sql, ...args) => w.store.db.prepare(sql).get(...args).n;

test('control: UTC -> Zurich -> UTC flips inside the window bill January exactly once (rows counted)', () => {
  const w = book('cf1', 'UTC');
  const s = plainSerie(w, 'cf1');
  must(at(w, SETUP, 'run_due_recurring'), 'december');
  must(at(w, WINDOW, 'run_due_recurring'), 'utc window');
  assert.equal(count(w, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'", w.workspaceId), 1);
  assert.equal(at(w, WINDOW, 'run_due_recurring', { asOf: '2027-01-01' }).error, 'as_of_in_future', 'UTC book: 01.01 is tomorrow');
  w.set('time.zone', 'Europe/Zurich');
  must(at(w, '2026-12-31T23:40:00.000Z', 'run_due_recurring', { asOf: '2027-01-01' }), 'zurich: 01.01 is today');
  w.set('time.zone', 'UTC');
  must(at(w, '2026-12-31T23:50:00.000Z', 'run_due_recurring'), 'utc again');
  must(at(w, '2027-01-01T00:30:00.000Z', 'run_due_recurring'), 'utc after midnight');
  w.set('time.zone', 'Europe/Zurich');
  must(at(w, '2027-01-01T09:00:00.000Z', 'run_due_recurring'), 'zurich morning');
  assert.equal(count(w, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'", w.workspaceId), 2);
  assert.equal(
    count(
      w,
      "SELECT COUNT(*) AS n FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND period_key = '2027-01-01' AND outcome IN ('drafted','issued','discarded','skipped')",
      w.workspaceId,
      s.id,
    ),
    1,
  );
  assert.equal(count(w, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice' AND posted_entry_id IS NOT NULL", w.workspaceId), 2);
});

test('control: DST edges in Zurich (00:30 local on 28.03.2027 CET and on 31.10.2027 CEST) bill and date on the local day', () => {
  for (const [anchor, instant, issue, due] of [
    ['2027-03-28', '2027-03-27T23:30:00.000Z', '2027-03-28', '2027-04-27'],
    ['2027-10-31', '2027-10-30T22:30:00.000Z', '2027-10-31', '2027-11-30'],
  ]) {
    const w = book(`cd-${anchor}`);
    const s = plainSerie(w, `cd-${anchor}`, { anchorDate: anchor });
    must(at(w, instant, 'run_due_recurring'), `tick at ${instant}`);
    const rows = w.store.db
      .prepare(
        'SELECT d.issue_date, d.due_date FROM recurring_run_log l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ? AND l.period_key = ?',
      )
      .all(w.workspaceId, s.id, anchor);
    assert.deepEqual(rows, [{ issue_date: issue, due_date: due }], anchor);
  }
});

// --- Critic r2 (tip 2ed47919b) ----------------------------------------------------------------------------------

/** An item whose contact price list raises the price from 01.01.2027 (50.00 -> 60.00), no Serie. */
function priceListBook(seed, zone) {
  const w = book(seed, zone);
  const item = must(at(w, SETUP, 'create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: `${seed}-i` }), 'create_item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Gartenbau', contactId: w.contactId, idempotencyKey: `${seed}-pl` }), 'price_lists_upsert');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: `${seed}-p1` }), 'p1');
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: `${seed}-p2` }), 'p2');
  return { w, item };
}

test('P2 r2: a sales order made at 00:30 local on 01.01 (Zurich) is priced on the day it is dated', () => {
  // The r2 change moved the filler's own fallback day (`lineFill.ts` `today()`) to the book's day for EVERY verb,
  // while D03 still dates the order, numbers it and takes its FX rate on the UTC day (`salesOrders.ts` `today()`).
  const { w, item } = priceListBook('cp2');
  const created = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: 'cp2-so' }), 'sales_order_create');
  const id = created.salesOrder.id;
  const order = w.store.db.prepare('SELECT order_date, number FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
  const line = w.store.db.prepare('SELECT unit_price_rappen AS price FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, id);
  const priceOfOrderDate = order.order_date >= '2027-01-01' ? 6000 : 5000;
  assert.equal(line.price, priceOfOrderDate, `order dated ${order.order_date} (number ${order.number}) carries the price ${line.price}`);
});

test('P3 r2 control: a Serie at 00:30 local on 01.01.2024 (Swiss 7.7 -> 8.1) posts January at 8.1 and December at 7.7', () => {
  const w = book('cp3');
  const s = must(
    at(w, '2023-12-01T09:00:00.000Z', 'create_recurring_schedule', {
      contactId: w.contactId,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2023-12-01',
      dueDays: 30,
      autoIssue: true,
      idempotencyKey: 'cp3-s',
    }),
    'create_recurring_schedule',
  ).schedule;
  must(at(w, '2023-12-01T09:00:00.000Z', 'run_due_recurring'), 'december 2023');
  must(at(w, '2023-12-31T23:30:00.000Z', 'run_due_recurring'), 'window into 2024');
  const rows = w.store.db
    .prepare(
      `SELECT l.period_key, d.issue_date, d.tax_minor, d.status FROM recurring_run_log l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
        WHERE l.workspace_id = ? AND l.schedule_id = ? AND l.outcome = 'issued' ORDER BY l.period_key`,
    )
    .all(w.workspaceId, s.id);
  assert.deepEqual(
    rows.map((r) => [r.period_key, r.issue_date, r.tax_minor]),
    [
      ['2023-12-01', '2023-12-01', 3234],
      ['2024-01-01', '2024-01-01', 3402],
    ],
  );
  const posted = w.store.db
    .prepare(
      "SELECT SUM(jl.tax_amount_minor) AS t FROM journal_line jl JOIN journal_entry je ON je.id = jl.entry_id WHERE je.workspace_id = ? AND jl.tax_code = 'UST81'",
    )
    .get(w.workspaceId).t;
  assert.equal(Math.abs(posted), 3234 + 3402, 'the ledger carries the same two era rates');
});

// --- Critic r3 (tip cbd142460): the class, per document kind and per conversion ----------------------------------

const linePrice = (w, documentId) =>
  w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').get(w.workspaceId, documentId).p;
const issueDate = (w, documentId) => w.store.db.prepare('SELECT issue_date FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, documentId).issue_date;

test('P4 r3: a duplicate with current prices made at 00:30 local on 01.01 is priced on the day it is issued', () => {
  const { w, item } = priceListBook('cp4');
  w.set('documents.duplicate.prices', 'current');
  const src = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId: item.id, description: 'Hosting', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: 'cp4-src' }), 'src');
  must(at(w, SETUP, 'issue_invoice', { invoiceId: src.document.id, idempotencyKey: 'cp4-src-iss' }), 'src issue');
  const dup = must(at(w, WINDOW, 'duplicate_document', { documentId: src.document.id, idempotencyKey: 'cp4-dup' }), 'duplicate_document');
  const id = dup.document?.id ?? dup.documentId;
  must(at(w, WINDOW, 'issue_invoice', { invoiceId: id, idempotencyKey: 'cp4-dup-iss' }), 'dup issue');
  assert.deepEqual([issueDate(w, id), linePrice(w, id)], ['2027-01-01', 6000]);
});

test('P5 r3: a quote made and sent at 00:30 local on 01.01 carries the 01.01 price and the 01.01 date', () => {
  const { w, item } = priceListBook('cp5');
  const q = must(at(w, WINDOW, 'quotes_create', { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: 'cp5-q' }), 'quotes_create');
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  must(at(w, WINDOW, 'quotes_send', { quoteId: qid, idempotencyKey: 'cp5-send' }), 'quotes_send');
  assert.deepEqual([issueDate(w, qid), linePrice(w, qid)], ['2027-01-01', 6000]);
});

test('P6 r3 control (conversions freeze the source price, as on develop): order -> invoice and quote -> order', () => {
  const { w, item } = priceListBook('cp6');
  // Order made in the window: the book's day 01.01 since engine-book-day (12.12.2026; under the r5 cut it was D03's
  // UTC day 31.12 at 50.00), so 60.00; the invoice made from it at 09:00 on 01.01 carries the order's frozen price and
  // is dated 01.01 (the D03 freeze, H-VAT-TRACE), not re-priced.
  const so = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000, description: 'Hosting' }], idempotencyKey: 'cp6-so' }), 'so');
  const soId = so.salesOrder.id;
  must(at(w, WINDOW, 'sales_order_confirm', { salesOrderId: soId, idempotencyKey: 'cp6-conf' }), 'confirm');
  const inv = must(at(w, '2027-01-01T09:00:00.000Z', 'sales_order_invoice', { salesOrderId: soId, idempotencyKey: 'cp6-inv' }), 'sales_order_invoice');
  const invId = inv.invoiceId ?? inv.document?.id;
  must(at(w, '2027-01-01T09:00:00.000Z', 'issue_invoice', { invoiceId: invId, idempotencyKey: 'cp6-inv-iss' }), 'issue');
  assert.deepEqual([issueDate(w, invId), linePrice(w, invId)], ['2027-01-01', 6000], 'order price frozen');
  // Quote made and sent in the window (60.00, dated 01.01), accepted and turned into an order at the same instant: the
  // order carries the quote's 60.00 (a byte-equal clone) and is dated 01.01 with its quote (engine-book-day; the r5
  // cut dated it 31.12, a day before its own quote).
  const q = must(at(w, WINDOW, 'quotes_create', { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: 'cp6-q' }), 'quote');
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  must(at(w, WINDOW, 'quotes_send', { quoteId: qid, idempotencyKey: 'cp6-qs' }), 'send');
  must(at(w, WINDOW, 'quotes_accept', { quoteId: qid, idempotencyKey: 'cp6-qa' }), 'accept');
  const fromQuote = must(at(w, WINDOW, 'sales_order_from_quote', { quoteId: qid, idempotencyKey: 'cp6-fq' }), 'from quote');
  const order = w.store.db.prepare('SELECT order_date FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, fromQuote.salesOrder.id);
  const p = w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, fromQuote.salesOrder.id).p;
  assert.deepEqual([issueDate(w, qid), order.order_date.slice(0, 10), p], ['2027-01-01', '2027-01-01', 6000], 'quote price frozen onto an order dated with its quote');
});
