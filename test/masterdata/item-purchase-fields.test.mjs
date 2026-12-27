// @ts-nocheck
/**
 * D00 US-D00.14a (A13): the two item fields `expenseAccountId` and `purchaseTaxCode` through every item writer: create,
 * update, the variant snapshot, the bulk set and its way back, the upsert and the import. Only a value a write
 * INTRODUCES is judged; a refusal writes nothing; the fields are answered only when set. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { handleRest } from '../../dist/api/rest.js';
import { IMPORT_COLUMNS } from '../../dist/core/sales/itemImport.js';

function world() {
  const w = book({ name: 'Fachhandel Beispiel AG' });
  const acc = (number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
  const create = (extra = {}) => w.run('create_item', { name: 'Hobelbank', defaultUnitPriceMinor: 98000, idempotencyKey: w.key('i'), ...extra });
  const row = (id) => w.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
  const count = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE workspace_id = ?').get(w.workspaceId).n;
  const update = (itemId, patch) => w.run('update_item', { itemId, patch });
  return { ...w, acc, create, row, count, update };
}
const id = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.item.id;
};

test('an item without them reads exactly as before; set, read, cleared', () => {
  const w = world();
  const bare = w.create();
  assert.equal('expenseAccountId' in bare.item, false);
  assert.equal('purchaseTaxCode' in bare.item, false);
  const made = w.create({ expenseAccountId: w.acc('4400'), purchaseTaxCode: 'VST-M' });
  assert.deepEqual([made.item.expenseAccountId, made.item.purchaseTaxCode], [w.acc('4400'), 'VST-M']);
  const read = w.must('get_item', { itemId: id(made) }).item;
  assert.deepEqual([read.expenseAccountId, read.purchaseTaxCode], [w.acc('4400'), 'VST-M']);
  assert.deepEqual([made.item.defaultTaxCode, made.item.revenueAccountId], [null, null], 'the sales defaults are other fields');
  const cleared = w.update(id(made), { expenseAccountId: null, purchaseTaxCode: null });
  assert.equal('expenseAccountId' in cleared.item, false);
  assert.equal('purchaseTaxCode' in cleared.item, false);
});

test('the account: an unarchived expense or asset account of this book the engine does not book itself; the code: an active purchase code', () => {
  const w = world();
  w.must('vat_code_deactivate', { code: 'VST-M38', idempotencyKey: w.key('off') });
  w.store.db.prepare("UPDATE account SET archived = 1 WHERE workspace_id = ? AND number = '6500'").run(w.workspaceId);
  const refusals = [
    [{ expenseAccountId: w.acc('3200') }, 'invalid_purchase_account', 'not_an_expense_or_asset_account'],
    [{ expenseAccountId: w.acc('2000') }, 'invalid_purchase_account', 'not_an_expense_or_asset_account'],
    [{ expenseAccountId: w.acc('1170') }, 'invalid_purchase_account', 'reserved_account'],
    [{ expenseAccountId: w.acc('1020') }, 'invalid_purchase_account', 'reserved_account'],
    [{ expenseAccountId: 'acc_nowhere' }, 'invalid_purchase_account', 'unknown'],
    [{ expenseAccountId: w.acc('6500') }, 'account_archived', 'archived'],
    [{ expenseAccountId: '' }, 'invalid_input', undefined],
    [{ purchaseTaxCode: 'NOPE' }, 'unknown_tax_code', undefined],
    [{ purchaseTaxCode: 'UST81' }, 'tax_code_wrong_direction', undefined],
    [{ purchaseTaxCode: 'EXPORT0' }, 'tax_code_wrong_direction', undefined],
    [{ purchaseTaxCode: 'none' }, 'tax_code_wrong_direction', undefined],
    [{ purchaseTaxCode: 'IMPORT' }, 'tax_code_wrong_direction', undefined], // the amount IS the assessed tax: the customs document's
    [{ purchaseTaxCode: 'VST-M38' }, 'tax_code_inactive', undefined],
  ];
  const item = id(w.create());
  const before = w.row(item);
  const n = w.count();
  for (const [fields, error, reason] of refusals) {
    for (const r of [w.create(fields), w.update(item, { name: 'Anders', ...fields })]) {
      assert.equal(r.error, error, JSON.stringify([fields, r]));
      assert.equal(r.reason, reason, JSON.stringify(fields));
    }
  }
  assert.equal(w.count(), n, 'a refusal creates nothing');
  assert.deepEqual(w.row(item), before, 'and changes nothing');
  for (const code of ['VST-M', 'VST-M26', 'VST-I', 'BEZUG']) assert.equal(w.update(item, { purchaseTaxCode: code }).ok, true, code);
  for (const number of ['4000', '1500', '1200']) assert.equal(w.update(item, { expenseAccountId: w.acc(number) }).ok, true, number);
});

test('only an introduced value is judged: an item whose account and code went out of use is still renamed', () => {
  const w = world();
  const values = { expenseAccountId: w.acc('4400'), purchaseTaxCode: 'VST-M26' };
  const item = id(w.create(values));
  w.store.db.prepare("UPDATE account SET archived = 1 WHERE workspace_id = ? AND number = '4400'").run(w.workspaceId);
  w.must('vat_code_deactivate', { code: 'VST-M26', idempotencyKey: w.key('off') });
  assert.equal(w.update(item, { name: 'Hobelbank gross', ...values }).ok, true, 'the form sends every loaded field');
  const variant = w.create({ variantOfId: item, name: 'Hobelbank links' });
  assert.deepEqual([variant.item.expenseAccountId, variant.item.purchaseTaxCode], [values.expenseAccountId, 'VST-M26'], 'a variant starts with its parent\'s');
  assert.equal(w.create({ variantOfId: item, name: 'Hobelbank rechts', expenseAccountId: null }).item.expenseAccountId, undefined, 'or with what the call says');
  assert.equal(w.create(values).error, 'account_archived', 'a new item is judged');
});

test('an account the stock valuation posts to is refused for a stock item once a run was posted', () => {
  const w = world();
  const stock = id(w.create({ trackStock: true }));
  const plain = id(w.create({ name: 'Leimpinsel' }));
  const inventory = w.acc('1200');
  assert.equal(w.update(stock, { expenseAccountId: inventory }).ok, true, 'before a valuation: the purchase capitalises the stock');
  w.must('update_item', { itemId: stock, patch: { expenseAccountId: null } });
  const cols = w.store.db.prepare('PRAGMA table_info(inventory_valuation_run)').all();
  const given = { id: 'run_1', workspace_id: w.workspaceId, status: 'posted', as_of: '2026-06-30', idempotency_key: 'run-1' };
  const need = cols.filter((c) => given[c.name] !== undefined || (c.notnull === 1 && c.dflt_value === null));
  w.store.db
    .prepare(`INSERT INTO inventory_valuation_run (${need.map((c) => c.name).join(', ')}) VALUES (${need.map(() => '?').join(', ')})`)
    .run(...need.map((c) => given[c.name] ?? (c.type === 'INTEGER' ? 0 : '2026-06-30')));
  assert.equal(w.update(stock, { expenseAccountId: inventory }).error, 'purchase_account_is_inventory');
  assert.equal(w.update(plain, { expenseAccountId: inventory }).ok, true, 'an item without stock may');
  assert.equal(w.update(plain, { trackStock: true }).error, 'purchase_account_is_inventory', 'and then not start to track stock');
  assert.equal(w.update(stock, { expenseAccountId: w.acc('4400') }).ok, true);
  const bulk = w.run('items_bulk_update', { itemIds: [stock, plain], set: { expenseAccountId: inventory }, dryRun: true });
  assert.equal(bulk.error, 'purchase_account_is_inventory');
  assert.deepEqual(bulk.itemIds, [stock]);
  w.store.db.prepare("UPDATE item SET item_sku = 'LAGER-1' WHERE id = ?").run(stock);
  w.store.db.prepare("UPDATE item SET item_sku = 'PINSEL-1' WHERE id = ?").run(plain);
  const file = w.must('items_import_preview', { csv: 'Artikelnummer;Aufwandkonto\nLAGER-1;1200\nPINSEL-1;1200\n', idempotencyKey: 'pv-stock' });
  assert.deepEqual(file.rows.map((r) => r.error ?? r.kind), ['purchase_account_is_inventory', 'unchanged'], 'the import too');
});

test('the bulk set takes both, meets the same checks, and its way back restores them', () => {
  const w = world();
  const a = id(w.create({ expenseAccountId: w.acc('4000'), purchaseTaxCode: 'VST-M' }));
  const b = id(w.create({ name: 'Schraubzwinge' }));
  const itemIds = [a, b];
  for (const [set, error] of [[{ expenseAccountId: w.acc('3200') }, 'invalid_purchase_account'], [{ purchaseTaxCode: 'UST81' }, 'tax_code_wrong_direction'], [{ purchaseTaxCode: 'NOPE' }, 'unknown_tax_code']]) {
    assert.equal(w.run('items_bulk_update', { itemIds, set, dryRun: true }).error, error);
  }
  const set = { expenseAccountId: w.acc('4400'), purchaseTaxCode: 'VST-M26' };
  const dry = w.must('items_bulk_update', { itemIds, set, dryRun: true });
  const act = w.must('items_bulk_update', { itemIds, set, digest: dry.digest, idempotencyKey: 'bulk' });
  assert.deepEqual(itemIds.map((i) => [w.row(i).expense_account_id, w.row(i).purchase_tax_code]), itemIds.map(() => [w.acc('4400'), 'VST-M26']));
  const back = w.must('items_bulk_update', { revertOf: act.actId, dryRun: true });
  w.must('items_bulk_update', { revertOf: act.actId, digest: back.digest, idempotencyKey: 'back' });
  assert.deepEqual(itemIds.map((i) => [w.row(i).expense_account_id, w.row(i).purchase_tax_code]), [[w.acc('4000'), 'VST-M'], [null, null]]);
});

test('the upsert and the import carry them; the import reads the account by its number and clears with #leer', () => {
  const w = world();
  const up = w.must('items_upsert', { items: [{ sku: 'HB-1', name: 'Hobelbank', defaultUnitPriceMinor: 98000, expenseAccountId: w.acc('4400'), purchaseTaxCode: 'VST-M' }, { sku: 'HB-2', name: 'Falsch', defaultUnitPriceMinor: 1, purchaseTaxCode: 'UST81' }], idempotencyKey: 'up' });
  assert.deepEqual(up.results.map((r) => r.error ?? 'ok'), ['ok', 'tax_code_wrong_direction']);
  assert.deepEqual(IMPORT_COLUMNS.slice(-2).map((c) => c.header), ['Aufwandkonto', 'MWST-Code Einkauf'], 'at the end, so a file with the older columns still fits');
  const csv = [
    'Artikelnummer;Bezeichnung;Verkaufspreis;Aufwandkonto;MWST-Code Einkauf',
    'HB-1;Hobelbank;980.00;#leer;VST-M26',
    'NEU-1;Zwinge;12.50;4000;VST-M',
    'NEU-2;Zwinge;12.50;3200;',
    'NEU-3;Zwinge;12.50;9998;',
    'NEU-4;Zwinge;12.50;;UST81',
    'NEU-5;Zwinge;12.50;;',
  ].join('\n');
  const preview = w.must('items_import_preview', { csv, idempotencyKey: 'pv' });
  assert.deepEqual(preview.rows.map((r) => r.error ?? r.kind), ['changed', 'new', 'invalid_purchase_account', 'unknown_account', 'tax_code_wrong_direction', 'new']);
  w.must('items_import_commit', { previewId: preview.previewId, idempotencyKey: 'cm' });
  const bySku = (sku) => w.store.db.prepare('SELECT expense_account_id AS a, purchase_tax_code AS c FROM item WHERE workspace_id = ? AND item_sku = ?').get(w.workspaceId, sku);
  assert.deepEqual({ ...bySku('HB-1') }, { a: null, c: 'VST-M26' });
  assert.deepEqual({ ...bySku('NEU-1') }, { a: w.acc('4000'), c: 'VST-M' });
  assert.deepEqual({ ...bySku('NEU-5') }, { a: null, c: null });
});

test('REST answers what the verb answers, a replayed create makes one item, and another book\'s account is unknown', () => {
  const w = world();
  const rest = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.ctx, actor: 'studio' }).body;
  const input = { name: 'Raubank', defaultUnitPriceMinor: 21000, expenseAccountId: w.acc('4400'), purchaseTaxCode: 'VST-M', idempotencyKey: 'rest-1' };
  const made = rest('create_item', input);
  assert.deepEqual(rest('create_item', input), made);
  assert.deepEqual([made.item.expenseAccountId, made.item.purchaseTaxCode, w.count()], [w.acc('4400'), 'VST-M', 1]);
  const other = book({ name: 'Zweite Firma AG', store: w.store, ids: w.ids });
  const theirs = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '4400'").get(other.workspaceId).id;
  assert.equal(w.update(made.item.id, { expenseAccountId: theirs }).reason, 'unknown');
  assert.equal(other.run('update_item', { itemId: made.item.id, patch: { purchaseTaxCode: null } }).error, 'not_found');
  assert.equal(w.row(made.item.id).purchase_tax_code, 'VST-M');
});
