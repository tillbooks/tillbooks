// @ts-nocheck
/**
 * D00 S1, R8-B1: THE LINE-WRITING CORPUS. Every line-writing verb (and every copier of lines), called the way
 * an existing caller calls it today, with no `fillFromItem`, successes AND refusals. It runs against a dist
 * tree given by URL, so the SAME cases can be run against the engine BEFORE S1 (recorded once into
 * `line-fill-legacy-corpus.json` from a build of `eead40cf6`) and against the engine now
 * (`test/sales/line-fill-legacy-corpus.test.mjs` compares the two).
 *
 * The outcome of a case is the verb's whole answer with the one new read-model key (`filledFromItemAt`)
 * removed: ids are deterministic (`sequenceIdGen`, a fixed clock and one fresh store per case), so any other
 * difference is a behaviour change.
 *
 * Re-record (only when a case is ADDED, never to make a difference go away):
 *   node test/sales/fixtures/line-fill-corpus.mjs --record <url of a pre-S1 dist/>
 *
 * Synthetic data only (Atelier Feldmann GmbH, invented customers and items).
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pinLegacyIssue } from '../../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T09:00:00.000Z';

async function load(distRoot) {
  const m = (p) => import(new URL(p, distRoot).href);
  const [store, context, clock, ids, setup, vat, sales] = await Promise.all([
    m('core/store/sqlite-store.js'),
    m('core/context.js'),
    m('core/clock.js'),
    m('core/ids.js'),
    m('core/setup/index.js'),
    m('core/vat/index.js'),
    m('core/sales/index.js'),
  ]);
  const ledger = await m('core/ledger/index.js');
  return { store, context, clock, ids, setup, vat, sales, ledger };
}

/** One fresh book: two customers (one with a contact price list), four items. */
function book(E) {
  const clock = E.clock.fixedClock(AT);
  const ids = E.ids.sequenceIdGen();
  const store = new E.store.SqliteStore({ clock });
  const workspaceId = E.setup.createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = E.context.makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...E.ledger.ledgerPorts({ store, workspaceId, ids }) });
  E.vat.seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  const S = E.sales;
  const listed = S.createContact(ctx, { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: 'c-listed' }).contact.id;
  const plain = S.createContact(ctx, { partyRole: 'customer', name: 'Bäckerei Sonnenberg', idempotencyKey: 'c-plain' }).contact.id;
  const coded = S.createItem(ctx, { name: 'Gartenplanung', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: 'i-coded' }).item.id;
  const uncoded = S.createItem(ctx, { name: 'Pflanzerde', defaultUnitPriceMinor: 5000, idempotencyKey: 'i-uncoded' }).item.id;
  const euro = S.createItem(ctx, { name: 'Messestand Basel', defaultUnitPriceMinor: 10000, currency: 'EUR', defaultTaxCode: 'UST81', idempotencyKey: 'i-euro' }).item.id;
  const stock = S.createItem(ctx, { name: 'Pflanztrog', defaultUnitPriceMinor: 8000, defaultTaxCode: 'UST81', idempotencyKey: 'i-stock' }).item.id;
  store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, stock);
  const list = S.upsertPriceList(ctx, { name: 'Lindenhof', contactId: listed, idempotencyKey: 'pl' }).priceList.id;
  S.setPriceListPrice(ctx, { priceListId: list, itemId: coded, priceMinor: 9000, validFrom: '2026-01-01', idempotencyKey: 'pl-p' });
  return { ctx, S, listed, plain, coded, uncoded, euro, stock };
}

function acceptedQuote(b, lines, contactId = b.plain) {
  const q = b.S.createQuote(b.ctx, { contactId, lines, idempotencyKey: 'aq' });
  const id = q.document.id;
  b.S.sendQuote(b.ctx, { quoteId: id, idempotencyKey: 'aq-s' });
  b.S.acceptQuote(b.ctx, { quoteId: id, actor: 'user_1', idempotencyKey: 'aq-a' });
  return id;
}

/** The cases, by name. Each returns the verb's answer. Append only; a name is a golden key. */
export const CASES = {
  // --- A10 create_document / update_document: legacy fills nothing ---
  'create_document: item line with price and code': (b) =>
    b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded, unitPriceMinor: 12000, taxCode: 'UST81' }] }),
  'create_document: item line without a code stays without VAT': (b) =>
    b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded, description: 'Planung', unitPriceMinor: 12000 }] }),
  'create_document: item line without a price is refused': (b) =>
    b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded }] }),
  'create_document: unknown item refused': (b) =>
    b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: 'item_nope', unitPriceMinor: 100 }] }),
  'create_document: negative price refused': (b) =>
    b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ description: 'Rabatt', unitPriceMinor: -500 }] }),
  'create_document: quote type, contact with a list, no price list applied': (b) =>
    b.S.createDocument(b.ctx, { type: 'quote', contactId: b.listed, lines: [{ itemId: b.coded, unitPriceMinor: 12000 }] }),
  'create_document: archived item with a price is written': (b) => {
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded, unitPriceMinor: 12000, taxCode: 'UST81' }] });
  },
  'update_document: rewrite of every line keeps an omitted code null': (b) => {
    const d = b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ description: 'alt', unitPriceMinor: 100 }] });
    return b.S.updateDocument(b.ctx, { documentId: d.document.id, patch: { lines: [{ itemId: b.coded, unitPriceMinor: 12000 }, { description: 'frei', quantityMilli: 2500, unitPriceMinor: 4000, taxCode: 'UST26' }] } });
  },
  'update_document: unknown item refused': (b) => {
    const d = b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [] });
    return b.S.updateDocument(b.ctx, { documentId: d.document.id, patch: { lines: [{ itemId: 'item_nope', unitPriceMinor: 1 }] } });
  },
  'update_document: currency patch on a typed draft': (b) => {
    const d = b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded, unitPriceMinor: 12000, taxCode: 'UST81' }] });
    return b.S.updateDocument(b.ctx, { documentId: d.document.id, patch: { currency: 'EUR' } });
  },

  // --- C02 quotes_create / quotes_update: legacy fills an omitted price and code at today ---
  'quotes_create: item line priced from the base and coded from the item': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, quantityMilli: 2000 }] }),
  'quotes_create: contact price list wins': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded }] }),
  'quotes_create: explicit null code stays null': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, taxCode: null }] }),
  'quotes_create: item without a code gets null': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.uncoded }] }),
  'quotes_create: input code on an item line is kept (no direction check without the flag)': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, taxCode: 'VST-M' }] }),
  'quotes_create: free-text line without a price refused': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ description: 'frei' }] }),
  'quotes_create: archived item without a price refused': (b) => {
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded }] });
  },
  'quotes_create: archived item with a price is written': (b) => {
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, unitPriceMinor: 11000 }] });
  },
  'quotes_create: unknown item without a price refused': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: 'item_nope' }] }),
  'quotes_create: EUR item price on a CHF quote (the recorded difference)': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: b.euro }] }),
  'quotes_create: EUR item price on a EUR quote': (b) =>
    b.S.createQuote(b.ctx, { contactId: b.plain, currency: 'EUR', lines: [{ itemId: b.euro }] }),
  'quotes_update: contact with a price list, contact not patched, prices at the base': (b) => {
    const q = b.S.createQuote(b.ctx, { contactId: b.listed, lines: [{ description: 'alt', unitPriceMinor: 1 }] });
    return b.S.updateQuote(b.ctx, { quoteId: q.document.id, patch: { lines: [{ itemId: b.coded }] } });
  },
  'quotes_update: contact patched to one with a list, list price': (b) => {
    const q = b.S.createQuote(b.ctx, { contactId: b.plain, lines: [] });
    return b.S.updateQuote(b.ctx, { quoteId: q.document.id, patch: { contactId: b.listed, lines: [{ itemId: b.coded }] } });
  },
  'quotes_update: currency patched to EUR with a CHF base price (the recorded difference)': (b) => {
    const q = b.S.createQuote(b.ctx, { contactId: b.plain, lines: [] });
    return b.S.updateQuote(b.ctx, { quoteId: q.document.id, patch: { currency: 'EUR', lines: [{ itemId: b.coded }] } });
  },
  'quotes_update: unknown item refused': (b) => {
    const q = b.S.createQuote(b.ctx, { contactId: b.plain, lines: [] });
    return b.S.updateQuote(b.ctx, { quoteId: q.document.id, patch: { lines: [{ itemId: 'item_nope' }] } });
  },

  // --- D03 sales_order_create: legacy fills an omitted price and code at today ---
  'sales_order_create: item line priced and coded': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, quantityMilli: 3000 }] }),
  'sales_order_create: contact price list wins': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded }] }),
  'sales_order_create: unknown item refused': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: 'item_nope' }] }),
  'sales_order_create: zero quantity refused': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded, quantityMilli: 0 }] }),
  'sales_order_create: stock item in part units refused': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: b.stock, quantityMilli: 2500 }] }),
  'sales_order_create: free-text line without a price refused': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ description: 'frei' }] }),
  'sales_order_create: archived item without a price refused': (b) => {
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: b.coded }] });
  },
  'sales_order_create: EUR item price on a CHF order (the recorded difference)': (b) =>
    b.S.createSalesOrder(b.ctx, { contactId: b.plain, lines: [{ itemId: b.euro }] }),

  // --- The copiers: a copy is never a fill ---
  'sales_order_from_quote: accepted quote whose item is archived before the conversion': (b) => {
    const q = acceptedQuote(b, [{ itemId: b.coded, quantityMilli: 2000 }]);
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.salesOrderFromQuote(b.ctx, { quoteId: q, idempotencyKey: 'sofq' });
  },
  'sales_order_invoice: order from that quote invoiced': (b) => {
    const q = acceptedQuote(b, [{ itemId: b.coded, quantityMilli: 2000 }]);
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    const so = b.S.salesOrderFromQuote(b.ctx, { quoteId: q, idempotencyKey: 'sofq' });
    b.S.confirmSalesOrder(b.ctx, { salesOrderId: so.salesOrder.id, idempotencyKey: 'soc' });
    return b.S.salesOrderInvoice(b.ctx, { salesOrderId: so.salesOrder.id, idempotencyKey: 'soi' });
  },
  'convert_document: accepted quote whose item is archived, to an invoice': (b) => {
    const q = acceptedQuote(b, [{ itemId: b.coded }], b.listed);
    b.S.archiveItem(b.ctx, { itemId: b.coded });
    return b.S.convertDocument(b.ctx, { documentId: q, toType: 'invoice', idempotencyKey: 'cv' });
  },
  'quotes_revise: sent quote revised after its price list moved': (b) => {
    const q = b.S.createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded }], idempotencyKey: 'rq' });
    b.S.sendQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'rq-s' });
    b.S.updateItem(b.ctx, { itemId: b.coded, patch: { defaultUnitPriceMinor: 99900, defaultTaxCode: 'UST26' } });
    return b.S.reviseQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'rq-r' });
  },
  'create_credit_note: full credit of an item invoice after the item changed': (b) => {
    const d = b.S.createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: b.coded, unitPriceMinor: 12000, taxCode: 'UST81' }] });
    b.S.issueInvoice(b.ctx, { invoiceId: d.document.id, idempotencyKey: 'ii' });
    b.S.updateItem(b.ctx, { itemId: b.coded, patch: { defaultUnitPriceMinor: 1, defaultTaxCode: 'UST26' } });
    return b.S.createCreditNote(b.ctx, { fromInvoiceId: d.document.id, idempotencyKey: 'cn' });
  },
};

/**
 * The read-model keys added after the golden was recorded, each additive: D00 S1's `filledFromItemAt`, D232
 * S3a's service period end `supplyPeriodEnd` (always null here), and C02 S5a's (merged 23.11.2026) line keys
 * `optional` and `sourceLinePosition` and the quote view's derived `figures`. No case of the corpus writes an
 * optional line, a service period or converts with positions, so removing them hides no behaviour: every
 * value the golden holds is still compared.
 */
const ADDED_READ_KEYS = new Set([
  'filledFromItemAt',
  'supplyPeriodEnd',
  'optional',
  'sourceLinePosition',
  'figures',
  // D235 W1: the order view's derived reads (linked documents, totals, payment state, per-line billable and
  // struck quantity, the charge flag) and the invoice's origin order. No case writes a W1 field.
  'invoices',
  'totals',
  'paymentStatus',
  'invoicedTotalMinor',
  'creditedMinor',
  'currentTotalMinor',
  'ancillary',
  'billableQty',
  'closedQty',
  'originOrder',
  // D03 US-D03.54: what came back with credit notes; no case credits goods that came back.
  'returnedQty',
  // and what a credit note means for the order, null where the invoice bills none.
  'orderEffect',
]);

/**
 * D235 W1: the order header keys, removed inside a `salesOrder` only (a quote's `intro` is in the golden). D235 W2
 * and W4 add the filed confirmation (`confirmationFileId`), its send (`confirmationSent`), the order's own ship
 * policy (`shipPolicy`) and the hold (`onHold`, `hold`, `released`); no case files, sends, sets a policy on or holds
 * an order, so each is null or false here and hides no behaviour.
 */
const ADDED_ORDER_KEYS = new Set([
  'customerReference',
  'deliveryAddress',
  'paymentTermsDays',
  'intro',
  'outro',
  'closed',
  'cancelled',
  'confirmationFileId',
  'confirmationSent',
  'shipPolicy',
  'onHold',
  'hold',
  'released',
  // D03 US-D03.52: the quote's title; no case gives a quote one.
  'title',
]);

/** The answer with the new read-model keys removed. */
export function project(value, parentKey) {
  if (Array.isArray(value)) return value.map((v) => project(v));
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (ADDED_READ_KEYS.has(k)) continue;
    // D03 US-D03.51: the order's own version word; a quote's `version` is in the golden and stays.
    if (k === 'version' && 'salesOrder' in value) continue;
    if (parentKey === 'salesOrder' && ADDED_ORDER_KEYS.has(k)) continue;
    out[k] = project(v, k);
  }
  return out;
}

export async function runCorpus(distRoot) {
  const E = await load(distRoot);
  const results = {};
  for (const [name, run] of Object.entries(CASES)) {
    const b = book(E);
    let answer;
    try {
      answer = run(b);
    } catch (e) {
      answer = { threw: String(e && e.message) };
    }
    results[name] = project(JSON.parse(JSON.stringify(answer)));
  }
  return results;
}

if (process.argv[2] === '--record') {
  const distRoot = process.argv[3];
  if (!distRoot) throw new Error('usage: --record <url of a pre-S1 dist/>');
  const results = await runCorpus(distRoot.endsWith('/') ? distRoot : `${distRoot}/`);
  const out = fileURLToPath(new URL('./line-fill-legacy-corpus.json', import.meta.url));
  writeFileSync(out, `${JSON.stringify({ recordedFrom: 'eead40cf6 (pre-S1)', results }, null, 2)}\n`);
  process.stdout.write(`recorded ${Object.keys(results).length} cases to ${out}\n`);
}
