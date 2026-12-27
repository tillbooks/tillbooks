// @ts-nocheck
/**
 * D00 US-D00.55 (rows use-pos-price, use-deal-price; repairs defect D5): the till and a deal price through the one
 * resolver, a deal refuses an archived or a draft item, and a till or deal line in a VAT-registered book with no
 * VAT code is refused `tax_code_required` instead of selling at 0 %.
 *
 * `pos.price_source` = `item` (default) keeps the till's price exactly as today; the three repairs of decision 5
 * (deal through the resolver, deal refuses archived and draft, `tax_code_required`) apply with no setting.
 * The three R6 assertions: replay writes the same rows, another workspace is refused and unchanged, the journal
 * count moves only by the named entry. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { posWorld } from '../cash/pos-support.mjs';
import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';

/** A till world with a customer that has its own price list for one item (invented prices). */
function tillWithList() {
  const t = posWorld('Velowerkstatt Aarau GmbH');
  const item = t.c('create_item', { name: 'Kettenöl', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: 'it-oel' });
  const itemId = item.item?.id ?? item.itemId;
  const contactId = `ct_${t.workspaceId}`;
  t.deps.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Radclub Suhr', 'CHF', 30, ?)")
    .run(contactId, t.workspaceId, '2026-01-01T00:00:00.000Z');
  const list = t.c('price_lists_upsert', { name: 'Radclub', contactId, idempotencyKey: 'pl-1' });
  assert.equal(list.ok, true, JSON.stringify(list));
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  const set = t.c('price_lists_set_price', { priceListId, itemId, priceMinor: 800, currency: 'CHF', validFrom: '2020-01-01', idempotencyKey: 'pl-p1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  return { t, itemId, contactId };
}

const journalCount = (t) => ({
  entries: t.count('journal_entry'),
  lines: t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(t.workspaceId).n,
});

test('till: item (default) keeps the item price; resolver takes the list price, gross of a net price', () => {
  const { t, itemId, contactId } = tillWithList();
  // Default `item`: the item's own net 10.00 brought to gross at 8.1 % = 10.81, the list is not read.
  const before = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'ps-item', tenders: [{ tender: 'card', amountMinor: 1081 }] });
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(before.sale.totalMinor, 1081);
  t.set('pos.price_source', 'resolver');
  // `resolver`: the contact's list price 8.00 net, through the SAME gross step: 8.65.
  const after = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'ps-res', tenders: [{ tender: 'card', amountMinor: 865 }] });
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.sale.totalMinor, 865);
  // Without a contact the resolver answers the item's own price: equal to today's gross for the same item.
  const plain = t.c('pos_sale_post', { lines: [{ itemId }], idempotencyKey: 'ps-plain', tenders: [{ tender: 'card', amountMinor: 1081 }] });
  assert.equal(plain.sale.totalMinor, before.sale.totalMinor);
});

test('till resolver: a draft item is refused item_draft and writes nothing; the default sells it as today', () => {
  const { t, itemId } = tillWithList();
  t.deps.store.db.prepare("UPDATE item SET status = 'draft' WHERE id = ?").run(itemId);
  const ok = t.c('pos_sale_post', { lines: [{ itemId }], idempotencyKey: 'pd-1', tenders: [{ tender: 'card', amountMinor: 1081 }] });
  assert.equal(ok.ok, true, 'pos.price_source = item keeps today');
  t.set('pos.price_source', 'resolver');
  const j = journalCount(t);
  const sales = t.count('pos_sale');
  const r = t.c('pos_sale_post', { lines: [{ itemId }], idempotencyKey: 'pd-2', tenders: [{ tender: 'card', amountMinor: 1081 }] });
  assert.equal(r.error, 'item_draft');
  assert.deepEqual(journalCount(t), j);
  assert.equal(t.count('pos_sale'), sales);
});

test('till resolver: a list price in a foreign currency is refused pos_currency_unsupported under refuse', () => {
  const { t, itemId, contactId } = tillWithList();
  const list = t.c('price_lists_upsert', { name: 'Euro', contactId, idempotencyKey: 'pl-eur' });
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  t.deps.store.db.prepare('DELETE FROM price_list_item WHERE workspace_id = ?').run(t.workspaceId);
  assert.equal(t.c('price_lists_set_price', { priceListId, itemId, priceMinor: 900, currency: 'EUR', validFrom: '2020-01-01', idempotencyKey: 'pl-e1' }).ok, true);
  t.set('pos.price_source', 'resolver');
  const r = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'pc-1', tenders: [{ tender: 'card', amountMinor: 1000 }] });
  assert.equal(r.error, 'pos_currency_unsupported');
});

// G0 code critic (report item 4, MEDIUM): `pos.currency` = `convert` prices a foreign list price at the day's rate.
function tillWithEuroList() {
  const t = posWorld('Velowerkstatt Aarau GmbH');
  const item = t.c('create_item', { name: 'Kettenöl', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81', idempotencyKey: 'it-oel' });
  const itemId = item.item?.id ?? item.itemId;
  const contactId = `ct_${t.workspaceId}`;
  t.deps.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Radclub Lörrach', 'EUR', 30, ?)")
    .run(contactId, t.workspaceId, '2026-01-01T00:00:00.000Z');
  const list = t.c('price_lists_upsert', { name: 'Euro', contactId, idempotencyKey: 'pl-eur' });
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  assert.equal(t.c('price_lists_set_price', { priceListId, itemId, priceMinor: 1000, currency: 'EUR', validFrom: '2020-01-01', idempotencyKey: 'pl-e1' }).ok, true);
  t.set('pos.price_source', 'resolver');
  t.set('pos.currency', 'convert');
  return { t, itemId, contactId };
}

test('till convert: EUR 10.00 at 0.8445 sells at CHF 8.45 net (8.445 rounds half away from zero), gross 9.13', () => {
  const { t, itemId, contactId } = tillWithEuroList();
  // The sale's day (the world's clock) has a current rate; the posting freshness rule accepts it.
  assert.equal(t.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.8445', asOf: '2026-07-16', idempotencyKey: 'fx-1' }).ok, true);
  // Unconverted, EUR 10.00 would sell as CHF 10.81 gross; truncated, CHF 8.44 net would be 9.12 gross.
  const short = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'cv-0', tenders: [{ tender: 'card', amountMinor: 1 }] });
  assert.equal(short.error, 'tenders_short');
  assert.equal(short.totalMinor, 913, JSON.stringify(short));
  const r = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'cv-1', tenders: [{ tender: 'card', amountMinor: 913 }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.totalMinor, 913);
  assert.deepEqual(r.sale.vat.map((v) => [v.netMinor, v.taxMinor, v.grossMinor]), [[845, 68, 913]], 'net 8.45 = round half away of 8.445');
});

test('till convert: no current rate refuses needs_fx_rate and posts nothing', () => {
  const { t, itemId, contactId } = tillWithEuroList();
  const j = journalCount(t);
  const r = t.c('pos_sale_post', { contactId, lines: [{ itemId }], idempotencyKey: 'cv-2', tenders: [{ tender: 'card', amountMinor: 1000 }] });
  assert.equal(r.error, 'needs_fx_rate', JSON.stringify(r));
  assert.deepEqual(journalCount(t), j);
  assert.equal(t.count('pos_sale'), 0);
});

test('till: a VAT-registered line whose code resolves to nothing is refused tax_code_required, nothing posts (existing book)', () => {
  const { t, itemId } = tillWithList();
  t.deps.store.db.prepare('UPDATE item SET default_tax_code = NULL WHERE id = ?').run(itemId);
  // The transport refuses an empty string (D161), so the fallback that resolves to nothing is a blank code.
  t.set('pos.default_tax_code', ' ');
  const j = journalCount(t);
  const r = t.c('pos_sale_post', { lines: [{ itemId }], idempotencyKey: 'tc-1', tenders: [{ tender: 'card', amountMinor: 1000 }] });
  assert.equal(r.error, 'tax_code_required', JSON.stringify(r));
  assert.equal(r.field, 'lines[0].taxCode');
  assert.deepEqual(journalCount(t), j, 'no journal row');
  // The per-call override: typing the code on the line.
  const typed = t.c('pos_sale_post', { lines: [{ itemId, taxCode: 'UST81' }], idempotencyKey: 'tc-2', tenders: [{ tender: 'card', amountMinor: 1081 }] });
  assert.equal(typed.ok, true, JSON.stringify(typed));
});

test('till: a retried sale (same key) writes the same rows; another workspace stays unchanged', () => {
  const { t, itemId, contactId } = tillWithList();
  const other = posWorld('Schreinerei Gränichen GmbH');
  const otherBefore = { sales: other.count('pos_sale'), ...journalCount(other) };
  t.set('pos.price_source', 'resolver');
  const input = { contactId, lines: [{ itemId }], idempotencyKey: 'rp-1', tenders: [{ tender: 'card', amountMinor: 865 }] };
  const a = t.c('pos_sale_post', input);
  const j = journalCount(t);
  const b = t.c('pos_sale_post', input);
  assert.deepEqual(b, a);
  assert.deepEqual(journalCount(t), j, 'the replay writes nothing');
  // §H-TENANT: naming this book's item from another workspace is refused there and changes nothing.
  const foreign = other.c('pos_sale_post', { lines: [{ itemId }], idempotencyKey: 'rp-x', tenders: [{ tender: 'card', amountMinor: 865 }] });
  assert.equal(foreign.ok, false);
  assert.deepEqual({ sales: other.count('pos_sale'), ...journalCount(other) }, otherBefore);
});

test('deal: an unpriced item line takes the contact list price, as an invoice does', () => {
  const w = book();
  const item = createItem(w.ctx, { name: 'Wandregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const list = w.must('price_lists_upsert', { name: 'Moser', contactId: w.contactId, idempotencyKey: w.key('pl') });
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  w.must('price_lists_set_price', { priceListId, itemId: item.item.id, priceMinor: 4200, currency: 'CHF', validFrom: '2020-01-01', idempotencyKey: w.key('pp') });
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Regale', lines: [{ itemId: item.item.id, quantityMilli: 2000 }], idempotencyKey: w.key('dc') });
  assert.equal(d.deal.lines[0].unitPriceMinor, 4200);
  assert.equal(d.deal.valueMinor, 8400);
  // The typed price stays the override.
  const typed = w.must('deals_create', { contactId: w.contactId, title: 'Regale', lines: [{ itemId: item.item.id, unitPriceMinor: 4500 }], idempotencyKey: w.key('dc') });
  assert.equal(typed.deal.lines[0].unitPriceMinor, 4500);
});

// G0 code critic (report item 5): a deal line never takes a foreign list price as the same number.
test('deal: a EUR list price in a CHF deal is refused currency_mismatch, no row; a EUR deal takes it; a typed price stays', () => {
  const w = book();
  const item = createItem(w.ctx, { name: 'Wandregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const list = w.must('price_lists_upsert', { name: 'Euro', contactId: w.contactId, idempotencyKey: w.key('pl') });
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  w.must('price_lists_set_price', { priceListId, itemId: item.item.id, priceMinor: 4200, currency: 'EUR', validFrom: '2020-01-01', idempotencyKey: w.key('pp') });
  const rows = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM deal WHERE workspace_id = ?) + (SELECT COUNT(*) FROM deal_line WHERE workspace_id = ?) AS n').get(w.workspaceId, w.workspaceId).n;
  const before = rows();
  const r = w.run('deals_create', { contactId: w.contactId, title: 'Regale', currency: 'CHF', lines: [{ itemId: item.item.id }], idempotencyKey: w.key('dc') });
  assert.equal(r.error, 'currency_mismatch', JSON.stringify(r));
  assert.equal(r.field, 'lines[0].itemId');
  assert.deepEqual([r.priceCurrency, r.dealCurrency], ['EUR', 'CHF']);
  assert.equal(rows(), before, 'no row written');
  // The same refusal when the base-currency deal's lines are patched.
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Regale', lines: [{ itemId: item.item.id, unitPriceMinor: 4500 }], idempotencyKey: w.key('dc2') });
  assert.equal(d.deal.lines[0].unitPriceMinor, 4500, 'a typed price stays the override');
  const u = w.run('deals_update', { dealId: d.deal.id, patch: { lines: [{ itemId: item.item.id }] }, idempotencyKey: w.key('du') });
  assert.equal(u.error, 'currency_mismatch', JSON.stringify(u));
  const lineOf = (dealId) => w.store.db.prepare('SELECT unit_price_minor AS p FROM deal_line WHERE workspace_id = ? AND deal_id = ?').get(w.workspaceId, dealId).p;
  assert.equal(lineOf(d.deal.id), 4500, 'the refused patch changed nothing');
  // A EUR deal takes the EUR list price as it stands.
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: w.ctx.clock.now().slice(0, 10), idempotencyKey: w.key('fx') });
  const eur = w.must('deals_create', { contactId: w.contactId, title: 'Regale', currency: 'EUR', lines: [{ itemId: item.item.id }], idempotencyKey: w.key('dc3') });
  assert.equal(lineOf(eur.deal.id), 4200);
});

test('deal: an archived item is refused item_archived and a draft item_draft, no row written', () => {
  const w = book();
  const a = createItem(w.ctx, { name: 'Altes Regal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const d = createItem(w.ctx, { name: 'Neues Regal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  w.store.db.prepare('UPDATE item SET archived = 1 WHERE id = ?').run(a.item.id);
  w.store.db.prepare("UPDATE item SET status = 'draft' WHERE id = ?").run(d.item.id);
  const deals = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM deal WHERE workspace_id = ?) + (SELECT COUNT(*) FROM deal_line WHERE workspace_id = ?) AS n').get(w.workspaceId, w.workspaceId).n;
  const before = deals();
  const ra = w.run('deals_create', { contactId: w.contactId, title: 'X', lines: [{ itemId: a.item.id, unitPriceMinor: 100 }], idempotencyKey: w.key('dc') });
  assert.equal(ra.error, 'item_archived');
  assert.equal(ra.field, 'lines[0].itemId');
  const rd = w.run('deals_create', { contactId: w.contactId, title: 'X', lines: [{ itemId: d.item.id, unitPriceMinor: 100 }], idempotencyKey: w.key('dc') });
  assert.equal(rd.error, 'item_draft');
  assert.equal(deals(), before);
});

test('deal: a VAT-registered line with no code is refused tax_code_required; none is the typed override; unregistered unchanged', () => {
  const w = book();
  const r = w.run('deals_create', { contactId: w.contactId, title: 'X', lines: [{ description: 'Beratung', unitPriceMinor: 1000 }], idempotencyKey: w.key('dc') });
  assert.equal(r.error, 'tax_code_required');
  assert.equal(r.field, 'lines[0].taxCode');
  const none = w.run('deals_create', { contactId: w.contactId, title: 'X', lines: [{ description: 'Spende', unitPriceMinor: 1000, taxCode: 'none' }], idempotencyKey: w.key('dc') });
  assert.equal(none.ok, true, JSON.stringify(none));
  const u = book({ registered: false });
  const plain = u.run('deals_create', { contactId: u.contactId, title: 'X', lines: [{ description: 'Beratung', unitPriceMinor: 1000 }], idempotencyKey: u.key('dc') });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal(plain.deal.lines[0].taxCode, null);
});
