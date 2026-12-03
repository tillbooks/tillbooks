// @ts-nocheck
/**
 * D00 S4a (US-D00.18): sets on quotes and invoices, without stock. The one writer `item_components_set`, the one
 * VAT test `checkSetLine` (MWSTG Art. 19 Abs. 2, MI04 Ziff. 4.2.1 and 4.2.1.3) at its three moments (the writer,
 * the invoice issue, the dry-run preview), the recorded basis, and the guards around a set.
 *
 * How the assertions bite:
 *  - the 70 % boundary is tested on both sides in integer Rappen (7000/3000 passes, 6999/3001 is mixed);
 *  - every refusal is asserted by name AND by the rows it did not write (no component row, no number, no entry);
 *  - the issue re-runs the test: a component repriced between draft and issue refuses the issue, rolls back the
 *    stamps and leaves the invoice a draft without a number; the basis records the figures it judged;
 *  - a credit note mirrors the posted set line and is never re-checked, even after the components changed;
 *  - `set_basis` never reaches a customer surface (get_document lines, the rendered PDF);
 *  - §H-TENANT: another book's item is `not_found` as a component; idempotency: a keyed write replays its memo.
 *
 * Synthetic data only (Atelier Feldmann GmbH).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDocument,
  updateDocument,
  getDocument,
  issueInvoice,
  createCreditNote,
  issueCreditNote,
  createQuote,
  sendQuote,
  acceptQuote,
  declineQuote,
  createSalesOrder,
  salesOrderFromQuote,
  createItem,
  updateItem,
  getItem,
  deleteItem,
  setItemComponents,
  checkSetLine,
  predominanceThresholdOn,
} from '../../dist/core/sales/index.js';
import { renderInvoicePdf } from '../../dist/core/sales/invoice.js';
import { createRecurringSchedule } from '../../dist/core/recurring/index.js';
import { book, accountId, documentRows, lineRows } from './line-fill-support.mjs';

const okR = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
const componentRows = (b) => b.store.db.prepare('SELECT COUNT(*) AS n FROM item_component WHERE workspace_id = ?').get(b.ctx.workspaceId).n;
const entries = (b) => b.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.ctx.workspaceId).n;

let seq = 0;
/** An item with a price, a code (null: none) and a kind. */
function item(b, name, price, code, extra = {}) {
  seq += 1;
  const r = createItem(b.ctx, {
    name,
    defaultUnitPriceMinor: price,
    ...(code !== null ? { defaultTaxCode: code } : {}),
    revenueAccountId: accountId(b.ctx, '3400'),
    kind: 'service',
    idempotencyKey: `set-item-${seq}`,
    ...extra,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.item.id;
}
const setCode = (b, itemId, code) => b.store.db.prepare('UPDATE item SET default_tax_code = ? WHERE id = ?').run(code, itemId);

/** A Gartenpaket: Planung 7000 at 8.1 % and Saatgut 3000 at 2.6 %, so 8.1 % is exactly 70 %. */
function gartenpaket(b, code = 'UST81') {
  const set = item(b, 'Gartenpaket', 9500, code);
  const planung = item(b, 'Planung', 7000, 'UST81');
  const saatgut = item(b, 'Saatgut', 1500, 'UST26', { kind: 'product' });
  return { set, planung, saatgut, components: [{ itemId: planung, quantityMilli: 1000 }, { itemId: saatgut, quantityMilli: 2000 }] };
}

// --- The writer ---------------------------------------------------------------------------------------------

test('item_components_set: a set at exactly 70 % is accepted, read back with get_item, replayed by its key', () => {
  const b = book();
  const g = gartenpaket(b);
  const first = okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: 'ics-1' }));
  assert.deepEqual([first.isSet, first.changed, first.check.ok], [true, true, true]);
  assert.equal(first.check.basis.predominant, 'output:810');
  assert.equal(first.check.basis.totalMilli, 10000 * 1000, 'Rappen-milli: 7000 x 1000 + 1500 x 2000');
  assert.deepEqual(first.check.basis.shares, { 'output:810': 7000000, 'output:260': 3000000 });
  assert.deepEqual(okR(getItem(b.ctx, { itemId: g.set })).components, g.components);
  assert.deepEqual(okR(getItem(b.ctx, { itemId: g.planung })).components, [], 'an ordinary item has none');
  const replay = setItemComponents(b.ctx, { itemId: g.set, components: [], idempotencyKey: 'ics-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(first)), 'the key replays the first answer');
  assert.equal(componentRows(b), 2, 'and writes nothing');
  const same = okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  assert.equal(same.changed, false);
  const cleared = okR(setItemComponents(b.ctx, { itemId: g.set, components: [] }));
  assert.deepEqual([cleared.isSet, componentRows(b)], [false, 0], '[] makes it an ordinary item again');
  assert.equal(predominanceThresholdOn('2026-07-16'), 70);
});

test('item_components_set refusals write no row: not_found (also a foreign item), set_cycle, set_nested, invalid_quantity, duplicate, set_not_stockable', () => {
  const b = book({ tag: 'a' });
  const other = book({ store: b.store, ids: b.ids, tag: 'b', name: 'Fremde Buchhaltung AG' });
  const g = gartenpaket(b);
  const foreign = item(other, 'Fremd', 100, 'UST81');
  const stocked = item(b, 'Kiste', 7000, 'UST81', { kind: 'product', trackStock: true });
  const cases = [
    [{ itemId: 'item_nope', components: g.components }, 'not_found'],
    [{ itemId: g.set, components: [{ itemId: foreign, quantityMilli: 1000 }] }, 'not_found'],
    [{ itemId: g.set, components: [{ itemId: g.set, quantityMilli: 1000 }] }, 'set_cycle'],
    [{ itemId: g.set, components: [{ itemId: g.planung, quantityMilli: 0 }] }, 'invalid_quantity'],
    [{ itemId: g.set, components: [{ itemId: g.planung, quantityMilli: 1.5 }] }, 'invalid_quantity'],
    [{ itemId: g.set, components: [{ itemId: g.planung, quantityMilli: -1000 }] }, 'invalid_quantity'],
    [{ itemId: g.set, components: [{ itemId: g.planung, quantityMilli: 1000 }, { itemId: g.planung, quantityMilli: 1000 }] }, 'invalid_input'],
    [{ itemId: stocked, components: g.components }, 'set_not_stockable'],
    [{ itemId: g.set }, 'invalid_input'],
  ];
  for (const [input, code] of cases) {
    const r = setItemComponents(b.ctx, input);
    assert.equal(r.error, code, `${code}: ${JSON.stringify(r)}`);
  }
  assert.equal(componentRows(b), 0);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  // A set as a component, and a component becoming a set: one level only.
  const big = item(b, 'Grosses Paket', 100, 'UST81');
  assert.equal(setItemComponents(b.ctx, { itemId: big, components: [{ itemId: g.set, quantityMilli: 1000 }] }).error, 'set_nested');
  const planungParts = item(b, 'Planungsteil', 100, 'UST81');
  assert.equal(setItemComponents(b.ctx, { itemId: g.planung, components: [{ itemId: planungParts, quantityMilli: 1000 }] }).error, 'set_nested');
  // A set never takes stock tracking.
  const tracked = updateItem(b.ctx, { itemId: g.set, patch: { trackStock: true, kind: 'product' } });
  assert.equal(tracked.error, 'set_not_stockable', JSON.stringify(tracked));
  assert.equal(okR(getItem(b.ctx, { itemId: g.set })).item.trackStock, false);
  assert.equal(componentRows(b), 2);
  // The delete census counts component references, on both sides.
  assert.deepEqual(deleteItem(b.ctx, { itemId: g.planung }).refs, ['item_component']);
  assert.deepEqual(deleteItem(b.ctx, { itemId: g.set }).refs, ['item_component']);
});

// --- The VAT test -------------------------------------------------------------------------------------------

test('the 70 % boundary in integer Rappen: 7000/3000 takes the 8.1 % code, 6999/3001 is set_mixed_vat; the code must carry the predominant rate', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const wrong = checkSetLine(b.ctx, { setItemId: g.set, taxCode: 'UST26', supplyDate: '2026-07-16' });
  assert.deepEqual([wrong.error, wrong.expected, wrong.lineTreatment], ['set_vat_not_predominant', 'output:810', 'output:260']);
  const none = checkSetLine(b.ctx, { setItemId: g.set, taxCode: null, supplyDate: '2026-07-16' });
  assert.equal(none.error, 'set_vat_not_predominant', 'a set line without a code');
  // 6999 + 3001: 8.1 % is below 70 %, nothing reaches it.
  const below = item(b, 'Planung knapp', 6999, 'UST81');
  const seed = item(b, 'Saatgut knapp', 3001, 'UST26');
  const mixed = setItemComponents(b.ctx, { itemId: item(b, 'Knappes Paket', 9000, 'UST81'), components: [{ itemId: below, quantityMilli: 1000 }, { itemId: seed, quantityMilli: 1000 }] });
  assert.equal(mixed.error, 'set_mixed_vat', JSON.stringify(mixed));
  assert.equal(mixed.thresholdPercent, 70);
  // The treatment keys on the rate in force at the supply date: in 2023 the 8.1 % class is 7.7 %.
  const old = checkSetLine(b.ctx, { setItemId: g.set, taxCode: 'UST81', supplyDate: '2023-06-01' });
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.equal(old.basis.predominant, 'output:770');
});

test('exempt, zero, untaxed, purchase-side, currency, export and zero-total components', () => {
  const b = book();
  const plan = item(b, 'Plan', 8000, 'UST81');
  const kurs = item(b, 'Kurs', 2000, 'AUSGENOMMEN');
  const judge = (setTaxCode, parts) =>
    setItemComponents(b.ctx, { itemId: item(b, `Paket ${seq}`, 100, setTaxCode), components: parts.map((itemId) => ({ itemId, quantityMilli: 1000 })) });
  assert.equal(judge('UST81', [plan, kurs]).error, 'set_exempt_component', 'a taxable-led set may not hold an exempt part');
  const unterricht = item(b, 'Unterricht', 7000, 'AUSGENOMMEN');
  const heft = item(b, 'Heft', 3000, 'UST81');
  assert.equal(judge('AUSGENOMMEN', [unterricht, heft]).ok, true, 'an exempt-led set carries the exempt code');
  const exportWare = item(b, 'Exportware', 8000, 'EXPORT0', { kind: 'product' });
  assert.equal(judge('EXPORT0', [exportWare, kurs]).error, 'set_exempt_component', 'zero is taxable too');
  const blank = item(b, 'Ohne Code', 9000, null);
  assert.equal(judge('UST81', [blank, heft]).error, 'set_component_untaxed');
  setCode(b, blank, 'none');
  assert.equal(judge('UST81', [blank, heft]).error, 'set_component_untaxed');
  const einkauf = item(b, 'Einkauf', 9000, 'UST81');
  setCode(b, einkauf, 'VST-M');
  const wd = judge('UST81', [einkauf, heft]);
  assert.deepEqual([wd.error, wd.kind], ['set_component_wrong_direction', 'input']);
  const euro = item(b, 'Euro-Teil', 9000, 'UST81', { currency: 'EUR' });
  assert.equal(judge('UST81', [euro, heft]).error, 'set_component_currency');
  const beratung = item(b, 'Beratung Export', 9000, 'EXPORT0');
  assert.equal(judge('UST81', [beratung, heft]).error, 'set_export_service', 'a service coded EXPORT0 needs the place-of-supply test');
  const gratis = item(b, 'Gratis', 0, 'UST81');
  assert.equal(judge('UST81', [gratis]).error, 'set_zero_total');
  // EXPORT0 on the line skips the test only when every component is a product.
  const ware1 = item(b, 'Ware 1', 6000, 'UST81', { kind: 'product' });
  const ware2 = item(b, 'Ware 2', 4000, 'UST26', { kind: 'product' });
  const exported = judge('EXPORT0', [ware1, ware2]);
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.equal(exported.check.basis.skipped, 'export_products');
  assert.equal(judge('EXPORT0', [ware2, heft]).error, 'set_mixed_vat', 'a service in it: the test runs and refuses');
  assert.equal(componentRows(b), 2 + 2, 'only the two accepted sets wrote rows');
});

test('not VAT-registered: the test is skipped; Saldosteuersatz method: sets are refused (set_saldo_unchecked)', () => {
  const b = book();
  const g = gartenpaket(b);
  const mixedPart = item(b, 'Mehr Saatgut', 9000, 'UST26');
  b.store.db.prepare("UPDATE workspace SET vat_method = 'saldo' WHERE id = ?").run(b.ctx.workspaceId);
  assert.equal(setItemComponents(b.ctx, { itemId: g.set, components: g.components }).error, 'set_saldo_unchecked');
  b.store.db.prepare('UPDATE workspace SET vat_registered = 0 WHERE id = ?').run(b.ctx.workspaceId);
  const r = okR(setItemComponents(b.ctx, { itemId: g.set, components: [...g.components, { itemId: mixedPart, quantityMilli: 1000 }] }));
  assert.equal(r.check.basis.skipped, 'not_registered');
});

test('dryRun judges without writing and never refuses: a line code at a line date, or new components', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const before = componentRows(b);
  const asLine = okR(setItemComponents(b.ctx, { itemId: g.set, dryRun: true, taxCode: 'UST26', supplyDate: '2026-09-01' }));
  assert.deepEqual([asLine.check.ok, asLine.check.error, asLine.check.detail.expected, asLine.dryRun], [false, 'set_vat_not_predominant', 'output:810', true]);
  const proposal = okR(setItemComponents(b.ctx, { itemId: g.set, dryRun: true, components: [{ itemId: g.saatgut, quantityMilli: 1000 }] }));
  assert.deepEqual([proposal.check.ok, proposal.check.error, proposal.changed], [false, 'set_vat_not_predominant', true]);
  assert.equal(componentRows(b), before, 'a dry run writes nothing');
});

// --- At issue -----------------------------------------------------------------------------------------------

test('issue: a set line passes the test at issue, records its basis, books one revenue leg at the set price and code', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const inv = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] }));
  assert.deepEqual([inv.lines[0].unitPriceMinor, inv.lines[0].taxCode], [9500, 'UST81'], 'one line at the set price and code');
  const issued = okR(issueInvoice(b.ctx, { invoiceId: inv.document.id, idempotencyKey: 'iss-set' }));
  const row = b.store.db.prepare('SELECT set_basis, revenue_account_id FROM document_line WHERE workspace_id = ? AND document_id = ?').get(b.ctx.workspaceId, inv.document.id);
  const basis = JSON.parse(row.set_basis);
  assert.deepEqual([basis.predominant, basis.lineTaxCode, basis.thresholdPercent, basis.components.length], ['output:810', 'UST81', 70, 2]);
  assert.deepEqual(basis.components.map((c) => [c.itemId, c.unitPriceMinor, c.taxCode, c.treatment]), [
    [g.planung, 7000, 'UST81', 'output:810'],
    [g.saatgut, 1500, 'UST26', 'output:260'],
  ]);
  const doc = getDocument(b.ctx, { documentId: inv.document.id });
  const legs = b.store.db
    .prepare('SELECT l.credit_minor AS c, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = ?')
    .all(doc.document.postedEntryId, '3400');
  assert.deepEqual(legs, [{ c: 9500, code: 'UST81' }], 'one revenue leg, the set\'s account, code and price');
  // A replay of the issue answers the memo and posts nothing twice.
  const count = entries(b);
  assert.deepEqual(JSON.parse(JSON.stringify(issueInvoice(b.ctx, { invoiceId: inv.document.id, idempotencyKey: 'iss-set' }))), JSON.parse(JSON.stringify(issued)));
  assert.equal(entries(b), count);
  // The basis never reaches a customer surface.
  assert.ok(doc.lines.every((l) => !('setBasis' in l) && !('set_basis' in l)), 'get_document lines carry no basis');
  const pdf = renderInvoicePdf(b.ctx, inv.document.id);
  const text = JSON.stringify(pdf);
  assert.ok(!text.includes('Planung') && !text.includes('Saatgut') && !text.includes('output:'), 'the PDF names no component and no treatment');
  // The credit note mirrors the posted line and is never re-checked, even after the components changed.
  okR(updateItem(b.ctx, { itemId: g.saatgut, patch: { defaultUnitPriceMinor: 99000 } }));
  const cn = okR(createCreditNote(b.ctx, { fromInvoiceId: inv.document.id, idempotencyKey: 'cn-set' }));
  okR(issueCreditNote(b.ctx, { creditNoteId: cn.document.id, idempotencyKey: 'cn-set-issue' }));
  const cnLine = b.store.db.prepare('SELECT set_basis FROM document_line WHERE workspace_id = ? AND document_id = ?').get(b.ctx.workspaceId, cn.document.id);
  assert.equal(cnLine.set_basis, null, 'a credit note records no basis of its own');
});

test('issue refuses a set whose components moved under the draft: no number, no entry, no stamp', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const inv = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ description: 'frei', unitPriceMinor: 100, taxCode: 'UST81' }, { itemId: g.set, fillFromItem: true }] }));
  okR(updateItem(b.ctx, { itemId: g.saatgut, patch: { defaultUnitPriceMinor: 1600 } }));
  const before = entries(b);
  const refused = issueInvoice(b.ctx, { invoiceId: inv.document.id, idempotencyKey: 'iss-moved' });
  assert.deepEqual([refused.error, refused.position], ['set_mixed_vat', 2], JSON.stringify(refused));
  const doc = getDocument(b.ctx, { documentId: inv.document.id }).document;
  assert.deepEqual([doc.status, doc.number, doc.postedEntryId, entries(b)], ['draft', null, null, before]);
  const stamps = b.store.db.prepare('SELECT set_basis, revenue_account_id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(b.ctx.workspaceId, inv.document.id);
  assert.deepEqual(stamps, [{ set_basis: null, revenue_account_id: null }, { set_basis: null, revenue_account_id: null }], 'rolled back with the issue');
  // An explicit wrong line code is refused at issue too (S1 lets a line carry its own code).
  okR(updateItem(b.ctx, { itemId: g.saatgut, patch: { defaultUnitPriceMinor: 1500 } }));
  okR(updateDocument(b.ctx, { documentId: inv.document.id, patch: { lines: [{ itemId: g.set, description: 'Paket', unitPriceMinor: 9500, taxCode: 'UST26' }] } }));
  assert.equal(issueInvoice(b.ctx, { invoiceId: inv.document.id, idempotencyKey: 'iss-code' }).error, 'set_vat_not_predominant');
});

// --- Where a set may go, and what holds its components ---------------------------------------------------------

test('a sales order refuses a set line in every mode and from a quote (set_not_deliverable); A10 order and quotes accept it', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const orders = () => b.store.db.prepare('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?').get(b.ctx.workspaceId).n;
  assert.equal(createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: g.set, fillFromItem: true }] }).error, 'set_not_deliverable');
  assert.equal(createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: g.set, unitPriceMinor: 9500 }] }).error, 'set_not_deliverable');
  const q = okR(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: g.set, fillFromItem: true }], idempotencyKey: 'sq' }));
  okR(sendQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'sq-s' }));
  okR(acceptQuote(b.ctx, { quoteId: q.document.id, actor: 'user_1', idempotencyKey: 'sq-a' }));
  assert.equal(salesOrderFromQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'sq-so' }).error, 'set_not_deliverable');
  assert.equal(orders(), 0, 'no order was written, so no delivery note can carry a set');
  okR(createDocument(b.ctx, { type: 'order', contactId: b.listed, lines: [{ itemId: g.set, fillFromItem: true }] }));
});

test('set_in_use: a draft invoice, a live quote and a live A12 template hold the components; issued, declined and ended ones do not', () => {
  const b = book();
  const g = gartenpaket(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components }));
  const change = (k) => setItemComponents(b.ctx, { itemId: g.set, components: [{ itemId: g.planung, quantityMilli: 1000 }], idempotencyKey: k });
  const draft = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] }));
  const refused = change('c1');
  assert.deepEqual([refused.error, refused.documents], ['set_in_use', 1], JSON.stringify(refused));
  okR(issueInvoice(b.ctx, { invoiceId: draft.document.id, idempotencyKey: 'iu-i' }));
  const q = okR(createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: g.set, fillFromItem: true }], idempotencyKey: 'iu-q' }));
  okR(sendQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'iu-qs' }));
  assert.equal(change('c2').error, 'set_in_use', 'a sent quote counts');
  okR(declineQuote(b.ctx, { quoteId: q.document.id, idempotencyKey: 'iu-qd' }));
  const tmpl = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] }));
  okR(createRecurringSchedule(b.ctx, { templateDocumentId: tmpl.document.id, interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'iu-rs' }));
  okR(updateDocument(b.ctx, { documentId: tmpl.document.id, patch: { lines: [] } }));
  const byTemplate = change('c3');
  assert.deepEqual([byTemplate.error, byTemplate.documents, byTemplate.templates], ['set_in_use', 0, 1], JSON.stringify(byTemplate));
  b.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE workspace_id = ?").run(b.ctx.workspaceId);
  okR(change('c4'));
  assert.equal(componentRows(b), 1);
  void documentRows;
  void lineRows;
});
