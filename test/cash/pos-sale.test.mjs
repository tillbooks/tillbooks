// @ts-nocheck
// D243 R04, Verkauf am Tresen: the counter sale, its tenders, discounts, take-away rates, receipts and the GwG and
// training rows. SYNTHETIC DATA ONLY: every shop, item and person is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { spread } from '../../dist/core/cash/pos/index.js';
import { makeContext } from '../../dist/core/context.js';
import { ensureDefaultLocation } from '../../dist/core/inventory/defaults.js';
import { mintWorkspace } from '../api/support.mjs';
import { posWorld } from './pos-support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });

const sumSide = (lines, side) => lines.reduce((a, l) => a + (l[side] ?? 0), 0);

test('off by default: every counter verb answers module_disabled until a person switches pos.enabled on', () => {
  const t = posWorld(undefined, { enable: false });
  const r = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 's-off' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'module_disabled');
  assert.equal(r.setting, 'pos.enabled');
  assert.equal(t.c('pos_sales_list').error, 'module_disabled');
  assert.equal(t.count('pos_sale'), 0);
});

test('ka-sale-quick, ka-sale-gross, ka-sale-change: one balanced entry, revenue and VAT per rate, change from cash', () => {
  const t = posWorld();
  const r = t.c('pos_sale_post', {
    date: '2026-07-16',
    lines: [
      { description: 'Schneidebrett Eiche', quantity: 2, unitPriceMinor: 4500 },
      { description: 'Apfelsaft naturtrüb 1 l', unitPriceMinor: 520, taxCode: 'UST26' },
    ],
    tenders: [{ tender: 'cash', amountMinor: 10000 }],
    idempotencyKey: 's-1',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.totalMinor, 9520);
  assert.equal(r.sale.changeMinor, 480);
  assert.equal(r.sale.tenderedCashMinor, 10000);
  assert.equal(r.sale.receiptLabel, '0001');
  const lines = t.linesOf(r.sale.entryId);
  assert.equal(sumSide(lines, 'debit'), sumSide(lines, 'credit'), 'balanced');
  const cash = lines.find((l) => l.number === '1000');
  assert.equal(cash.debit, 9520, 'the Kasse keeps what was owed, not what was tendered');
  // 9000 gross at 8.1 %: tax round(9000 * 810 / 10810) = 674; 520 gross at 2.6 %: round(520 * 260 / 10260) = 13.
  const vat = lines.filter((l) => l.number === '2200').map((l) => l.credit).sort((a, b) => a - b);
  assert.deepEqual(vat, [13, 674]);
  const revenue = lines.filter((l) => l.number === '3200').map((l) => [l.credit, l.tax_code]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(revenue, [[507, 'UST26'], [8326, 'UST81']]);
  assert.deepEqual(r.sale.vat.map((g) => [g.taxCode, g.rateBp, g.taxMinor]).sort(), [['UST26', 260, 13], ['UST81', 810, 674]]);
  assert.match(r.receipt.text, /Quittung Nr\. 0001/);
  assert.match(r.receipt.text, /8\.1 %/);
  assert.match(r.receipt.text, /2\.6 %/);
  assert.match(r.receipt.text, /Rückgeld {2}4\.80/);
  assert.equal(r.receipt.print, 'ask');

  // Idempotent: the replay answers the first result and writes no second row.
  const before = { sales: t.count('pos_sale'), entries: t.count('journal_entry'), receipts: t.count('pos_receipt') };
  const again = t.c('pos_sale_post', {
    date: '2026-07-16',
    lines: [
      { description: 'Schneidebrett Eiche', quantity: 2, unitPriceMinor: 4500 },
      { description: 'Apfelsaft naturtrüb 1 l', unitPriceMinor: 520, taxCode: 'UST26' },
    ],
    tenders: [{ tender: 'cash', amountMinor: 10000 }],
    idempotencyKey: 's-1',
  });
  assert.deepEqual(again, r);
  assert.deepEqual({ sales: t.count('pos_sale'), entries: t.count('journal_entry'), receipts: t.count('pos_receipt') }, before);
});

test('pos.price_mode=net adds the VAT to the typed price', () => {
  const t = posWorld();
  t.set('pos.price_mode', 'net');
  const r = t.c('pos_sale_post', { lines: [{ description: 'Kursabend Drechseln', unitPriceMinor: 10000 }], tenders: [{ tender: 'card', amountMinor: 10810 }], idempotencyKey: 's-net' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.totalMinor, 10810);
  const lines = t.linesOf(r.sale.entryId);
  assert.equal(lines.find((l) => l.number === '1045').debit, 10810, 'card on the card account, never the Kasse');
  assert.equal(lines.find((l) => l.number === '3200').credit, 10000);
});

test('ka-sale-split: cash, card, TWINT and a voucher; the sum must cover the total, only cash gives change', () => {
  const t = posWorld();
  const lines = [{ description: 'Holzlöffel-Set', unitPriceMinor: 6000 }];
  const r = t.c('pos_sale_post', {
    lines,
    tenders: [
      { tender: 'voucher', amountMinor: 2000, voucherNo: 'GS-0042' },
      { tender: 'card', amountMinor: 2000 },
      { tender: 'twint', amountMinor: 1000 },
      { tender: 'cash', amountMinor: 2000 },
    ],
    idempotencyKey: 's-split',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.changeMinor, 1000);
  const booked = Object.fromEntries(t.linesOf(r.sale.entryId).filter((l) => l.debit).map((l) => [l.number, l.debit]));
  assert.deepEqual(booked, { 1000: 1000, 1045: 2000, 1046: 1000, 2030: 2000 });
  assert.equal(r.sale.tenders.find((x) => x.tender === 'voucher').voucherNo, 'GS-0042');

  assert.equal(t.c('pos_sale_post', { lines, tenders: [{ tender: 'cash', amountMinor: 5999 }], idempotencyKey: 's-short' }).error, 'tenders_short');
  assert.equal(t.c('pos_sale_post', { lines, tenders: [{ tender: 'card', amountMinor: 6500 }], idempotencyKey: 's-over' }).error, 'tenders_exceed_total');
  const noNo = t.c('pos_sale_post', { lines, tenders: [{ tender: 'voucher', amountMinor: 6000 }], idempotencyKey: 's-novou' });
  assert.equal(noNo.error, 'invalid_input');
  assert.equal(noNo.field, 'tenders[0].voucherNo');
});

test('ka-sale-discount: refused while pos.discount is off; a sale discount is spread over the rates exactly', () => {
  const t = posWorld();
  const input = {
    lines: [
      { description: 'Brett', unitPriceMinor: 3000 },
      { description: 'Honig', unitPriceMinor: 1000, taxCode: 'UST26', discountPercent: 10 },
    ],
    discountMinor: 301,
    tenders: [{ tender: 'cash', amountMinor: 5000 }],
    idempotencyKey: 's-disc',
  };
  const off = t.c('pos_sale_post', input);
  assert.equal(off.error, 'setting_off');
  assert.equal(off.setting, 'pos.discount');
  t.set('pos.discount', 'on');
  const r = t.c('pos_sale_post', input);
  assert.equal(r.ok, true, JSON.stringify(r));
  // After line discounts: 3000 and 900 (3900). 301 spread 3000:900 -> 231.5 / 69.5 -> 232 / 69 (largest remainder, ties in order).
  assert.deepEqual(r.sale.lines.map((l) => [l.lineDiscountMinor, l.saleDiscountMinor, l.amountMinor]), [[0, 232, 2768], [100, 69, 831]]);
  assert.equal(r.sale.totalMinor, 3599);
  assert.deepEqual(r.sale.vat.map((g) => [g.taxCode, g.grossMinor]).sort(), [['UST26', 831], ['UST81', 2768]]);
  assert.deepEqual(spread(10, [1, 1, 1]), [4, 3, 3]);
  assert.equal(spread(7, [0, 0]).reduce((a, b) => a + b, 0), 0);
});

test('ka-sale-takeaway: a food group switches rate between on site and take-away; alcohol keeps its code', () => {
  const t = posWorld();
  const cat = t.c('item_categories_upsert', { name: 'Esswaren', idempotencyKey: 'cat-1' });
  const catId = cat.category?.id ?? cat.categoryId ?? cat.id;
  assert.ok(catId, JSON.stringify(cat));
  const gipfeli = t.c('create_item', { name: 'Nussgipfel', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', categoryId: catId, idempotencyKey: 'it-1' });
  const gipfeliId = gipfeli.item?.id ?? gipfeli.itemId;
  assert.ok(gipfeliId, JSON.stringify(gipfeli));
  t.set('pos.takeaway_toggle', 'on');
  t.set('pos.takeaway_categories', catId);
  const lines = [
    { itemId: gipfeliId, unitPriceMinor: 350 },
    { description: 'Glas Weisswein', unitPriceMinor: 700, taxCode: 'UST81' },
  ];
  assert.equal(t.c('pos_sale_post', { lines, tenders: [{ tender: 'cash', amountMinor: 1050 }], idempotencyKey: 'ta-none' }).field, 'consumption');
  const away = t.c('pos_sale_post', { lines, consumption: 'takeaway', tenders: [{ tender: 'cash', amountMinor: 1050 }], idempotencyKey: 'ta-away' });
  assert.equal(away.ok, true, JSON.stringify(away));
  assert.deepEqual(away.sale.lines.map((l) => l.taxCode), ['UST26', 'UST81']);
  assert.match(away.receipt.text, /Über die Gasse/);
  const here = t.c('pos_sale_post', { lines, consumption: 'onsite', tenders: [{ tender: 'cash', amountMinor: 1050 }], idempotencyKey: 'ta-here' });
  assert.deepEqual(here.sale.lines.map((l) => l.taxCode), ['UST81', 'UST81']);
});

test('ka-rcpt-number: gapless per Kasse; a sale refused inside its transaction keeps no number, entry or row', () => {
  const t = posWorld();
  const item = t.c('create_item', { name: 'Werkbank klein', defaultUnitPriceMinor: 20000, defaultTaxCode: 'UST81', idempotencyKey: 'it-wb' });
  const itemId = item.item?.id ?? item.itemId;
  const tracked = t.c('item_set_tracking_mode', { itemId, mode: 'quantity', idempotencyKey: 'it-wb-track' });
  if (!tracked.ok) t.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(itemId);
  t.set('pos.move_stock', 'on');
  const first = t.c('pos_sale_post', { lines: [{ description: 'Pinsel', unitPriceMinor: 500 }], tenders: [{ tender: 'cash', amountMinor: 500 }], idempotencyKey: 'n-1' });
  assert.equal(first.sale.receiptLabel, '0001');
  const entries = t.count('journal_entry');
  // No stock on hand: the D01 movement refuses inside the sale's transaction, and everything rolls back.
  const refused = t.c('pos_sale_post', { lines: [{ itemId, unitPriceMinor: 21620 }], tenders: [{ tender: 'card', amountMinor: 21620 }], idempotencyKey: 'n-2' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(t.count('journal_entry'), entries);
  assert.equal(t.count('pos_sale'), 1);
  const third = t.c('pos_sale_post', { lines: [{ description: 'Leim', unitPriceMinor: 800 }], tenders: [{ tender: 'cash', amountMinor: 800 }], idempotencyKey: 'n-3' });
  assert.equal(third.sale.receiptLabel, '0002', 'no gap');
  // And the stock does move when there is stock.
  const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
  const locationId = ensureDefaultLocation(ctx).locationId;
  const stocked = t.c('stock_move', { itemId, locationId, qty: 3, reason: 'receipt', idempotencyKey: 'st-in' });
  assert.equal(stocked.ok, true, JSON.stringify(stocked));
  const sold = t.c('pos_sale_post', { lines: [{ itemId, unitPriceMinor: 21620 }], tenders: [{ tender: 'card', amountMinor: 21620 }], idempotencyKey: 'n-4' });
  assert.equal(sold.ok, true, JSON.stringify(sold));
  const onHand = t.deps.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(t.workspaceId, itemId).q;
  assert.equal(onHand, 2);
});

test('ka-rcpt-400: above the limit the receipt offers the buyer; require refuses without; the name prints', () => {
  const t = posWorld();
  const big = { lines: [{ description: 'Hobelbank Massivholz', unitPriceMinor: 48000 }], tenders: [{ tender: 'card', amountMinor: 48000 }] };
  const offered = t.c('pos_sale_post', { ...big, idempotencyKey: 'r4-1' });
  assert.equal(offered.recipientOffer, true);
  const small = t.c('pos_sale_post', { lines: [{ description: 'Kleber', unitPriceMinor: 900 }], tenders: [{ tender: 'cash', amountMinor: 900 }], idempotencyKey: 'r4-2' });
  assert.equal(small.recipientOffer, false);
  t.set('pos.receipt_recipient_above_limit', 'require');
  assert.equal(t.c('pos_sale_post', { ...big, idempotencyKey: 'r4-3' }).error, 'needs_buyer_details');
  const named = t.c('pos_sale_post', { ...big, buyerName: 'Mira Feldegg', buyerAddress: 'Lindenweg 4, 3600 Thun', idempotencyKey: 'r4-4' });
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.match(named.receipt.text, /Käuferin: Mira Feldegg/);
});

test('ka-law-gwg and ka-law-gwg-docs: above the cash limit of a deal the buyer and the documents are required; split payments add up', () => {
  const t = posWorld();
  t.set('cash.gwg_warning', 'on');
  t.set('cash.gwg_limit_minor', 100000);
  const sale = (amount, key, extra = {}) =>
    t.c('pos_sale_post', { lines: [{ description: 'Ladeneinrichtung Massivholz', unitPriceMinor: amount }], tenders: [{ tender: 'cash', amountMinor: amount }], idempotencyKey: key, ...extra });
  assert.equal(sale(60000, 'g-1', { gwg: { dealRef: 'Projekt Bergsicht' } }).ok, true);
  const second = sale(50000, 'g-2', { gwg: { dealRef: 'Projekt Bergsicht' } });
  assert.equal(second.error, 'gwg_identification_required', JSON.stringify(second));
  assert.equal(second.cashInDealMinor, 110000);
  assert.deepEqual(second.missing, ['buyerName', 'buyerAddress', 'gwg.idCopyFileId', 'gwg.beneficialOwnerFileId']);
  const up = (name) => t.c('files_upload', { title: name, filename: `${name}.pdf`, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), idempotencyKey: `f-${name}` });
  const fileId = (r) => r.file?.id ?? r.fileId ?? r.id;
  const idCopy = fileId(up('ausweis'));
  const owner = fileId(up('formular-a'));
  assert.ok(idCopy && owner);
  const ok2 = sale(50000, 'g-3', { buyerName: 'Hotel Bergsicht AG', buyerAddress: 'Dorfstrasse 1, 3818 Grindelwald', gwg: { dealRef: 'Projekt Bergsicht', idCopyFileId: idCopy, beneficialOwnerFileId: owner } });
  assert.equal(ok2.ok, true, JSON.stringify(ok2));
  assert.equal(ok2.sale.gwg.idCopyFileId, idCopy);
  assert.deepEqual(ok2.warnings, ['gwg_limit_reached']);
  // A card payment is no cash: no duty.
  assert.equal(t.c('pos_sale_post', { lines: [{ description: 'Tisch', unitPriceMinor: 200000 }], tenders: [{ tender: 'card', amountMinor: 200000 }], idempotencyKey: 'g-4' }).ok, true);
  t.set('cash.gwg_dealer_kind', 'bank_metals');
  assert.equal(sale(500000, 'g-5').ok, true, 'bank precious metals dealers are outside the duty');
});

test('ka-sale-training: never posted, numbered apart as ÜBUNG, never listed with the real sales', () => {
  const t = posWorld();
  const real = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 'tr-0' });
  t.set('pos.training_mode', 'on');
  const entries = t.count('journal_entry');
  const tr = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 'tr-1' });
  assert.equal(tr.ok, true, JSON.stringify(tr));
  assert.equal(tr.sale.training, true);
  assert.equal(tr.sale.entryId, null);
  assert.equal(tr.sale.receiptLabel, 'ÜBUNG 0001');
  assert.match(tr.receipt.text, /ÜBUNG, KEIN BELEG/);
  assert.equal(t.count('journal_entry'), entries, 'never posted');
  t.set('pos.training_mode', 'off');
  const list = t.c('pos_sales_list', {});
  assert.deepEqual(list.sales.map((s) => s.saleId), [real.sale.saleId]);
  assert.equal(t.c('pos_sales_list', { training: true }).sales.length, 1);
  const next = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 'tr-2' });
  assert.equal(next.sale.receiptLabel, '0002', 'training never takes a real number');
  assert.equal(t.c('pos_day_receipts', {}).receipts.length, 2);
});

test('ka-sale-customer and ka-sale-on-account: a sale names a contact; paid later it becomes a draft invoice, not a cash entry', () => {
  const t = posWorld();
  const contact = t.c('create_contact', { name: 'Schreinerei Talgrund', partyRole: 'customer', idempotencyKey: 'ct-1' });
  const contactId = contact.contact?.id ?? contact.contactId;
  assert.ok(contactId, JSON.stringify(contact));
  const named = t.c('pos_sale_post', { contactId, lines: [{ description: 'Schleifpapier', unitPriceMinor: 1500 }], tenders: [{ tender: 'cash', amountMinor: 1500 }], idempotencyKey: 'oa-0' });
  assert.equal(named.sale.contactId, contactId);
  const entries = t.count('journal_entry');
  const r = t.c('pos_sale_post', { contactId, onAccount: true, lines: [{ description: 'Eichenbretter 2 m', quantity: 3, unitPriceMinor: 8100 }], idempotencyKey: 'oa-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.entryId, null);
  assert.ok(r.sale.documentId);
  assert.equal(t.count('journal_entry'), entries, 'a draft invoice books nothing yet');
  const doc = t.deps.store.db.prepare('SELECT type, status FROM document WHERE id = ?').get(r.sale.documentId);
  assert.equal(doc.type, 'invoice');
  assert.equal(doc.status, 'draft');
  assert.match(r.receipt.text, /Auf Rechnung/);
  assert.equal(t.c('pos_sale_post', { onAccount: true, lines: [{ description: 'x', unitPriceMinor: 100 }], idempotencyKey: 'oa-2' }).field, 'contactId');
});

test('§H-TENANT and the REST twin: another workspace never reads a sale; the verb answers through handleRest', () => {
  const t = posWorld();
  const rest = handleRest('pos_sale_post', { workspaceId: t.workspaceId, lines: [{ description: 'Holzkelle', unitPriceMinor: 1800 }], tenders: [{ tender: 'cash', amountMinor: 2000 }], idempotencyKey: 'rest-1' }, t.h);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.sale.changeMinor, 200);
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Werkstatt AG', 'ws-2');
  call(t.h, other, 'settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'o-on' });
  const probe = call(t.h, other, 'pos_sale_get', { saleId: rest.body.sale.saleId });
  assert.equal(probe.error, 'not_found');
  assert.equal(call(t.h, other, 'pos_sales_list', {}).sales.length, 0);
});

test('the sale tables are append-only: an UPDATE or DELETE is refused by the store', () => {
  const t = posWorld();
  const r = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 1200 }], tenders: [{ tender: 'cash', amountMinor: 1200 }], idempotencyKey: 'ao-1' });
  assert.throws(() => t.deps.store.db.prepare('UPDATE pos_sale SET total_minor = 1 WHERE id = ?').run(r.sale.saleId), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM pos_sale_line WHERE sale_id = ?').run(r.sale.saleId), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('UPDATE pos_receipt SET text = ? WHERE sale_id = ?').run('x', r.sale.saleId), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('UPDATE pos_receipt_counter SET last_no = 0').run(), /forward/);
});

test('the receipt says the currency of the book, which the counter sells in', () => {
  const sold = (base) => {
    const t = posWorld();
    if (base !== 'CHF') t.deps.store.db.prepare('UPDATE workspace SET base_currency = ? WHERE id = ?').run(base, t.workspaceId);
    const r = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', quantity: 1, unitPriceMinor: 4500, taxCode: 'UST81' }], tenders: [{ tender: 'cash', amountMinor: 4500 }], idempotencyKey: 's' });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.receipt.text;
  };
  assert.match(sold('CHF'), /^Total CHF 45\.00$/m);
  assert.match(sold('EUR'), /^Total EUR 45\.00$/m);
  assert.doesNotMatch(sold('EUR'), /CHF/);
});
