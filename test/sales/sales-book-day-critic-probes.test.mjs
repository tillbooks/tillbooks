// @ts-nocheck
/**
 * Non-author critic probes for `claude/sales-book-day` (09.12.2026). Each probe asserts the EXPECTED-CORRECT
 * behaviour. A probe named `DEFECT` fails on the branch tip `138cd2984` and is the reproduction of a finding in
 * `docs/planning/sales-book-day-critic-verdict.md`; a probe named `GUARD` passes and pins a claim the critic attacked
 * and could not break.
 *
 * The window: 23:30 UTC on 31.12.2026 is 00:30 on 01.01.2027 in Zurich. "ONCE" probes run a clock whose first read
 * is 31.12 23:59:59 Zurich and every later read 01.01 00:00:01 (the author's own crossing clock).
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

// --- DEFECTS (fail on the branch tip; each asserts the expected-correct behaviour) -------------------------------

test('DEFECT F1 price_resolve: a full ISO instant `at` is cut on the book calendar, the same day as an omitted `at`', () => {
  // The tool description accepts "a full ISO instant" and says the default is "the calendar day of the book in its
  // time.zone setting". The brief's rule: "An instant that must become a day is cut with documentDayOf(ctx, instant)".
  // `priceLists.ts:483` cuts a given instant with `toIsoDay` (its UTC date), so the same instant answers two prices.
  const w = book('f1');
  const item = priceChange(w);
  const omitted = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId }), 'omitted').priceMinor;
  const given = must(at(w, WINDOW, 'price_resolve', { itemId: item.id, contactId: w.contactId, at: WINDOW }), 'given instant').priceMinor;
  assert.equal(omitted, 7000, 'omitted `at` is the book day 01.01.2027');
  assert.equal(given, omitted, `the instant ${WINDOW} is 01.01.2027 in Zurich: one instant, one price (got ${given} vs ${omitted})`);
});

test('DEFECT F2 duplicate_document (prices current) reads its day ONCE: every re-priced line and the validity on one day', () => {
  // `planDuplicate` (document.ts:1937) reads the clock once PER LINE for the price day, and once more (`:1963`, the
  // line this unit changed) for the validity. Across local midnight one draft carries the same item at two prices.
  const w = book('f2');
  const item = priceChange(w);
  const q = must(
    at(w, SETUP, 'quotes_create', {
      contactId: w.contactId,
      validUntil: '2026-12-31',
      lines: [
        { itemId: item.id, quantityMilli: 1000 },
        { itemId: item.id, quantityMilli: 2000 },
      ],
      idempotencyKey: w.key('q'),
    }),
    'quote',
  );
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  const dup = must(duplicateDocument(crossingCtx(w), { documentId: qid }, { prices: 'current' }), 'duplicate');
  const copyId = dup.document?.id ?? dup.documentId;
  const prices = lineDay(w, copyId);
  const validUntil = row(w, 'SELECT valid_until FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, copyId).valid_until;
  assert.equal(new Set(prices).size, 1, `one item, one price day in one draft: ${JSON.stringify(prices)}`);
  // The validity follows the same day: kept (31.12) with the 31.12 price, dropped (01.01) with the 01.01 price.
  assert.equal(validUntil === '2026-12-31', prices[0] === 4000, `validity ${validUntil} and price ${prices[0]} from one day`);
});

test('DEFECT F3 quotes_create reads its day ONCE: the validity check and the price day are one day', () => {
  // `createQuote` reads `today(ctx)` for `validity_in_past` (quotes.ts:420) and the clock again for the price day
  // (quotes.ts:437). Across local midnight a quote valid until 31.12 is accepted as not in the past and priced at 01.01.
  const w = book('f3');
  const item = priceChange(w);
  const q = createQuote(crossingCtx(w), { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: item.id, quantityMilli: 1000 }] });
  if (q.ok) {
    const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
    assert.deepEqual(lineDay(w, qid), [4000], 'validity judged on 31.12, so the line prices on 31.12');
  } else {
    assert.equal(q.error, 'validity_in_past');
  }
});

test('DEFECT F4 quotes_accept reads its day ONCE: the binding-window check and the accepted VAT basis are one day', () => {
  // `acceptQuote` judges `quote_expired` on `today(ctx)` (quotes.ts:669) and A10 stamps the history instant with its
  // own clock read; `quoteFigures` prices the accepted figures on that instant's day (quotes.ts:229). Real eras:
  // 7.7 % until 31.12.2023, 8.1 % from 01.01.2024 (ESTV). Accepted inside the window, taxed as if accepted after it.
  const start = '2023-12-01T09:00:00.000Z';
  const w = book('f4', { start });
  const q = must(
    at(w, start, 'quotes_create', { contactId: w.contactId, validUntil: '2023-12-31', lines: [{ description: 'Gartenplan', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('q') }),
    'quote',
  );
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  must(at(w, start, 'quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') }), 'send');
  const accepted = acceptQuote(crossingCtx(w, '2023-12-31T22:59:59.000Z', '2023-12-31T23:00:01.000Z'), { quoteId: qid });
  if (!accepted.ok) {
    assert.equal(accepted.error, 'quote_expired');
    return;
  }
  const read = must(at(w, '2024-01-05T09:00:00.000Z', 'quotes_get', { quoteId: qid }), 'get');
  const acc = (read.figures ?? read.quote?.figures)?.accepted;
  assert.deepEqual([acc?.vatBasisDate, acc?.vatMinor], ['2023-12-31', 7700], `accepted inside the 31.12.2023 window: ${JSON.stringify(acc)}`);
});

// --- GUARDS (pass on the branch tip) ------------------------------------------------------------------------------

test('GUARD the handed issue day is judged against the BOOK day, not the UTC day (01.01 handed at 23:30Z)', () => {
  for (const [zone, ok] of [[undefined, true], ['UTC', false]]) {
    const w = book(`g1-${zone ?? 'zh'}`, { zone });
    const id = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
    w.clock.set(WINDOW);
    const r = transitionDocument(w.ctx(), { documentId: id, to: 'issued' }, { issueDay: '2027-01-01' });
    if (ok) {
      must(r, 'Zurich: 01.01 is today');
      assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', id).issue_date, '2027-01-01');
    } else {
      assert.deepEqual([r.error, r.reason], ['invalid_input', 'after_today']);
      assert.equal(row(w, 'SELECT status FROM document WHERE id = ?', id).status, 'draft');
    }
  }
});

test('GUARD a malformed or impossible handed day is refused with nothing written', () => {
  const w = book('g2');
  const id = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
  w.clock.set(WINDOW);
  for (const bad of ['2026-02-30', '2026-12-31T10:00:00Z', '31.12.2026', '']) {
    const r = transitionDocument(w.ctx(), { documentId: id, to: 'issued' }, { issueDay: bad });
    assert.equal(r.ok, false, `${bad}: ${JSON.stringify(r)}`);
    assert.equal(r.field, 'issueDay', bad);
  }
  assert.equal(row(w, 'SELECT status FROM document WHERE id = ?', id).status, 'draft');
  assert.equal(row(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', w.workspaceId).n, 0);
});

test('GUARD a JSON round trip (MCP, REST, a stored Vorschlag) drops the in-process issue day', () => {
  const w = book('g3');
  const id = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
  const input = JSON.parse(JSON.stringify({ invoiceId: id, [ISSUE_DAY]: '2026-06-01', idempotencyKey: w.key('i') }));
  must(at(w, WINDOW, 'issue_invoice', input), 'issue');
  assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', id).issue_date, '2027-01-01');
  // structuredClone also skips symbol keys.
  const id2 = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
  must(at(w, WINDOW, 'issue_invoice', structuredClone({ invoiceId: id2, [ISSUE_DAY]: '2026-06-01', idempotencyKey: w.key('i') })), 'issue 2');
  assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', id2).issue_date, '2027-01-01');
});

test('GUARD a keyed issue with a handed day replays: one number, one entry, the first day kept', () => {
  const w = book('g4');
  const id = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
  const key = w.key('iss');
  must(at(w, WINDOW, 'issue_invoice', { invoiceId: id, idempotencyKey: key, [ISSUE_DAY]: '2026-12-31' }), 'issue');
  const first = row(w, 'SELECT number, issue_date, posted_entry_id FROM document WHERE id = ?', id);
  const replay = at(w, '2027-01-02T09:00:00.000Z', 'issue_invoice', { invoiceId: id, idempotencyKey: key });
  must(replay, 'replay without the day');
  const replay2 = at(w, '2027-01-02T09:00:00.000Z', 'issue_invoice', { invoiceId: id, idempotencyKey: key, [ISSUE_DAY]: '2027-01-02' });
  must(replay2, 'replay with another day');
  assert.deepEqual(row(w, 'SELECT number, issue_date, posted_entry_id FROM document WHERE id = ?', id), first);
  assert.deepEqual([first.issue_date, first.number.includes('2026')], ['2026-12-31', true], 'number year is the issue date year');
  assert.equal(row(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id IS NULL', w.workspaceId).n, 1);
  assert.equal(row(w, 'SELECT date FROM journal_entry WHERE id = ?', first.posted_entry_id).date, '2026-12-31', 'entry dated with the document');
});

test('GUARD DST: the book day around the March and October switches (Zurich)', () => {
  const w = book('g5');
  const cases = [
    ['2026-03-28T22:59:59.000Z', '2026-03-28'], // 23:59:59 CET
    ['2026-03-28T23:00:00.000Z', '2026-03-29'], // 00:00 CET on the switch day
    ['2026-03-29T01:00:00.000Z', '2026-03-29'], // 03:00 CEST after the jump
    ['2026-10-24T21:59:59.000Z', '2026-10-24'], // 23:59:59 CEST
    ['2026-10-24T22:00:00.000Z', '2026-10-25'], // 00:00 CEST on the switch day
    ['2026-10-25T01:30:00.000Z', '2026-10-25'], // 02:30 CET, the repeated hour
  ];
  // Retargeted in r5 (09.12.2026) to an invoice issue while orders stayed on D03's UTC day; engine-book-day
  // (12.12.2026) moved orders to the book's day, so the order is probed on the book's day again.
  for (const [iso, day] of cases) {
    const id = must(at(w, iso, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft').document.id;
    must(at(w, iso, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }), 'issue');
    assert.equal(row(w, 'SELECT issue_date FROM document WHERE id = ?', id).issue_date, day, iso);
    const so = must(at(w, iso, 'sales_order_create', { contactId: w.contactId, lines: [{ description: 'Pflege', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: w.key('so') }), 'so');
    assert.equal(row(w, 'SELECT order_date FROM sales_order WHERE id = ?', so.salesOrder.id).order_date, day, `${iso} order (the book's day)`);
  }
});

test('GUARD VAT by Leistungsdatum: a line with its own supply date keeps its era whatever the book day', () => {
  // Real eras (ESTV): 7.7 % until 31.12.2023, 8.1 % from 01.01.2024. An order line supplied on 15.12.2023, read at
  // 00:30 on 01.01.2024 in Zurich, is still 7.7 %; only the line without a supply date takes the book day.
  const start = '2023-12-01T09:00:00.000Z';
  const w = book('g6', { start });
  const so = must(
    at(w, start, 'sales_order_create', {
      contactId: w.contactId,
      lines: [
        { description: 'Geliefert', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2023-12-15' },
        { description: 'Offen', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' },
      ],
      idempotencyKey: w.key('so'),
    }),
    'so',
  );
  // engine-book-day (12.12.2026): the order is on the book's day, so at 23:30Z on 31.12.2023 (00:30 on 01.01.2024 in
  // Zurich) its undated line takes 8.1 %, the dated one keeps 7.7 % (under the r5 cut it was 7.7 % for both).
  const got = must(at(w, '2023-12-31T23:30:00.000Z', 'sales_order_get', { salesOrderId: so.salesOrder.id }), 'get');
  assert.equal((got.totals ?? got.salesOrder?.totals).taxMinor, 7700 + 8100, 'order (the book\'s day)');
  // The book's day is probed on an invoice issued at that instant: the dated line keeps 7.7 %, the undated one takes
  // the issue day 01.01.2024 (8.1 %).
  const id = must(
    at(w, start, 'create_document', {
      type: 'invoice',
      contactId: w.contactId,
      lines: [
        { description: 'Geliefert', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2023-12-15' },
        { description: 'Offen', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' },
      ],
      idempotencyKey: w.key('d'),
    }),
    'draft',
  ).document.id;
  must(at(w, '2023-12-31T23:30:00.000Z', 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') }), 'issue');
  assert.deepEqual(Object.values(row(w, 'SELECT issue_date, tax_minor FROM document WHERE id = ?', id)), ['2024-01-01', 7700 + 8100], 'invoice (book day)');
});
