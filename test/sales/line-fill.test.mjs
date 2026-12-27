// @ts-nocheck
/**
 * D00 S1 (US-D00.7, US-D00.8): the explicit fill act, `fillFromItem: true`, through the one filler
 * (`src/core/sales/lineFill.ts`), on every line-writing verb.
 *
 * What is asserted, and how each assertion bites:
 *  - the fill reads the LINE's date (else the document's, else today) and the DOCUMENT's contact: a dated
 *    contact price list answers 9000 before 1 August and 7000 from it, so a fill at the wrong `at` or for the
 *    wrong contact reads a different integer;
 *  - every value of `items.line.fill` and `items.line.text_source`;
 *  - every refusal of the flag, by name, and that a refusal writes ZERO rows;
 *  - the direction check on every tax-code kind, explicit and filled, and that a filled sale code posts;
 *  - the currency-patch refusal, and that `update_document` carries the stamp while every copier drops it;
 *  - idempotency (a keyed replay answers the first figures after the item moved) and §H-TENANT.
 *
 * Synthetic data only (Atelier Feldmann GmbH).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDocument,
  updateDocument,
  getDocument,
  convertDocument,
  createQuote,
  updateQuote,
  sendQuote,
  acceptQuote,
  reviseQuote,
  createSalesOrder,
  salesOrderFromQuote,
  confirmSalesOrder,
  salesOrderInvoice,
  getSalesOrder,
  issueInvoice,
  createCreditNote,
  archiveItem,
  updateItem,
} from '../../dist/core/sales/index.js';
import { fillLineFromItem, previewLineFill, SALE_TAX_KINDS, itemLineText } from '../../dist/core/sales/lineFill.js';
import { createRecurringSchedule } from '../../dist/core/recurring/index.js';
import { SETTINGS, isMoneyPathSetting, settingsSet, getSetting } from '../../dist/core/settings/index.js';
import { book, addTaxCode, setSetting, documentRows, lineRows, workspaceIn, AT } from './line-fill-support.mjs';

const invoice = (b, lines, extra = {}) => createDocument(b.ctx, { type: 'invoice', contactId: b.listed, lines, ...extra });
const okDoc = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

// --- The fill: at, contact, stamp -----------------------------------------------------------------

test('create_document with fillFromItem: price at the line date for the document contact, code and text from the item, stamped', () => {
  const b = book();
  const res = okDoc(invoice(b, [
    { itemId: b.coded, fillFromItem: true },
    { itemId: b.coded, fillFromItem: true, supplyDate: '2026-08-15' },
  ]));
  const [l1, l2] = res.lines;
  assert.equal(l1.unitPriceMinor, 9000, 'today (16.07.) the contact list answers 9000');
  assert.equal(l2.unitPriceMinor, 7000, 'the line date 15.08. answers the 01.08. row');
  assert.equal(l1.taxCode, 'UST81');
  assert.equal(l1.description, 'Gartenplanung', 'no sales text yet: the name');
  assert.equal(l1.filledFromItemAt, AT, 'stamped with the moment of the pull');
  assert.equal(l2.filledFromItemAt, AT);
});

test('the document-level date is the second rung of at; without a contact the item base answers', () => {
  const b = book();
  const dated = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }], { supplyDate: '2026-08-20' }));
  assert.equal(dated.lines[0].unitPriceMinor, 7000);
  const anonymous = okDoc(createDocument(b.ctx, { type: 'invoice', lines: [{ itemId: b.coded, fillFromItem: true }] }));
  assert.equal(anonymous.lines[0].unitPriceMinor, 12000);
});

test('an explicit price, code and text win over the fill; quantity is kept', () => {
  const b = book();
  const res = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, unitPriceMinor: 15000, taxCode: 'EXPORT0', description: 'Export', quantityMilli: 2500 }]));
  const l = res.lines[0];
  assert.deepEqual([l.unitPriceMinor, l.taxCode, l.description, l.quantityMilli, l.lineTotalMinor], [15000, 'EXPORT0', 'Export', 2500, 37500]);
});

test('update_document with the flag fills at the STORED contact when the patch does not name one', () => {
  const b = book();
  const d = okDoc(invoice(b, []));
  const res = okDoc(updateDocument(b.ctx, { documentId: d.document.id, patch: { lines: [{ itemId: b.coded, fillFromItem: true }] } }));
  assert.equal(res.lines[0].unitPriceMinor, 9000, 'the draft belongs to Lindenhof, so its list answers');
});

// --- items.line.fill and items.line.text_source, every value ---------------------------------------

test('items.line.fill = all (default): price, code and text', () => {
  const b = book();
  assert.equal(getSetting(b.ctx, 'items.line.fill'), 'all');
  const l = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }])).lines[0];
  assert.deepEqual([l.unitPriceMinor, l.taxCode, l.description], [9000, 'UST81', 'Gartenplanung']);
});

test('items.line.fill = price_and_vat: price and code, the text stays as typed (or empty)', () => {
  const b = book();
  setSetting(b.ctx, 'items.line.fill', 'price_and_vat');
  const l = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }])).lines[0];
  assert.deepEqual([l.unitPriceMinor, l.taxCode, l.description], [9000, 'UST81', null]);
  const typed = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, description: 'eigener Text' }])).lines[0];
  assert.equal(typed.description, 'eigener Text');
});

test('items.line.fill = name_only: only the text; price and code must be stated', () => {
  const b = book();
  setSetting(b.ctx, 'items.line.fill', 'name_only');
  const before = documentRows(b.ctx);
  const noPrice = invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'UST81' }]);
  assert.equal(noPrice.error, 'price_required', JSON.stringify(noPrice));
  assert.equal(noPrice.position, 1);
  const noCode = invoice(b, [{ itemId: b.coded, fillFromItem: true, unitPriceMinor: 100 }]);
  assert.equal(noCode.error, 'tax_code_required', JSON.stringify(noCode));
  assert.equal(documentRows(b.ctx), before, 'a refusal writes no row');
  const l = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, unitPriceMinor: 100, taxCode: 'UST26' }])).lines[0];
  assert.deepEqual([l.unitPriceMinor, l.taxCode, l.description], [100, 'UST26', 'Gartenplanung']);
});

test('items.line.text_source: description (default), name, name_and_description, with and without a sales text', () => {
  const b = book();
  // US-D00.10 adds item.description; the filler reads it when it exists (simulated here as that column).
  if (!b.store.db.prepare("SELECT 1 FROM pragma_table_info('item') WHERE name = 'description'").get()) b.store.db.exec('ALTER TABLE item ADD COLUMN description TEXT'); // U1 adds it; S1 alone did not have it
  b.store.db.prepare('UPDATE item SET description = ? WHERE id = ?').run('Planung von Garten\nund Terrasse', b.coded);
  const text = () => okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }, { itemId: b.uncoded, fillFromItem: true, taxCode: 'UST81' }])).lines.map((l) => l.description);
  assert.deepEqual(text(), ['Planung von Garten\nund Terrasse', 'Pflanzerde'], 'description, else the name');
  setSetting(b.ctx, 'items.line.text_source', 'name');
  assert.deepEqual(text(), ['Gartenplanung', 'Pflanzerde']);
  setSetting(b.ctx, 'items.line.text_source', 'name_and_description');
  assert.deepEqual(text(), ['Gartenplanung\nPlanung von Garten\nund Terrasse', 'Pflanzerde']);
  assert.equal(itemLineText({ name: 'N', description: '   ' }, 'description'), 'N', 'a blank text is no text');
});

// --- The settings rows ---------------------------------------------------------------------------

test('the two settings: registered, every value accepted, others refused, money path classified', () => {
  const b = book();
  const fill = SETTINGS.find((s) => s.key === 'items.line.fill');
  const source = SETTINGS.find((s) => s.key === 'items.line.text_source');
  assert.deepEqual(fill.schema, { type: 'enum', values: ['all', 'price_and_vat', 'name_only'] });
  assert.equal(fill.default, 'all');
  assert.deepEqual(source.schema, { type: 'enum', values: ['description', 'name', 'name_and_description'] });
  assert.equal(source.default, 'description');
  assert.equal(isMoneyPathSetting(fill), true, 'the fill decides the price and the code: money path');
  assert.equal(fill.dialCapability, 'issue');
  assert.equal(fill.humanOnly, true);
  assert.equal(isMoneyPathSetting(source), false, 'the text source moves no figure');
  for (const [key, values] of [['items.line.fill', fill.schema.values], ['items.line.text_source', source.schema.values]]) {
    for (const value of values) {
      const r = settingsSet(b.ctx, { key, value, idempotencyKey: `v-${key}-${value}` });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(getSetting(b.ctx, key), value);
    }
    const bad = settingsSet(b.ctx, { key, value: 'everything', idempotencyKey: `v-${key}-bad` });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid_setting_value', JSON.stringify(bad));
  }
});

// --- The refusals of the flag --------------------------------------------------------------------

test('flag refusals: item_archived, item_draft, item_not_sold, unknown item, missing itemId; each writes no row', () => {
  const b = book();
  if (!b.store.db.prepare("SELECT 1 FROM pragma_table_info('item') WHERE name = 'status'").get()) b.store.db.exec("ALTER TABLE item ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  if (!b.store.db.prepare("SELECT 1 FROM pragma_table_info('item') WHERE name = 'is_sold'").get()) b.store.db.exec('ALTER TABLE item ADD COLUMN is_sold INTEGER NOT NULL DEFAULT 1'); // U1 adds it; S1 alone did not have it
  const draft = b.item('Entwurf', 100, 'UST81', '3400');
  b.store.db.prepare("UPDATE item SET status = 'draft' WHERE id = ?").run(draft);
  const unsold = b.item('Nur Einkauf', 100, 'UST81', '3400');
  b.store.db.prepare('UPDATE item SET is_sold = 0 WHERE id = ?').run(unsold);
  const archived = b.item('Alt', 100, 'UST81', '3400');
  archiveItem(b.ctx, { itemId: archived });
  const before = [documentRows(b.ctx), lineRows(b.ctx)];
  const cases = [
    [archived, 'item_archived'],
    [draft, 'item_draft'],
    [unsold, 'item_not_sold'],
    ['item_nope', 'invalid_reference'],
  ];
  for (const [itemId, code] of cases) {
    const r = invoice(b, [{ description: 'frei', unitPriceMinor: 1 }, { itemId, fillFromItem: true }]);
    assert.equal(r.error, code, JSON.stringify(r));
    assert.equal(r.position ?? r.line, 2, 'the refusal names the position');
  }
  const noItem = invoice(b, [{ fillFromItem: true, unitPriceMinor: 5 }]);
  assert.deepEqual([noItem.error, noItem.field], ['invalid_input', 'itemId']);
  const badFlag = invoice(b, [{ itemId: b.coded, fillFromItem: 'yes', unitPriceMinor: 5 }]);
  assert.deepEqual([badFlag.error, badFlag.field], ['invalid_input', 'fillFromItem']);
  assert.deepEqual([documentRows(b.ctx), lineRows(b.ctx)], before);
  // Without the flag the same lines behave as before S1: an archived item with a price is written.
  okDoc(invoice(b, [{ itemId: archived, unitPriceMinor: 100 }]));
});

test('tax_code_required only while VAT-registered; unregistered, no code is filled', () => {
  const b = book();
  const r = invoice(b, [{ itemId: b.uncoded, fillFromItem: true }]);
  assert.equal(r.error, 'tax_code_required', JSON.stringify(r));
  b.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(b.ctx.workspaceId);
  const unregistered = okDoc(invoice(b, [{ itemId: b.uncoded, fillFromItem: true }, { itemId: b.coded, fillFromItem: true }]));
  assert.deepEqual(unregistered.lines.map((l) => l.taxCode), [null, null], 'a business without registration charges no VAT');
  const explicit = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'UST81' }]));
  assert.equal(explicit.lines[0].taxCode, 'UST81', 'an explicit code is kept');
  const wrong = invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'VST-M' }]);
  assert.equal(wrong.error, 'tax_code_wrong_direction', 'and still checked for direction');
});

test('every tax-code kind on a filled sales line: sale kinds fill (and post), every other kind is refused, explicit or filled', () => {
  const b = book();
  addTaxCode(b.ctx, 'KEIN', 'none');
  const codes = b.store.db.prepare('SELECT code, kind FROM tax_code WHERE workspace_id = ? ORDER BY code').all(b.ctx.workspaceId);
  const kinds = new Set(codes.map((c) => c.kind));
  for (const k of ['output', 'input', 'reverse_charge', 'import', 'zero', 'exempt', 'none']) assert.ok(kinds.has(k), `the book has a ${k} code`);
  for (const { code, kind } of codes) {
    const itemId = b.item(`Artikel ${code}`, 10000, null, '3400');
    b.store.db.prepare('UPDATE item SET default_tax_code = ? WHERE id = ?').run(code, itemId);
    const filled = invoice(b, [{ itemId, fillFromItem: true }]);
    const explicit = invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: code }]);
    if (SALE_TAX_KINDS.has(kind)) {
      assert.equal(filled.ok, true, `${code} (${kind}) fills: ${JSON.stringify(filled)}`);
      assert.equal(filled.lines[0].taxCode, code);
      assert.equal(explicit.ok, true, `${code} (${kind}) explicit`);
      if (kind !== 'none') {
        const issued = issueInvoice(b.ctx, { invoiceId: filled.document.id, idempotencyKey: `issue-${code}` });
        assert.equal(issued.ok, true, `${code} posts: ${JSON.stringify(issued)}`);
        const legs = b.store.db
          .prepare('SELECT tax_code FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.id = ? AND l.tax_code IS NOT NULL')
          .all(b.ctx.workspaceId, getDocument(b.ctx, { documentId: filled.document.id }).document.postedEntryId);
        assert.deepEqual(legs.map((l) => l.tax_code), [code], `${code} rides the revenue leg`);
      }
    } else {
      assert.equal(filled.error, 'tax_code_wrong_direction', `${code} (${kind}) filled: ${JSON.stringify(filled)}`);
      assert.equal(filled.kind, kind);
      assert.equal(explicit.error, 'tax_code_wrong_direction', `${code} (${kind}) explicit`);
    }
  }
  const sentinel = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'none' }]));
  assert.equal(sentinel.lines[0].taxCode, 'none');
  const unknown = invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'ERFUNDEN' }]);
  assert.deepEqual([unknown.error, unknown.field], ['invalid_reference', 'taxCode']);
});

test('currency_mismatch: a EUR price on a CHF document is refused under the flag, a EUR document takes it', () => {
  const b = book();
  const r = invoice(b, [{ itemId: b.euro, fillFromItem: true }]);
  assert.equal(r.error, 'currency_mismatch', JSON.stringify(r));
  assert.deepEqual([r.priceCurrency, r.documentCurrency], ['EUR', 'CHF']);
  const eur = okDoc(invoice(b, [{ itemId: b.euro, fillFromItem: true }], { currency: 'EUR' }));
  assert.equal(eur.lines[0].unitPriceMinor, 10000);
});

// --- The stamp: carried by a rewrite, refused on a currency patch, dropped by every copier ----------

test('update_document carries filledFromItemAt; a currency patch on a filled draft is refused; a re-pick in the same patch is not', () => {
  const b = book();
  const d = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }, { description: 'frei', unitPriceMinor: 500 }]));
  const id = d.document.id;
  const carried = d.lines.map(({ itemId, description, quantityMilli, unitPriceMinor, taxCode, supplyDate, filledFromItemAt }) => ({ itemId, description, quantityMilli, unitPriceMinor, taxCode, supplyDate, filledFromItemAt }));
  b.clockState.t = '2026-07-17T10:00:00.000Z';
  const rewrite = okDoc(updateDocument(b.ctx, { documentId: id, patch: { lines: carried } }));
  assert.deepEqual(rewrite.lines.map((l) => l.filledFromItemAt), [AT, null], 'the rewrite keeps the first stamp');

  const patchOnly = updateDocument(b.ctx, { documentId: id, patch: { currency: 'EUR' } });
  assert.equal(patchOnly.error, 'currency_mismatch', JSON.stringify(patchOnly));
  assert.deepEqual(patchOnly.positions, [1]);
  const withCarried = updateDocument(b.ctx, { documentId: id, patch: { currency: 'EUR', lines: carried } });
  assert.equal(withCarried.error, 'currency_mismatch');
  assert.equal(getDocument(b.ctx, { documentId: id }).document.currency, 'CHF', 'nothing moved');

  const repicked = okDoc(updateDocument(b.ctx, { documentId: id, patch: { currency: 'EUR', lines: [{ itemId: b.euro, fillFromItem: true }] } }));
  assert.equal(repicked.document.currency, 'EUR');
  assert.equal(repicked.lines[0].filledFromItemAt, '2026-07-17T10:00:00.000Z');
  const typedOnly = okDoc(updateDocument(b.ctx, { documentId: id, patch: { lines: [{ description: 'frei', unitPriceMinor: 1 }] } }));
  assert.equal(typedOnly.lines[0].filledFromItemAt, null);
  okDoc(updateDocument(b.ctx, { documentId: id, patch: { currency: 'CHF' } }));
});

test('quotes_update: the same refusal through C02, and a fresh fill in the same patch passes', () => {
  const b = book();
  const q = okDoc(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }] }));
  assert.equal(q.document.lines?.[0]?.unitPriceMinor ?? q.lines[0].unitPriceMinor, 9000);
  const refused = updateQuote(b.ctx, { quoteId: q.document.id, patch: { currency: 'EUR' } });
  assert.equal(refused.error, 'currency_mismatch', JSON.stringify(refused));
  const fresh = okDoc(updateQuote(b.ctx, { quoteId: q.document.id, patch: { currency: 'EUR', lines: [{ itemId: b.euro, fillFromItem: true }] } }));
  assert.equal(fresh.document.currency, 'EUR');
});

test('quotes_update prices at the quote\'s own contact, with the flag and without it', () => {
  const b = book();
  const q = okDoc(createQuote(b.ctx, { contactId: b.listed, lines: [] }));
  const flagged = okDoc(updateQuote(b.ctx, { quoteId: q.document.id, patch: { lines: [{ itemId: b.coded, fillFromItem: true }] } }));
  assert.equal(flagged.lines[0].unitPriceMinor, 9000);
  const legacy = okDoc(updateQuote(b.ctx, { quoteId: q.document.id, patch: { lines: [{ itemId: b.coded }] } }));
  assert.equal(legacy.lines[0].unitPriceMinor, 9000, 'the customer on the quote decides, as at quotes_create');
  assert.equal(legacy.lines[0].filledFromItemAt, null, 'legacy fills are not stamped');
});

test('quotes_update without the flag: who prices a line is the customer the quote has after the edit', () => {
  const b = book();
  const lines = [{ itemId: b.coded, quantityMilli: 1000 }];
  const q = okDoc(createQuote(b.ctx, { contactId: b.listed, lines }));
  const edit = (patch) => {
    const r = okDoc(updateQuote(b.ctx, { quoteId: q.document.id, patch }));
    return [r.document.contactId, r.lines[0].unitPriceMinor];
  };
  assert.equal(q.lines[0].unitPriceMinor, 9000);
  // The edit that lost the customer's price: the same lines again, the customer not named.
  assert.deepEqual(edit({ intro: 'Guten Tag', lines }), [b.listed, 9000]);
  // A price in the call always wins, whoever the customer is.
  assert.deepEqual(edit({ lines: [{ ...lines[0], unitPriceMinor: 9500 }] }), [b.listed, 9500]);
  // No customer any more, named or not: the item's own price.
  assert.deepEqual(edit({ contactId: null, lines }), [null, 12000]);
  assert.deepEqual(edit({ lines }), [null, 12000]);
  assert.deepEqual(edit({ contactId: b.listed, lines }), [b.listed, 9000]);
  assert.deepEqual(edit({ contactId: b.plain, lines }), [b.plain, 12000]);
});

test('sales_order_create with the flag: order contact, line refusals in D03 vocabulary', () => {
  const b = book();
  const so = okDoc(createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true, quantityMilli: 2000 }] }));
  const line = so.lines[0];
  assert.equal(line.unitPriceRappen ?? line.unitPriceMinor, 9000, JSON.stringify(line));
  assert.equal(line.taxCode, 'UST81');
  assert.equal(line.description, 'Gartenplanung');
  const unknown = createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: 'item_nope', fillFromItem: true }] });
  assert.equal(unknown.error, 'unknown_item');
  const wrong = createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true, taxCode: 'BEZUG' }] });
  assert.equal(wrong.error, 'tax_code_wrong_direction');
  const mismatch = createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.euro, fillFromItem: true }] });
  assert.equal(mismatch.error, 'currency_mismatch');
});

test('a copy is never a fill: convert, revise, quote to order to invoice, credit note and the A12 snapshot drop the stamp', () => {
  const b = book();
  const stampOf = (documentId) => getDocument(b.ctx, { documentId }).lines.map((l) => l.filledFromItemAt);
  const accepted = (key) => {
    const q = okDoc(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: `${key}-q` }));
    okDoc(sendQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: `${key}-s` }));
    okDoc(acceptQuote(b.ctx, { quoteId: q.document.id, actor: 'user_1', idempotencyKey: `${key}-a` }));
    assert.deepEqual(stampOf(q.document.id), [AT], 'the source is stamped');
    return q.document.id;
  };
  const converted = okDoc(convertDocument(b.ctx, { documentId: accepted('cv'), toType: 'invoice', idempotencyKey: 'cv' }));
  assert.deepEqual(stampOf(converted.document.id), [null], 'convert_document');
  assert.equal(converted.lines[0].unitPriceMinor, 9000, 'and keeps the source figure');

  const sent = okDoc(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: 'rv-q' }));
  okDoc(sendQuote(b.ctx, { quoteId: sent.document.id, idempotencyKey: 'rv-s' }));
  const revised = okDoc(reviseQuote(b.ctx, { quoteId: sent.document.id, idempotencyKey: 'rv' }));
  assert.deepEqual(stampOf(revised.document.id), [null], 'quotes_revise');

  const so = okDoc(salesOrderFromQuote(b.ctx, { quoteId: accepted('so'), idempotencyKey: 'sofq' }));
  okDoc(confirmSalesOrder(b.ctx, { salesOrderId: so.salesOrder.id, idempotencyKey: 'soc' }));
  const soInv = okDoc(salesOrderInvoice(b.ctx, { salesOrderId: so.salesOrder.id, idempotencyKey: 'soi' }));
  const soInvId = soInv.document?.id ?? soInv.invoiceId ?? soInv.invoice?.id;
  assert.deepEqual(stampOf(soInvId), [null], 'sales_order_invoice');

  const inv = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }]));
  okDoc(issueInvoice(b.ctx, { invoiceId: inv.document.id, idempotencyKey: 'ii' }));
  const cn = okDoc(createCreditNote(b.ctx, { fromInvoiceId: inv.document.id, idempotencyKey: 'cn' }));
  assert.deepEqual(stampOf(cn.document.id), [null], 'create_credit_note');

  const tmpl = okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }]));
  const sched = createRecurringSchedule(b.ctx, {
    templateDocumentId: tmpl.document.id, interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'rs',
  });
  assert.equal(sched.ok, true, JSON.stringify(sched));
  const lines = JSON.parse(b.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ?').get(b.ctx.workspaceId).lines_json);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['itemId', 'description', 'quantityMilli', 'taxCode', 'unitPriceMinor'].sort(), 'the A12 snapshot carries no stamp and no flag');
});

// --- Preview, idempotency, tenancy ---------------------------------------------------------------

test('preview mode: the fill without a stamp and without a write', () => {
  const b = book();
  const before = [documentRows(b.ctx), lineRows(b.ctx)];
  const p = previewLineFill(b.ctx, { itemId: b.coded }, { legacyContactId: null, contactId: b.listed, currency: 'CHF', supplyDate: '2026-08-02' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual([p.line.unitPriceMinor, p.line.taxCode, p.line.description, p.line.filledFromItemAt], [7000, 'UST81', 'Gartenplanung', null]);
  assert.deepEqual(p.filled.sort(), ['description', 'taxCode', 'unitPriceMinor']);
  assert.deepEqual([documentRows(b.ctx), lineRows(b.ctx)], before);
  const legacy = fillLineFromItem(b.ctx, { itemId: b.coded }, 1, { verb: 'document', legacyContactId: null, contactId: null, currency: 'CHF' });
  assert.deepEqual([legacy.line.unitPriceMinor, legacy.filled], [undefined, []], 'A10 legacy fills nothing');
});

test('idempotency: a keyed fill replays its first figures after the item was repriced and archived (every verb)', () => {
  const b = book();
  const first = {
    create_document: okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }], { idempotencyKey: 'k-doc' })),
    quotes_create: okDoc(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: 'k-q' })),
    sales_order_create: okDoc(createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: 'k-so' })),
  };
  const draft = okDoc(invoice(b, []));
  first.update_document = okDoc(updateDocument(b.ctx, { documentId: draft.document.id, patch: { lines: [{ itemId: b.coded, fillFromItem: true }] }, idempotencyKey: 'k-up' }));
  const counts = [documentRows(b.ctx), lineRows(b.ctx), b.store.db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n];

  okDoc(updateItem(b.ctx, { itemId: b.coded, patch: { defaultUnitPriceMinor: 1 } }));
  b.store.db.prepare('DELETE FROM price_list_item').run();
  archiveItem(b.ctx, { itemId: b.coded });

  const again = {
    create_document: invoice(b, [{ itemId: b.coded, fillFromItem: true }], { idempotencyKey: 'k-doc' }),
    quotes_create: createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: 'k-q' }),
    sales_order_create: createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }], idempotencyKey: 'k-so' }),
    update_document: updateDocument(b.ctx, { documentId: draft.document.id, patch: { lines: [{ itemId: b.coded, fillFromItem: true }] }, idempotencyKey: 'k-up' }),
  };
  const plain = (v) => JSON.parse(JSON.stringify(v));
  for (const verb of Object.keys(first)) assert.deepEqual(plain(again[verb]), plain(first[verb]), `${verb} replays its first answer`);
  assert.deepEqual([documentRows(b.ctx), lineRows(b.ctx), b.store.db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n], counts, 'no second row');
  assert.equal(getDocument(b.ctx, { documentId: first.create_document.document.id }).lines[0].unitPriceMinor, 9000);
});

test('§H-TENANT: another book\'s item is unknown under the flag, its contact\'s list never prices a line here', () => {
  const a = book({ tag: 'a' });
  const other = book({ store: a.store, ids: a.ids, tag: 'b', name: 'Fremde Buchhaltung AG' });
  const before = [documentRows(a.ctx), lineRows(a.ctx)];
  const foreignItem = invoice(a, [{ itemId: other.coded, fillFromItem: true }]);
  assert.deepEqual([foreignItem.error, foreignItem.field], ['invalid_reference', 'itemId'], JSON.stringify(foreignItem));
  const foreignQuote = createQuote(a.ctx, { contactId: a.plain, lines: [{ itemId: other.coded, fillFromItem: true }] });
  assert.equal(foreignQuote.error, 'invalid_reference');
  const foreignSo = createSalesOrder(a.ctx, { contactId: a.plain, lines: [{ itemId: other.coded, fillFromItem: true }] });
  assert.equal(foreignSo.error, 'unknown_item');
  const foreignContact = createDocument(a.ctx, { type: 'invoice', contactId: other.listed, lines: [{ itemId: a.coded, fillFromItem: true }] });
  assert.deepEqual([foreignContact.error, foreignContact.field], ['invalid_reference', 'contactId']);
  const preview = previewLineFill(a.ctx, { itemId: a.coded }, { legacyContactId: null, contactId: other.listed, currency: 'CHF', documentDate: a.ctx.clock.now().slice(0, 10) });
  assert.equal(preview.line.unitPriceMinor, 12000, 'the foreign contact\'s list is not read: the item base answers');
  assert.deepEqual([documentRows(a.ctx), lineRows(a.ctx)], before, 'no row in book A');
  // Book B's own fill still sees its own list.
  assert.equal(okDoc(invoice(other, [{ itemId: other.coded, fillFromItem: true }])).lines[0].unitPriceMinor, 9000);
  void workspaceIn;
});
