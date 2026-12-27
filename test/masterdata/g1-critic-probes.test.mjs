// @ts-nocheck
/**
 * Non-author critic probes for D00 G1 (units and prices), 19.12.2026. Each test asserts the SPEC's behaviour; a
 * failing test is a finding (docs/planning/critics/g1-code-critic-1912.md). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';

function world() {
  const w = book({ name: 'Probe Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const ctxOf = (actor) => makeContext(w.store, { workspaceId: w.workspaceId, actor, clock: w.ctx.clock, ids: w.ids });
  const as = (actor) => (verb, input) => getAction(verb).run(ctxOf(actor), { workspaceId: w.workspaceId, ...input });
  return { ...w, set, as2: as('user_2'), as3: as('user_3') };
}

function secondContact(w, name) {
  const id = `ct2_${w.workspaceId}`;
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', ?, 'CHF', 30, ?)")
    .run(id, w.workspaceId, name, '2026-01-01T00:00:00.000Z');
  return id;
}

test('P1 R1/A13: a linked credit note mirrors the invoice line unit and stamped factor', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: 'ci' });
  const invoiceId = inv.document?.id ?? inv.documentId;
  const il = w.store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, invoiceId);
  assert.deepEqual({ ...il }, { unit: 'box', unit_num: 12, unit_den: 1, unit_price_minor: 1200 }, 'invoice line stamped');
  w.must('issue_invoice', { invoiceId, idempotencyKey: 'ii' });
  const cn = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'full', idempotencyKey: 'cn' });
  const cnId = cn.creditNote?.id ?? cn.document?.id ?? cn.documentId ?? cn.creditNoteId;
  const cl = w.store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor, quantity_milli FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, cnId);
  console.log('P1 credit line', JSON.stringify(cl));
  assert.deepEqual({ ...cl }, { unit: 'box', unit_num: 12, unit_den: 1, unit_price_minor: 1200, quantity_milli: 2000 }, 'the credit line mirrors the invoice unit (2 boxes, not 2 pieces)');
});

test('P1b R1: a converted quote keeps the line unit stamp', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const q = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: 'q' });
  const quoteId = q.quote?.id ?? q.document?.id ?? q.documentId;
  w.run('quotes_send', { quoteId, idempotencyKey: 'qs' });
  w.run('quotes_accept', { quoteId, idempotencyKey: 'qa' });
  const conv = w.run('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: 'qc' });
  console.log('P1b convert', JSON.stringify(conv).slice(0, 300));
  const rows = w.store.db.prepare("SELECT d.type, l.unit, l.unit_num, l.quantity_milli, l.unit_price_minor FROM document_line l JOIN document d ON d.id = l.document_id WHERE l.workspace_id = ? AND d.id <> ? ORDER BY l.rowid").all(w.workspaceId, quoteId);
  console.log('P1b lines', JSON.stringify(rows));
  assert.ok(rows.length > 0, 'a converted document exists');
  assert.equal(rows[0].unit, 'box', 'the converted line keeps the unit');
});

test('P2 preis-uom/preis-qty: a box break not reached falls back to the list piece price, not the base', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Schrauben', defaultUnitPriceMinor: 110, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const pl = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p1' });
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 1000, validFrom: '2026-01-01', unit: 'box', minQtyMilli: 5000, idempotencyKey: 'p2' });
  const big = w.must('price_resolve', { itemId, contactId: w.contactId, at: '2026-07-01', unit: 'box', quantityMilli: 6000 });
  assert.equal(big.priceMinor, 1000, 'break reached');
  const one = w.must('price_resolve', { itemId, contactId: w.contactId, at: '2026-07-01', unit: 'box', quantityMilli: 1000 });
  console.log('P2 one box', JSON.stringify(one));
  assert.deepEqual({ p: one.priceMinor, s: one.source }, { p: 1200, s: 'contact' }, 'the list per-piece price x 12, not the base 1320');
});

test('P3 approval: re-pointing an approved list to another customer needs a second person', () => {
  const w = world();
  const itemId = w.must('create_item', { name: 'Eistee', defaultUnitPriceMinor: 500, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  const b = secondContact(w, 'Zweitkunde AG');
  const pl = w.must('price_lists_upsert', { name: 'Grosskunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p' });
  w.set('items.price.approval', 'by_other');
  assert.equal(w.must('price_resolve', { itemId, contactId: b, at: '2026-07-01' }).priceMinor, 500, 'B pays base');
  const moved = w.run('price_lists_upsert', { priceListId: pl, name: 'Grosskunde', contactId: b, idempotencyKey: 'mv' });
  console.log('P3 upsert', JSON.stringify(moved).slice(0, 200));
  const after = w.must('price_resolve', { itemId, contactId: b, at: '2026-07-01' });
  assert.equal(after.priceMinor, 500, 'one person alone gave B the approved 80% discount');
});

test('P4 currency: an amount or percent group row never relabels a EUR base as CHF', () => {
  const w = world();
  const made = w.run('create_item', { name: 'Import Ware', defaultUnitPriceMinor: 1000, currency: 'EUR', defaultTaxCode: 'UST81', idempotencyKey: 'i' });
  const itemId = made.item.id;
  w.must('update_item', { itemId, patch: { priceGroup: 'IMP' } });
  const cur = w.store.db.prepare('SELECT currency FROM item WHERE id = ?').get(itemId).currency;
  assert.equal(cur, 'EUR', 'the item is priced in EUR');
  const pl = w.must('price_lists_upsert', { name: 'Kunde', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  const g = w.run('price_lists_set_group_price', { priceListId: pl, priceGroup: 'IMP', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'g' });
  console.log('P4 group row', JSON.stringify(g).slice(0, 200));
  const r = w.run('price_resolve', { itemId, contactId: w.contactId, at: '2026-07-01' });
  console.log('P4 resolve', JSON.stringify(r));
  assert.ok(!(r.ok !== false && r.currency === 'CHF' && r.priceMinor === 900), 'EUR 10.00 less 10 % answered as CHF 9.00');
});

test('P5 idempotency: a submitter refusal is not replayed to the second person under the same key', () => {
  const w = world();
  const itemId = w.must('create_item', { name: 'Bier', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  const pl = w.must('price_lists_upsert', { name: 'Fest', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.set('items.price.approval', 'by_other');
  const row = w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 250, validFrom: '2026-01-01', idempotencyKey: 'p' }).priceListItem;
  assert.equal(w.run('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'k' }).error, 'approval_by_submitter');
  const second = w.as2('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'k' });
  console.log('P5 second', JSON.stringify(second));
  assert.equal(second.status, 'accepted', 'the refusal was memoised under the key');
});

test('P6 approval: the author cannot accept a pending row by switching the check off and on', () => {
  const w = world();
  const itemId = w.must('create_item', { name: 'Saft', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  const pl = w.must('price_lists_upsert', { name: 'L', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.set('items.price.approval', 'by_other');
  const row = w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 10, validFrom: '2026-01-01', idempotencyKey: 'p' }).priceListItem;
  const off = w.run('settings_set', { key: 'items.price.approval', value: 'off', idempotencyKey: 'off' });
  console.log('P6 off', JSON.stringify(off).slice(0, 200));
  const d = w.run('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'd' });
  console.log('P6 decide', JSON.stringify(d));
  assert.notEqual(d.status, 'accepted', 'the author accepted their own pending price');
});
