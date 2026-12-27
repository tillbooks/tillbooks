// @ts-nocheck
/**
 * The class guard for "one act, one book day" (critic r1 on `claude/sales-book-day`, 09.12.2026).
 *
 * The defect class: one act reads the clock more than once, and two calendar days end up in one document (the price
 * of one line on 31.12 and of the next on 01.01, a validity judged on one day and the VAT basis on the next). It
 * failed the recurring unit twice and this unit once. Spot tests name the sites someone thought of; this guard runs
 * EVERY sales verb that writes a calendar day under a clock that crosses local midnight inside the act.
 *
 * The clock (`crossingClock`): each `now()` returns an instant one millisecond after the last. In a Zurich book,
 * starting `k` milliseconds before 23:00:00.000Z on 31.12.2026, the first `k` reads are 31.12 (local) and every later
 * read is 01.01.2027. `k = 1` is the brief's clock (22:59:59.999Z, the second read crosses). The guard sweeps `k`
 * over every read the act makes, so ANY two reads that each decide a day straddle midnight in one of the runs,
 * whichever read comes first, audit stamps included. `k = 0` runs the whole act after local midnight and before UTC
 * midnight, where a day cut on UTC (31.12) and the book's day (01.01) disagree: the other half of the class.
 *
 * What is a day: the act's rows (every table, diffed before and after) and its answer are scanned for the day
 * witnesses the fixture makes visible: a bare 31.12.2026 or 01.01.2027 (an issue date, an order date, a ship day, a
 * stock movement day, an entry date, a VAT basis), a number's year (2026 or 2027), the price of the fixture item
 * (50.00 until 31.12, 60.00 from 01.01) and the EUR rate (0.95 on 31.12, 0.93 on 01.01). A verb's verdict adds its
 * own (a validity of 31.12 accepted means 31.12). Every witness of one act must name the same day, and a driven verb
 * must show at least one.
 *
 * Which verbs: every `write` registration in `src/api/*.ts` that DIRECTLY calls an identifier imported from
 * `src/core/sales` (found by parsing the registry, so a new one fails this file until it is classified), plus the
 * composites that reach sales through another module, named by hand in `COMPOSITES` (the parse cannot see them; that
 * list is what was found, not a proof that there are no others). Each is DRIVEN here or EXEMPT with its reason.
 *
 * What it cannot see: two ACTS that write one ledger column on two calendars (critic r2 R2-S1, the stocktake against
 * the Lieferschein). A one-act guard checks one act; the stock movement day is an explicit exemption below.
 *
 * The r5 cut (09.12.2026) kept orders and Lieferscheine on D03's UTC day and hid their day columns. engine-book-day
 * (12.12.2026) moved the whole engine to the book's day: the D03 exemptions and `EXEMPT_DAY_COLUMNS` are gone, and
 * the registry parse covers the write verbs of src/core/stock, inventory, purchase and procurement too. Each of those
 * is DRIVEN, or listed with its reason: master data that dates nothing, or (honestly) NOT YET DRIVEN by this crossing
 * clock. A not-yet-driven verb still cuts its day through the chokepoint (test/time/book-day-guard.test.mjs), and
 * since r3 every verb runs in one book act (test/time/book-act.test.mjs): one clock read decides its day by
 * construction. The driven list below stays the witness that the rows carry that day.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, amounts and rates; a published SIX sample QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { observeBookDays } from '../../dist/core/time/day.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

const SETUP = '2026-12-01T09:00:00.000Z';
/** 00:00:00.000 on 01.01.2027 in Zurich (CET). */
const LOCAL_MIDNIGHT_MS = Date.parse('2026-12-31T23:00:00.000Z');
const D1 = '2026-12-31';
const D2 = '2027-01-01';
const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
/** A sweep longer than this is cut (no act here comes close; the cap only bounds a runaway). */
const MAX_READS = 400;

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** The brief's clock: `k` reads before local midnight, then one millisecond per read. It remembers what it answered. */
function crossingClock(k) {
  let n = 0;
  const start = LOCAL_MIDNIGHT_MS - k;
  const answered = new Set();
  return {
    now: () => {
      const v = new Date(start + n++).toISOString();
      answered.add(v);
      return v;
    },
    reads: () => n,
    answered,
  };
}

/** A VAT-registered Zurich book (the default `time.zone`) whose clock the guard swaps for the act. */
function book(seed) {
  let impl = { now: () => SETUP };
  const clock = { now: () => impl.now(), set: (iso) => (impl = { now: () => iso }), use: (c) => (impl = c) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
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
  w.run = (name, input = {}) => call(w.deps, name, { workspaceId: w.workspaceId, ...input });
  w.setup = (name, input = {}) => {
    w.clock.set(SETUP);
    return must(w.run(name, input), name);
  };
  return w;
}

function setSetting(w, key, value) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), SETUP, 'owner');
}

const one = (w, sql, ...args) => w.store.db.prepare(sql).get(...args);
const idOf = (res) => res.quote?.id ?? res.document?.id ?? res.quoteId ?? res.documentId;

// --- Fixtures (each names its day witnesses) ------------------------------------------------------------------------

/** The fixture item: its contact price is 50.00 until 31.12.2026 and 60.00 from 01.01.2027. */
function priceItem(w) {
  const item = w.setup('create_item', { name: 'Hosting', defaultUnitPriceMinor: 4100, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }).item;
  const list = w.setup('price_lists_upsert', { name: 'Gartenbau', contactId: w.contactId, idempotencyKey: w.key('pl') });
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  w.setup('price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: w.key('p1') });
  w.setup('price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: D2, idempotencyKey: w.key('p2') });
  return item;
}

/** A stock-tracked price item with 10 on hand at a location (received 01.12.2026). */
function stockedPriceItem(w) {
  const item = priceItem(w);
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = w.setup('stock_location_upsert', { name: 'Lager Nord', idempotencyKey: w.key('loc') });
  const locationId = loc.location?.id ?? loc.locationId;
  w.setup('stock_move', { itemId: item.id, locationId, qty: 10, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-12-01', idempotencyKey: w.key('recv') });
  return { item, locationId };
}

/** A confirmed order of 2 of the stocked item at 01.12.2026. */
function confirmedOrder(w) {
  const { item, locationId } = stockedPriceItem(w);
  const soId = w.setup('sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, description: 'Hosting', quantityMilli: 2000, unitPriceMinor: 4100, taxCode: 'UST81' }], idempotencyKey: w.key('so') }).salesOrder.id;
  w.setup('sales_order_confirm', { salesOrderId: soId, idempotencyKey: w.key('soc') });
  return { soId, locationId, item };
}

/** An issued Lieferschein of a confirmed order (issued 01.12.2026). */
function issuedNote(w) {
  const { soId, locationId } = confirmedOrder(w);
  const dn = w.setup('delivery_note_create', { salesOrderId: soId, locationId, idempotencyKey: w.key('dn') }).deliveryNote.id;
  w.setup('delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: w.key('dni') });
  return { soId, dn, locationId };
}

/** A vendor, a stocked item and a location for the purchase seam. */
function purchaseBase(w) {
  const vendorId = w.setup('create_contact', { partyRole: 'vendor', name: 'Fiktiv Baustoffe GmbH', idempotencyKey: w.key('v') }).contact.id;
  const item = w.setup('create_item', { name: 'Kies', defaultUnitPriceMinor: 900, idempotencyKey: w.key('pi') }).item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = w.setup('stock_location_upsert', { name: 'Wareneingang', idempotencyKey: w.key('ploc') });
  return { vendorId, itemId: item.id, locationId: loc.location?.id ?? loc.locationId };
}

/** A sent PO of 5 (created 01.12.2026) and its line id. */
function sentPo(w) {
  const base = purchaseBase(w);
  const poId = w.setup('po_upsert', { supplierContactId: base.vendorId, lines: [{ itemId: base.itemId, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: w.key('po') }).poId;
  w.setup('po_send', { poId, idempotencyKey: w.key('pos') });
  const lineId = w.run('po_get', { poId }).lines[0].id;
  return { ...base, poId, lineId };
}

const FREE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 12300, taxCode: 'UST81' };

function quoteDraft(w, extra = {}) {
  return idOf(w.setup('quotes_create', { contactId: w.contactId, lines: [{ ...FREE, description: 'Gartenplan' }], idempotencyKey: w.key('q'), ...extra }));
}

function invoiceDraft(w) {
  return idOf(w.setup('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ ...FREE, description: 'Beratung' }], idempotencyKey: w.key('d') }));
}

/** VAT registration starts 01.01.2027: a closed method era `none` until 31.12.2026 (the workspace row is effektiv). */
function registeredFrom2027(w) {
  w.store.db
    .prepare("INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by) VALUES (?, '2000-01-01', ?, 'none', 'soll', ?, 'owner')")
    .run(w.workspaceId, D1, SETUP);
}

/** Verdict witnesses: an `ok` answer is one day, a named refusal the other. */
const verdict = (label, okDay, refusal, refusalDay) => (res) => {
  if (res.ok) return [[label, okDay]];
  if (res.error === refusal) return [[label, refusalDay]];
  return [];
};

// --- The verbs ------------------------------------------------------------------------------------------------------

/**
 * DRIVEN: `setup(w)` builds the state at SETUP and returns the act's input; `verdict(res, w, input)` adds the
 * witnesses only the answer can give. `allow` lists the refusals that are a legitimate outcome on one of the days.
 */
const DRIVEN = {
  quotes_create: {
    setup: (w) => {
      const item = priceItem(w);
      return { contactId: w.contactId, validUntil: D1, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: w.key('act') };
    },
    verdict: verdict('validity verdict', D1, 'validity_in_past', D2),
  },
  quotes_update: {
    setup: (w) => {
      const item = priceItem(w);
      return { quoteId: quoteDraft(w), patch: { contactId: w.contactId, validUntil: D1, lines: [{ itemId: item.id, quantityMilli: 1000 }] }, idempotencyKey: w.key('act') };
    },
    verdict: verdict('validity verdict', D1, 'validity_in_past', D2),
  },
  duplicate_document: {
    setup: (w) => {
      setSetting(w, 'documents.duplicate.prices', 'current');
      const item = priceItem(w);
      const qid = idOf(
        w.setup('quotes_create', {
          contactId: w.contactId,
          validUntil: D1,
          lines: [{ itemId: item.id, quantityMilli: 1000 }, { itemId: item.id, quantityMilli: 2000 }],
          idempotencyKey: w.key('q'),
        }),
      );
      return { documentId: qid, idempotencyKey: w.key('act') };
    },
    // The copy keeps a validity that has not ended on its day (31.12) and drops it on 01.01.
    verdict: (res, w) => {
      if (!res.ok) return [];
      const v = one(w, 'SELECT valid_until FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, idOf(res)).valid_until;
      return [['carried validity', v === D1 ? D1 : D2]];
    },
  },
  create_document: {
    setup: (w) => {
      const item = priceItem(w);
      return { type: 'invoice', contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: w.key('act') };
    },
  },
  update_document: {
    setup: (w) => {
      const item = priceItem(w);
      return { documentId: invoiceDraft(w), patch: { lines: [{ itemId: item.id, quantityMilli: 1000, fillFromItem: true }] }, idempotencyKey: w.key('act') };
    },
  },
  document_edit: {
    setup: (w) => {
      const item = priceItem(w);
      return { documentId: invoiceDraft(w), ops: [{ op: 'line_add', line: { itemId: item.id, fillFromItem: true } }, { op: 'line_add', line: { itemId: item.id, quantityMilli: 2000, fillFromItem: true } }], idempotencyKey: w.key('act') };
    },
  },
  // A10 US-A10.33: two saved lines of the fixture item, priced again on the day they are added.
  'document_edit (saved lines)': {
    verb: 'document_edit',
    setup: (w) => {
      const item = priceItem(w);
      const rows = [{ itemId: item.id, quantityMilli: 1000, taxCode: 'UST81' }, { itemId: item.id, quantityMilli: 2000, taxCode: 'UST81' }];
      const lineSetId = w.setup('line_set_save', { name: 'Hosting', rows, idempotencyKey: w.key('ls') }).lineSet.id;
      return { documentId: invoiceDraft(w), ops: [{ op: 'saved_lines_add', lineSetId, prices: 'current' }], idempotencyKey: w.key('act') };
    },
  },
  sales_order_add_line_set: {
    setup: (w) => {
      const item = priceItem(w);
      const rows = [{ itemId: item.id, quantityMilli: 1000, taxCode: 'UST81' }, { itemId: item.id, quantityMilli: 2000, taxCode: 'UST81' }];
      const lineSetId = w.setup('line_set_save', { name: 'Hosting', rows, idempotencyKey: w.key('ls') }).lineSet.id;
      const salesOrderId = w.setup('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: w.key('so') }).salesOrder.id;
      return { salesOrderId, lineSetId, prices: 'current', idempotencyKey: w.key('act') };
    },
  },
  // A10 US-A10.34: the day a word of an issued invoice was put right.
  issued_document_edit: {
    setup: (w) => {
      setSetting(w, 'documents.edit_after_issue', 'on');
      const documentId = invoiceDraft(w);
      w.setup('update_document', { documentId, patch: { dueDate: '2026-12-20' }, idempotencyKey: w.key('due') }); // an old day the answer repeats, no witness
      w.setup('issue_invoice', { invoiceId: documentId, idempotencyKey: w.key('is') });
      return { documentId, fields: { title: 'Gartenumbau Nord', reference: 'Bestellung 12' }, idempotencyKey: w.key('act') };
    },
  },
  quotes_send: {
    // Registered from 01.01.2027 and a line without a VAT code: the registration day decides, the issue dates.
    setup: (w) => {
      registeredFrom2027(w);
      return { quoteId: quoteDraft(w, { lines: [{ description: 'Gartenplan', quantityMilli: 1000, unitPriceMinor: 12300 }] }), idempotencyKey: w.key('act') };
    },
    verdict: verdict('needs_tax_code verdict', D1, 'needs_tax_code', D2),
  },
  quotes_accept: {
    setup: (w) => {
      const qid = quoteDraft(w, { validUntil: D1 });
      w.setup('quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') });
      return { quoteId: qid, idempotencyKey: w.key('act') };
    },
    verdict: verdict('binding-window verdict', D1, 'quote_expired', D2),
  },
  quotes_expire_sweep: {
    setup: (w) => {
      const qid = quoteDraft(w, { validUntil: D1 });
      w.setup('quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') });
      w.sweptQuote = qid;
      return { idempotencyKey: w.key('act') };
    },
    verdict: (res, w) => {
      if (!res.ok) return [];
      const status = one(w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, w.sweptQuote).status;
      return [['expiry verdict', status === 'expired' ? D2 : D1]];
    },
  },
  transition_document: {
    setup: (w) => ({ documentId: invoiceDraft(w), to: 'issued', idempotencyKey: w.key('act') }),
  },
  issue_invoice: {
    setup: (w) => ({ invoiceId: invoiceDraft(w), idempotencyKey: w.key('act') }),
  },
  // A composite reaching sales through src/core/deals: the seeded VAT code is the one day it decides (F5).
  deals_to_quote: {
    setup: (w) => {
      registeredFrom2027(w);
      w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
      w.dealId = w.setup('deals_create', { contactId: w.contactId, title: 'Gartenumbau', valueMinor: 250000, idempotencyKey: w.key('dc') }).deal.id;
      return { dealId: w.dealId, idempotencyKey: w.key('act') };
    },
    verdict: (res, w) => {
      if (!res.ok) return [];
      const code = one(w, 'SELECT tax_code FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position', w.workspaceId, res.quoteId).tax_code;
      return [['seeded VAT code (registered from 01.01)', code === null ? D1 : D2]];
    },
  },
  // --- D03: orders and Lieferscheine on the book's day (engine-book-day) ---
  sales_order_create: {
    setup: (w) => {
      const item = priceItem(w);
      return { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: w.key('act') };
    },
  },
  sales_order_update: {
    setup: (w) => {
      const item = priceItem(w);
      const soId = w.setup('sales_order_create', { contactId: w.contactId, lines: [{ ...FREE }], idempotencyKey: w.key('so') }).salesOrder.id;
      return { salesOrderId: soId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: w.key('act') };
    },
  },
  sales_order_duplicate: {
    setup: (w) => {
      const item = priceItem(w);
      const soId = w.setup('sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: w.key('so') }).salesOrder.id;
      return { salesOrderId: soId, idempotencyKey: w.key('act') };
    },
  },
  // US-D03.43: an agreement prices an omitted price on the day it is agreed; a call-off prices nothing and is dated.
  sales_agreement_save: {
    setup: (w) => {
      w.setup('settings_set', { key: 'sales_orders.call_off', value: 'on', idempotencyKey: w.key('set') });
      return { contactId: w.contactId, lines: [{ itemId: priceItem(w).id, quantityMilli: 1000 }], idempotencyKey: w.key('act') };
    },
    verdict: (res) => (res.ok ? [['agreed price', res.lines[0].unitPriceMinor === 6000 ? D2 : D1], ['number year', res.agreement.number.startsWith('RA-2027') ? D2 : D1]] : []),
  },
  sales_agreement_call_off: {
    setup: (w) => {
      w.setup('settings_set', { key: 'sales_orders.call_off', value: 'on', idempotencyKey: w.key('set') });
      const a = w.setup('sales_agreement_save', { contactId: w.contactId, validFrom: D2, lines: [{ ...FREE }], idempotencyKey: w.key('ag') });
      return { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 1000 }], idempotencyKey: w.key('act') };
    },
    verdict: (res) => [['days of the agreement', res.ok ? D2 : D1]],
  },
  sales_order_from_quote: {
    // Registered until 31.12 only would refuse on 01.01 (R5-M1); a plain accepted quote witnesses the order day.
    setup: (w) => {
      const qid = quoteDraft(w);
      w.setup('quotes_send', { quoteId: qid, idempotencyKey: w.key('qs') });
      w.setup('quotes_accept', { quoteId: qid, idempotencyKey: w.key('qa') });
      return { quoteId: qid, idempotencyKey: w.key('act') };
    },
  },
  sales_order_invoice: {
    // Registered from 01.01.2027 and an order line without a VAT code (fine on 01.12): the invoice judges the
    // registration on its day (needs_tax_code on 01.01), the one day this act decides.
    setup: (w) => {
      registeredFrom2027(w);
      const { item, locationId } = stockedPriceItem(w);
      const soId = w.setup('sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.id, description: 'Hosting', quantityMilli: 2000, unitPriceMinor: 4100, taxCode: null }], idempotencyKey: w.key('so') }).salesOrder.id;
      w.setup('sales_order_confirm', { salesOrderId: soId, idempotencyKey: w.key('soc') });
      const dn = w.setup('delivery_note_create', { salesOrderId: soId, locationId, idempotencyKey: w.key('dn') }).deliveryNote.id;
      w.setup('delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: w.key('dni') });
      return { salesOrderId: soId, idempotencyKey: w.key('act') };
    },
    verdict: verdict('needs_tax_code verdict', D1, 'needs_tax_code', D2),
  },
  delivery_note_create: {
    setup: (w) => {
      const { soId, locationId } = confirmedOrder(w);
      return { salesOrderId: soId, locationId, idempotencyKey: w.key('act') };
    },
  },
  delivery_note_issue: {
    setup: (w) => {
      const { soId, locationId } = confirmedOrder(w);
      const dn = w.setup('delivery_note_create', { salesOrderId: soId, locationId, idempotencyKey: w.key('dn') }).deliveryNote.id;
      return { deliveryNoteId: dn, idempotencyKey: w.key('act') };
    },
  },
  delivery_note_reverse: {
    setup: (w) => ({ deliveryNoteId: issuedNote(w).dn, reason: 'Falsch geliefert', idempotencyKey: w.key('act') }),
  },
  // --- Stock and inventory: the movement day and the stocktake freeze ---
  stock_move: {
    setup: (w) => {
      const { item, locationId } = stockedPriceItem(w);
      return { itemId: item.id, locationId, qty: -1, reason: 'issue', idempotencyKey: w.key('act') };
    },
  },
  inventory_adjust: {
    setup: (w) => {
      const { item, locationId } = stockedPriceItem(w);
      const reasonCodeId = w.setup('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: w.key('rsn') }).reason.id;
      return { itemId: item.id, locationId, qtyDelta: -1, reasonCodeId, idempotencyKey: w.key('act') };
    },
  },
  inventory_stocktake_create: {
    setup: (w) => {
      const { item, locationId } = stockedPriceItem(w);
      return { locationIds: [locationId], itemIds: [item.id], idempotencyKey: w.key('act') };
    },
  },
  // --- Purchasing: the order day, the receipt day ---
  po_upsert: {
    setup: (w) => {
      const base = purchaseBase(w);
      return { supplierContactId: base.vendorId, lines: [{ itemId: base.itemId, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: w.key('act') };
    },
  },
  receipt_record: {
    setup: (w) => {
      const po = sentPo(w);
      return { poId: po.poId, locationId: po.locationId, lines: [{ poLineId: po.lineId, qty: 5 }], idempotencyKey: w.key('act') };
    },
  },
  po_bill_draft: {
    setup: (w) => {
      const po = sentPo(w);
      w.setup('receipt_record', { poId: po.poId, locationId: po.locationId, lines: [{ poLineId: po.lineId, qty: 5 }], idempotencyKey: w.key('rr') });
      return { poId: po.poId, idempotencyKey: w.key('act') };
    },
  },
  goods_receipt_create: {
    setup: (w) => {
      const po = sentPo(w);
      // receivedAt is required and the caller's (a day no witness reads); the GR number year is the act's.
      return { poId: po.poId, receivedAt: '2026-12-01', defaultLocationId: po.locationId, idempotencyKey: w.key('act') };
    },
  },
  // --- Critic r1 EBD-3: the three acts that read the clock more than once ---
  landed_cost_voucher_create: {
    setup: (w) => {
      const po = sentPo(w);
      w.setup('receipt_record', { poId: po.poId, locationId: po.locationId, lines: [{ poLineId: po.lineId, qty: 5 }], idempotencyKey: w.key('rr') });
      const grLineId = one(w, 'SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? ORDER BY rowid LIMIT 1', w.workspaceId).id;
      const account = (n) => one(w, 'SELECT id FROM account WHERE workspace_id = ? AND number = ?', w.workspaceId, n).id;
      return {
        costLines: [{ componentType: 'freight', amountMinor: 4000 }],
        targetGrLineIds: [grLineId],
        inventoryAccountId: account('1200'),
        clearingAccountId: account('2300'),
        idempotencyKey: w.key('act'),
      };
    },
  },
  requisition_upsert: {
    setup: (w) => ({ neededBy: '2027-02-01', description: 'Bedarf', lines: [{ description: 'Werkzeug', qtyMilli: 1000, estimatedUnitCostRappen: 10000 }], idempotencyKey: w.key('act') }),
    // The number year witnesses itself (NUMBERED); the row instant is witnessed by its book day.
    verdict: (res, w) => {
      const row = one(w, 'SELECT created_at FROM requisition WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1', w.workspaceId);
      return row === undefined ? [] : [['requisition.created_at (book day)', zurichDay(row.created_at)]];
    },
  },
  retainer_generate_invoice: {
    setup: (w) => {
      // A November Mandat billed in arrears, payable on the act's own day (dueDays 0): the invoice's due date is the
      // act's book day, read with the period gate on one clock read.
      const r = w.setup('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 250000, includedHours: 1, startsOn: '2026-11-01', taxCode: 'UST81', dueDays: 0, idempotencyKey: w.key('ret') });
      return { retainerId: r.retainer?.id ?? r.retainerId, periodKey: '2026-11', idempotencyKey: w.key('act') };
    },
  },
  // --- Critic r2 R2-2: the number year was read apart from the row's instant (nextNumber read the clock itself) ---
  supplier_return_create: {
    setup: (w) => {
      const po = sentPo(w);
      const gr = w.setup('goods_receipt_create', { poId: po.poId, receivedAt: '2026-12-01', defaultLocationId: po.locationId, idempotencyKey: w.key('gc') }).goodsReceipt;
      w.setup('goods_receipt_upsert_lines', { grId: gr.id, ops: [{ op: 'add', poLineId: po.lineId, qty: 5 }], idempotencyKey: w.key('gl') });
      w.setup('goods_receipt_post', { grId: gr.id, idempotencyKey: w.key('gp') });
      const grLineId = one(w, 'SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ? ORDER BY rowid LIMIT 1', w.workspaceId, gr.id)?.id
        ?? one(w, 'SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1', w.workspaceId).id;
      // The return date is the caller's (a day no witness reads); the number year and the row instant are the act's.
      return { kind: 'goods', grId: gr.id, returnDate: '2026-12-01', lines: [{ grLineId, qty: 1 }], idempotencyKey: w.key('act') };
    },
  },
  issue_credit_note: {
    setup: (w) => {
      const inv = invoiceDraft(w);
      w.setup('issue_invoice', { invoiceId: inv, idempotencyKey: w.key('ii') });
      const cn = w.setup('create_credit_note', { fromInvoiceId: inv, mode: 'full', reason: 'Storno', idempotencyKey: w.key('cn') });
      return { creditNoteId: idOf(cn), idempotencyKey: w.key('act') };
    },
  },
};

/** EXEMPT: a sales write verb that decides no calendar day in its act, with the reason. */
const EXEMPT = {
  // A46 K3: the hand-over between two companies of a group. Its days are those of the issued document, frozen in the item;
  // today only answers whether both companies are in one group now, and every row is stamped with an instant.
  ic_document_send: 'hands an issued document over as it stands; today only asks whether the partner is in the group',
  ic_document_take: 'takes the days the sender froze; today only finds the own default account for the partner',
  ic_document_reject: 'sends an item back with a reason and an instant; no calendar day',
  // D00 US-D00.54 (G0): the take writes only the values the read showed (the version binds each new value); a day
  // that moves a price makes it refuse draft_changed, so the act decides no calendar day of its own.
  document_item_changes_apply: 'writes only the values document_item_changes showed (version-bound); a moved day refuses draft_changed',
  // D04.4a: a price rule as a draft. It prices no document, and its days are the ones the person typed.
  price_rules_draft: 'a draft price rule, no document; its from and to are given, stamped with an instant',
  price_rules_drop: 'deletes a draft price rule, no document, no day',
  // A10 D315: both write a stored state of the draft back, prices and dates included; no price is asked again.
  document_undo: 'writes the stored state before a change back, dates and prices as they were',
  // A10 US-A10.33: a set carries no day; the act that adds it is driven above.
  line_set_save: 'lines under a name, no document: no day is kept and no price is asked for one',
  line_set_delete: 'deletes a name and its lines, no document, no day',
  document_restore: 'writes a stored state back, dates and prices as they were',
  // Master data and settings: no document, no day.
  contacts_tag: 'contact master data, no document day',
  contacts_log_activity: 'an activity note stamped with an instant, no calendar day',
  contacts_merge: 'contact master data (re-points documents, dates none)',
  contacts_set_head_office: 'contact master data, no document day',
  contacts_import: 'contact master data',
  contact_template_save: 'contact master data',
  contact_template_delete: 'contact master data',
  contacts_anonymise: 'erasure of contact data, no document day',
  contacts_set_standing: 'the days are the caller\'s own; the answer\'s state reads bookToday, pinned in test/sales/customer-standing.test.mjs',
  contacts_set_credit_limit: 'a figure about the contact, no document day (asked_at is an audit instant)',
  contacts_decide_credit_limit: 'a decision about a figure, no document day (decided_at is an audit instant)',
  set_invoice_account: 'which account invoices to come are paid into: the day only judges the IBAN, chosen_at is an instant',
  create_contact: 'contact master data',
  update_contact: 'contact master data',
  archive_contact: 'contact master data',
  unarchive_contact: 'contact master data',
  set_creditor_profile: 'workspace configuration',
  set_ebill_config: 'workspace configuration',
  create_item: 'item master data',
  update_item: 'item master data',
  archive_item: 'item master data',
  unarchive_item: 'item master data',
  delete_item: 'item master data',
  items_upsert: 'item master data',
  items_bulk_update: 'item master data',
  items_import_preview: 'item master data (a preview)',
  items_import_commit: 'item master data',
  item_categories_upsert: 'item master data',
  item_categories_delete: 'item master data',
  item_components_set: 'item master data (one book-day read for the set check, nothing dated)',
  sales_agreement_close: 'D03 US-D03.43: ends or opens an agreement; the instant is kept, no day is dated',
  customer_days_left_set: 'customer master data (US-D03.55): a number of days, nothing is dated by the book',
  item_substitute_set: 'item master data (US-D03.42): its from and to days are given, nothing is dated by the book',
  item_site_set: 'item master data per warehouse (D00 G3): no date is written or read',
  item_history_restore: 'item master data: one field through its own writer (D00 US-D00.25), nothing dated',
  item_copy_to_sites: 'item master data per warehouse (D00 G3): each target is one item_site_set, nothing dated',
  price_lists_upsert: 'price master data (its validFrom is the caller\'s, taken as written)',
  price_lists_set_price: 'price master data (its validFrom is the caller\'s, taken as written)',
  price_lists_unset_price: 'price master data',
  price_lists_delete: 'price master data',
  // D00 G1: the units-and-prices verbs date nothing on the book's calendar.
  price_lists_set_group_price: 'price master data (its validFrom is the caller\'s, taken as written)',
  price_change_decide: 'price master data (decided_at is an audit instant, no book day)',
  item_unit_set: 'item master data (a unit and its factor)',
  unit_conversion_set: 'item master data (a company conversion between two units)',
  sales_order_confirm: 'stamps confirmed_at, an instant; the year-end accrual cuts it on the book\'s day (engine-book-day); one read since the sweep',
  sales_order_unconfirm: 'clears confirmed_at and writes no day; the instant of its history line is one read',
  sales_order_cancel: 'stamps cancelled_at, an instant; one read since the sweep',
  delivery_note_set_shipping: 'the parcel of a note, dates nothing (the audit row is an instant)',
  sales_order_set_dates: 'the days the caller names, taken as written; none is the book day',
  sales_order_reserve_lots: 'reads the book day to judge whether a lot is free; writes no day, changed_at is an instant',
  sales_order_hold: 'stamps hold_at, an instant; one read',
  sales_order_release: 'stamps release_at, an instant; one read',
  sales_order_close_remainder: 'stamps closed_at, an instant; one read',
  quotes_decline: 'a status row (an instant), no calendar day',
  quotes_revise: 'a new draft version of frozen lines (as copied), dated nothing until it is sent',
  quotes_convert: 'A10 convertDocument copies the frozen lines into a draft, dated nothing until issue',
  convert_document: 'copies the frozen lines into a draft, dated nothing until issue',
  create_credit_note: 'a draft credit note of the invoice\'s frozen lines, dated nothing until issue',
  // Outbound and renders: they read the stored days, they decide none.
  send_invoice: 'the dispatch of an issued invoice: reads its stored dates, stamps instants',
  sales_order_send: 'the dispatch of an order: reads its stored dates, stamps instants',
  sales_order_render: 'a render of stored dates (a draft falls back to the read day, nothing written)',
  delivery_note_render: 'a render of stored dates (a draft falls back to the read day, nothing written)',
  delivery_note_notify: 'the dispatch of an issued note: reads its stored dates, stamps instants',
  ebill_prepare: 'the eBill payload of an issued invoice: one read (the ship day) since sales-book-day, its stored dates',
  ebill_transmit: 'the transmission log: instants only',
  // Composites that reach src/core/sales through another module (critic r2: the registry parse does not see them).
  portal_quote_accept:
    'judges the grant fence and the quote on the book\'s day of one instant (portal/grants.ts, engine-book-day); its ' +
    'fixture needs a portal grant, so it is not driven here (residual)',
  project_from_quote: 'creates a project from the quote\'s lines; stamps instants, decides no calendar day',
  billing_generate_invoice: 'an invoice draft whose supply days come from the time entries (workDayOf of started_at); dated at issue',
  inventory_move: 'the movement day is the caller\'s effectiveDate (required, taken as written); no number, no other day',
  inventory_transfer: 'the movement day is the caller\'s effectiveDate (required, taken as written); no number, no other day',
  stock_request_save: 'a day the person states; the number\'s year is the book day (test/inventory/stock-requests.test.mjs)',
  stock_request_send: 'the transfer day is the caller\'s, else the book day (test/inventory/stock-requests.test.mjs)',
  lot_merge: 'the day is the caller\'s, never later than the book day, else the book day (test/inventory/lot-merge.test.mjs)',
  stock_repeat_save: 'days the person states; whether they lie too far back is asked of the book day (test/inventory/stock-repeats.test.mjs)',
  stock_repeat_book: 'the movement day is the day of the repeat or the caller\'s; due and the way back count from the book day (test/inventory/stock-repeats.test.mjs)',
  stock_repeat_skip: 'names a day the repeat has; the instant is kept, no day is dated',
  stock_repeat_close: 'ends or opens a repeat; the instant is kept, no day is dated',
  container_set: 'says what an item is; the instant is kept, no day is dated',
  container_follow: 'changes lines of a draft invoice; dated at issue',
  container_fill: 'adds lines to a draft invoice through document_edit; dated at issue',
  container_return: 'credit notes made and issued by their own verbs, which date them (test/sales/containers.test.mjs)',
  container_keep: 'the day is the caller\'s, never later than the book day, else the book day (test/sales/containers.test.mjs)',
  stock_request_close: 'ends or opens a request; the instant is kept, no day is dated',
  po_draft_from_sales_order: 'a purchase-order draft; poDraftFromSalesOrder reads no day (the purchase module dates the PO later)',
};

/**
 * The write verbs of src/core/stock, inventory, purchase and procurement (engine-book-day) that are not DRIVEN above.
 * MASTER: master data and configuration, no document or movement day. NOT_YET_DRIVEN: honestly, these may decide a
 * day and are not driven by the crossing clock yet: their day cuts go through the chokepoint (the book-day guard in
 * test/time scans every one), and "one clock read decides the act's day" holds for them by construction since r3:
 * the registry's dispatch runs every verb in one book act (`inBookAct`, proven for every registered verb without
 * driving it by test/time/book-act.test.mjs). What stays unproven for them is a witness of WHICH day their rows
 * carry. A new verb in these modules fails the registry test until it is driven or listed here.
 */
const MASTER = new Set([
  'warehouse_archive', 'warehouse_create', 'warehouse_set_default', 'warehouse_update', 'location_archive',
  'location_create', 'location_set_default', 'location_update', 'inventory_ensure_default_location',
  'inventory_reason_archive', 'inventory_reason_create', 'inventory_reason_update', 'inventory_set_config',
  'goods_receipt_set_config', 'item_set_margin_scheme', 'item_set_tracking_mode', 'lot_archive', 'lot_create', 'lot_item_days_set',
  'lot_set_status', 'lot_update', 'serial_archive', 'serial_create', 'serial_create_bulk', 'serial_set_status',
  'serial_update', 'inventory_valuation_method_set_enabled', 'inventory_valuation_set_default',
  'inventory_valuation_set_item_method', 'inventory_writedown_set', 'inventory_writedown_release', 'inventory_writedown_takeover', 'reorder_policy_set', 'supplier_bonus_agreement_set',
  'supplier_minimum_set', 'supplier_price_import', 'supplier_price_rank_set', 'supplier_price_upsert', 'stock_location_upsert',
  'landed_cost_set_evv',
]);
const NOT_YET_DRIVEN = new Set([
  'apply_supplier_prepayment', 'apply_vendor_credit', 'release_vendor_credit_application', 'approve_vendor_bill', 'attach_receipt', 'capture_commit',
  'capture_discard', 'capture_extract', 'correct_vendor_bill_vat', 'create_bill_series',
  'create_supplier_prepayment', 'create_supplier_prepayment_invoice', 'create_vendor_bill', 'create_vendor_credit', 'evv_file',
  'goods_receipt_accept_lines', 'goods_receipt_cancel', 'goods_receipt_post', 'goods_receipt_reject_lines',
  'goods_receipt_reverse', 'goods_receipt_upsert_lines', 'import_vendor_bills', 'inventory_adjust_batch',
  'inventory_adjust_reverse', 'inventory_stocktake_approve_lines', 'inventory_stocktake_cancel',
  'inventory_stocktake_commit', 'inventory_stocktake_count', 'inventory_stocktake_request_recount',
  'inventory_valuation_create', 'inventory_valuation_discard', 'inventory_valuation_opening', 'inventory_valuation_post',
  'inventory_valuation_reverse', 'landed_cost_allocate_confirm', 'landed_cost_reverse', 'landed_cost_voucher_cancel',
  'link_bill_line', 'match_bill', 'match_three_way_create', 'match_three_way_override',
  'match_three_way_reverse', 'pause_bill_series', 'po_alternative_choose', 'po_alternative_create',
  'po_amendment_apply', 'po_amendment_cancel', 'po_amendment_reject', 'po_amendment_start', 'po_amendment_submit',
  'po_amendment_update_lines', 'po_approve', 'po_cancel', 'po_close_short', 'po_confirm_record', 'po_delete',
  'po_draft_from_candidates', 'po_duplicate', 'po_hold', 'po_import', 'po_mail', 'po_overdue_scan', 'po_release', 'po_reopen', 'po_revise',
  'po_send', 'po_submit', 'post_vendor_bill', 'post_vendor_credit', 'procurement_run_due', 'reclassify_vendor_bill',
  'record_expense', 'refund_supplier_prepayment', 'write_off_supplier_prepayment', 'release_supplier_prepayment_use', 'refund_vendor_credit', 'reject_vendor_bill',
  'release_bill_retention', 'release_supplier_prepayment_application', 'release_supplier_prepayment_use', 'release_vendor_credit_application', 'requisition_approve', 'requisition_cancel', 'requisition_close',
  'requisition_convert_to_po', 'requisition_reject', 'requisition_return', 'requisition_submit',
  'release_vendor_credit_application', 'resolve_bill_series_missed', 'run_due_bill_series', 'set_vendor_bill_hold', 'set_vendor_bill_parts', 'set_vendor_paper', 'drop_vendor_paper', 'correct_vendor_bill', 'change_vendor_bill_due_date',
  'stock_run_valuation', 'stock_stocktake_cancel', 'stock_stocktake_commit', 'stock_stocktake_count', 'stock_stocktake_open',
  'supplier_return_agree', 'supplier_return_ask', 'supplier_return_cancel', 'supplier_return_decline', 'supplier_return_close', 'supplier_return_link_credit',
  'supplier_return_reopen', 'supplier_return_reverse', 'supplier_return_send', 'supplier_return_update',
  'update_vendor_bill_draft', 'update_vendor_bill_reference', 'void_supplier_prepayment', 'void_vendor_bill',
  'void_vendor_credit', 'write_off_migrated_vendor_bill',
]);

/**
 * Write verbs that reach src/core/sales THROUGH another module, which the registry parse cannot see (it follows
 * direct imports only). Named by hand from the critic's r2 list; each is driven or exempt above. Not exhaustive:
 * the parse covers the direct callers completely, this list covers the composites someone found.
 */
const COMPOSITES = ['deals_to_quote', 'portal_quote_accept', 'project_from_quote', 'billing_generate_invoice', 'retainer_generate_invoice', 'po_draft_from_sales_order'];

// --- Witnesses ------------------------------------------------------------------------------------------------------

const DAY_OF = { [D1]: D1, [D2]: D2 };
/** Columns and keys that carry a CALLER's day, taken as written, never the act's. */
const GIVEN_DAY = /^(valid_until|validUntil|valid_from|validFrom|valid_to|supply_date|supplyDate|supply_period_end|supplyPeriodEnd|as_of|asOf|expected_on|expectedOn)$/;
// Every numbered row the act assigns witnesses its year (orders, Lieferscheine and POs carry the year since
// engine-book-day moved them to the book's year).
const NUMBERED = new Set(['document', 'sales_order', 'delivery_note', 'purchase_order', 'goods_receipt_doc', 'landed_cost_voucher', 'requisition', 'supplier_return']);
/** The Zurich calendar day of an instant (the book's zone in this guard). */
const zurichDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
/** Day columns an act writes that are NOT on the book's day. Empty since engine-book-day; kept as the seam for one. */
const EXEMPT_DAY_COLUMNS = {};

function snapshot(w) {
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const snap = new Map();
  for (const t of tables) {
    let rowsOf;
    try {
      rowsOf = w.store.db.prepare(`SELECT * FROM "${t}"`).all();
    } catch {
      continue; // a virtual table's shadow that refuses a plain read
    }
    snap.set(t, rowsOf.map((r) => JSON.stringify(r)));
  }
  return snap;
}

function witnessesOfRows(before, after) {
  const out = [];
  for (const [table, rowsAfter] of after) {
    const seen = new Set(before.get(table) ?? []);
    const oldIds = new Set((before.get(table) ?? []).map((json) => JSON.parse(json).id).filter((id) => id !== undefined));
    for (const json of rowsAfter) {
      if (seen.has(json)) continue;
      const r = JSON.parse(json);
      // A number is the act's only when the act assigned it: a row numbered before the act keeps its old year.
      const assigned = r.id === undefined || !oldIds.has(r.id) || (before.get(table) ?? []).every((b) => JSON.parse(b).id !== r.id || JSON.parse(b).number !== r.number);
      for (const [col, v] of Object.entries(r)) {
        if (GIVEN_DAY.test(col) || EXEMPT_DAY_COLUMNS[`${table}.${col}`] !== undefined) continue;
        if (typeof v === 'string' && DAY_OF[v] !== undefined) out.push([`${table}.${col}`, v]);
        if (col === 'number' && NUMBERED.has(table) && typeof v === 'string' && assigned) {
          if (/2027/.test(v)) out.push([`${table}.number year`, D2]);
          else if (/2026/.test(v)) out.push([`${table}.number year`, D1]);
          // Critic r2 R2-2: the numbered row's own instant witnesses its book day, so a number year read apart from
          // the row's `created_at` (a helper reading the clock itself) shows two days. A row created before the act
          // (01.12) names no witness day.
          if (typeof r.created_at === 'string' && DAY_OF[zurichDay(r.created_at)] !== undefined) out.push([`${table}.created_at (book day)`, zurichDay(r.created_at)]);
        }
        if (/unit_price|price_minor|price_rappen/.test(col) && (v === 5000 || v === 6000)) out.push([`${table}.${col} (fixture price)`, v === 5000 ? D1 : D2]);
        if (/fx_rate$/.test(col) && v !== null && (Number(v) === 0.95 || Number(v) === 0.93)) out.push([`${table}.${col}`, Number(v) === 0.95 ? D1 : D2]);
      }
    }
  }
  return out;
}

function witnessesOfAnswer(value, path = 'answer') {
  const out = [];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...witnessesOfAnswer(v, `${path}[${i}]`)));
  else if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (GIVEN_DAY.test(key)) continue;
      if (typeof v === 'string' && DAY_OF[v] !== undefined) out.push([`${path}.${key}`, v]);
      else if (/unitPrice/.test(key) && (v === 5000 || v === 6000)) out.push([`${path}.${key} (fixture price)`, v === 5000 ? D1 : D2]);
      else out.push(...witnessesOfAnswer(v, `${path}.${key}`));
    }
  }
  return out;
}

/** One act of `name` on a fresh book, its clock crossing local midnight after `k` reads. */
function actAt(label, spec, k) {
  const w = book(`g${label.replace(/[^a-z0-9]/gi, '')}${k}`);
  const input = spec.setup(w);
  const before = snapshot(w);
  const clock = crossingClock(k);
  w.clock.use(clock);
  // Critic r2 R2-2: every instant the chokepoint cuts a day from during the act. The clock reads among them are the
  // reads that DECIDE a day; one act may decide its days from one read only.
  const cut = new Set();
  observeBookDays((instant) => cut.add(instant));
  let res;
  try {
    res = w.run(spec.verb ?? label, input);
  } finally {
    observeBookDays(undefined);
  }
  const reads = clock.reads();
  const dayReads = [...cut].filter((v) => clock.answered.has(v)).sort();
  w.clock.set(SETUP);
  const witnesses = [...witnessesOfRows(before, snapshot(w)), ...witnessesOfAnswer(res), ...(spec.verdict ? spec.verdict(res, w, input) : [])];
  return { res, reads, witnesses, dayReads };
}

// --- The registry drives the list -----------------------------------------------------------------------------------

/** Every `write` registration in src/api that calls an identifier imported from `src/core/<module>`. */
function writeVerbsOf(module) {
  const dir = fileURLToPath(new URL('../../src/api/', import.meta.url));
  const verbs = new Set();
  const importRe = new RegExp(String.raw`import\s*(type\s*)?\{([^}]*)\}\s*from\s*'\.\.\/core\/${module}\/[^']+'`, 'g');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(dir + file, 'utf8');
    const imported = new Set();
    for (const m of src.matchAll(importRe)) {
      if (m[1]) continue;
      for (const part of m[2].split(',')) {
        const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop();
        if (name && !part.trim().startsWith('type ')) imported.add(name);
      }
    }
    if (imported.size === 0) continue;
    for (const chunk of src.split(/(?=\b(?:ctxAction|depsAction)\(\s*')/)) {
      // A comment line may sit between the name and the access string (po_bill_draft).
      const m = chunk.match(/^(?:ctxAction|depsAction)\(\s*'([a-z0-9_]+)',\s*(?:\/\/[^\n]*\n\s*)*'write/);
      if (m && [...imported].some((id) => new RegExp(`\\b${id}\\b`).test(chunk))) verbs.add(m[1]);
    }
  }
  return verbs;
}
const salesWriteVerbs = () => writeVerbsOf('sales');

test('every sales write verb in the registry is driven by the guard or exempt with a reason (a new one fails here)', () => {
  const verbs = salesWriteVerbs();
  assert.ok(verbs.size > 40, `the registry scan found ${verbs.size} sales write verbs; the parser broke`);
  for (const c of COMPOSITES) verbs.add(c);
  const driven = new Set(Object.entries(DRIVEN).map(([label, spec]) => spec.verb ?? label));
  const unclassified = [...verbs].filter((v) => !driven.has(v) && EXEMPT[v] === undefined).sort();
  assert.deepEqual(unclassified, [], 'classify each: drive it below, or exempt it with the reason it decides no calendar day');
  for (const name of [...driven, ...Object.keys(EXEMPT)]) assert.ok(getAction(name) !== undefined, `${name} is not a registered verb`);
  for (const name of Object.keys(EXEMPT)) assert.ok(!driven.has(name), `${name} is both driven and exempt`);
});

test('every stock, inventory, purchase and procurement write verb is driven, master data, or named as not yet driven', () => {
  const verbs = new Set(['stock', 'inventory', 'purchase', 'procurement'].flatMap((m) => [...writeVerbsOf(m)]));
  assert.ok(verbs.size > 100, `the registry scan found ${verbs.size} verbs; the parser broke`);
  const driven = new Set(Object.entries(DRIVEN).map(([label, spec]) => spec.verb ?? label));
  const unclassified = [...verbs].filter((v) => !driven.has(v) && EXEMPT[v] === undefined && !MASTER.has(v) && !NOT_YET_DRIVEN.has(v)).sort();
  assert.deepEqual(unclassified, [], 'classify each: drive it, or list it as MASTER (dates nothing) or NOT_YET_DRIVEN');
  for (const name of [...MASTER, ...NOT_YET_DRIVEN]) {
    assert.ok(getAction(name) !== undefined, `${name} is not a registered verb`);
    assert.ok(!driven.has(name), `${name} is driven and listed`);
    assert.ok(verbs.has(name), `${name} is listed but no longer a write verb of these modules: drop it`);
  }
});

for (const [label, spec] of Object.entries(DRIVEN)) {
  test(`one act, one book day: ${label} across local midnight at every clock read`, () => {
    const first = actAt(label, spec, 1);
    if (process.env.GUARD_DEBUG) console.log(`GUARD ${label}: reads=${first.reads} ok=${first.res.ok} ${first.res.error ?? ""} ${JSON.stringify(first.witnesses)}`);
    assert.ok(first.witnesses.length > 0, `${label}: no day witness; drive it with a fixture that shows its day (${JSON.stringify(first.res).slice(0, 300)})`);
    const total = Math.min(first.reads, MAX_READS);
    for (let k = 0; k <= total; k++) {
      const { res, witnesses, dayReads } = k === 1 ? first : actAt(label, spec, k);
      // One act, one clock read that decides its days (critic r2 R2-2), whether or not a witness shows the day.
      assert.ok(dayReads.length <= 1, `${label}, k=${k}: ${dayReads.length} clock reads cut into a book day in one act ${JSON.stringify(dayReads)}`);
      const days = new Set(witnesses.map(([, d]) => d));
      assert.equal(days.size, 1, `${label}, midnight after read ${k} of ${total}: two days in one act ${JSON.stringify(witnesses)} (ok=${res.ok}${res.ok ? '' : ` ${res.error}`})`);
      // Every read on one side of midnight: the act's day is the book's day of that side, never the UTC day.
      if (k === 0) assert.deepEqual([...days], [D2], `${label}: the whole act after local midnight is 01.01 in the book ${JSON.stringify(witnesses)}`);
      if (k === total) assert.deepEqual([...days], [D1], `${label}: the whole act before local midnight is 31.12 ${JSON.stringify(witnesses)}`);
    }
  });
}
