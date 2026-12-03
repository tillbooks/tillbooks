// D236 Einkauf, supplier slice: ek-price-import, the supplier price list import and export.
//
// Preview writes nothing; apply is refused while `purchasing.price_import` is off (zero rows); a file with a
// refused row applies nothing; a re-import of the same file adds nothing (idempotent by content) and an
// identical row inside a new file is skipped; the export reads back into the import as duplicates only.
// §H-TENANT: a supplier or item of another workspace is not found by name or id.
//
// SYNTHETIC BY CONSTRUCTION: every supplier, item and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { supplierPriceImport, supplierPriceExport } from '../../dist/core/purchase/supplierPriceIo.js';
import { resolveSupplierPrice } from '../../dist/core/purchase/supplierPrices.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const AT = '2026-06-15T08:00:00.000Z';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function world() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const mk = (name) => {
    const workspaceId = createWorkspace(deps, { name }).workspaceId;
    return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  };
  const ctx = mk('Muster Handel AG');
  const other = mk('Andere GmbH');
  const v = must(createContact(ctx, { partyRole: 'vendor', name: 'Alpha Werkzeug AG', idempotencyKey: 'v1' }), 'v').contact.id;
  const a = must(createItem(ctx, { name: 'Schraube M6', sku: 'SCH-6', defaultUnitPriceMinor: 90, idempotencyKey: 'i1' }), 'a').item.id;
  const b = must(createItem(ctx, { name: 'Mutter M6', defaultUnitPriceMinor: 40, idempotencyKey: 'i2' }), 'b').item.id;
  // The other workspace holds a same-named supplier and item: names must never cross the fence.
  must(createContact(other, { partyRole: 'vendor', name: 'Gamma Stahl AG', idempotencyKey: 'ov' }), 'ov');
  must(createItem(other, { name: 'Bolzen', idempotencyKey: 'oi' }), 'oi');
  return { ctx, other, store, v, a, b };
}

const rows = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM supplier_item_price').get().n;
let k = 0;
const on = (ctx) => must(settingsSet(ctx, { key: 'purchasing.price_import', value: 'on', idempotencyKey: `on-${(k += 1)}` }), 'on');

const LIST = 'Lieferant;Artikel;Lieferanten-Nr;Preis;Währung;Gültig ab;Lieferfrist\r\nAlpha Werkzeug AG;SCH-6;AL-6;1\'250,50;CHF;01.06.2026;5\r\nAlpha Werkzeug AG;Mutter M6;AL-7;0,45;CHF;2026-06-01;\r\n';

test('preview writes nothing and names every row; apply is refused while the setting is off', () => {
  const w = world();
  const p = must(supplierPriceImport(w.ctx, { csv: LIST }), 'preview');
  assert.equal(p.mode, 'preview');
  assert.deepEqual(p.counts, { rows: 2, new: 2, duplicate: 0, refused: 0 });
  assert.equal(p.rows[0].price.priceRappen, 125050, "the Swiss notation 1'250,50");
  assert.equal(p.rows[0].price.validFrom, '2026-06-01');
  assert.equal(rows(w), 0);
  const off = supplierPriceImport(w.ctx, { csv: LIST, mode: 'apply' });
  assert.equal(off.error, 'price_import_off');
  assert.equal(rows(w), 0, 'the refusal wrote nothing');
});

test('apply adds the rows; the same file again adds nothing (idempotent by content)', () => {
  const w = world();
  on(w.ctx);
  const first = must(supplierPriceImport(w.ctx, { csv: LIST, mode: 'apply', idempotencyKey: 'imp-1' }), 'apply');
  assert.equal(first.added, 2);
  assert.equal(rows(w), 2);
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v, itemId: w.a }).supplierSku, 'AL-6');
  const again = must(supplierPriceImport(w.ctx, { csv: LIST, mode: 'apply', idempotencyKey: 'imp-2' }), 'again, new key');
  assert.equal(again.alreadyImported, true);
  assert.equal(again.added, 0);
  assert.equal(rows(w), 2, 're-importing the same file added nothing');
  // The same rows in a DIFFERENT file (one more line) add only the new line.
  const more = must(supplierPriceImport(w.ctx, { csv: `${LIST}Alpha Werkzeug AG;SCH-6;AL-6;1300,00;CHF;01.07.2026;5\r\n`, mode: 'apply', idempotencyKey: 'imp-3' }), 'more');
  assert.equal(more.added, 1);
  assert.equal(more.duplicate, 2);
  assert.equal(rows(w), 3);
});

test('a file with one refused row applies nothing; a foreign supplier or item is not found', () => {
  const w = world();
  on(w.ctx);
  const bad = `${LIST}Gamma Stahl AG;SCH-6;;5,00;CHF;01.06.2026;\r\nAlpha Werkzeug AG;Bolzen;;5,00;CHF;01.06.2026;\r\nAlpha Werkzeug AG;SCH-6;;zwölf;CHF;01.06.2026;\r\n`;
  const p = must(supplierPriceImport(w.ctx, { csv: bad }), 'preview');
  assert.deepEqual(p.rows.filter((r) => r.status === 'refused').map((r) => r.field), ['supplier', 'item', 'price']);
  const r = supplierPriceImport(w.ctx, { csv: bad, mode: 'apply' });
  assert.equal(r.error, 'import_has_errors');
  assert.equal(rows(w), 0, 'all or none: zero rows');
  // A minimum quantity while price breaks are off is refused per row, with the setting named.
  const breaks = must(supplierPriceImport(w.ctx, { csv: 'Lieferant;Artikel;Preis;Ab Menge\r\nAlpha Werkzeug AG;SCH-6;1,00;100\r\n' }), 'breaks');
  assert.equal(breaks.rows[0].error, 'price_breaks_off');
});

test('the export reads back into the import as duplicates only', () => {
  const w = world();
  on(w.ctx);
  must(supplierPriceImport(w.ctx, { csv: LIST, mode: 'apply' }), 'apply');
  const ex = must(supplierPriceExport(w.ctx, {}), 'export');
  assert.equal(ex.rowCount, 2);
  assert.match(ex.csv, /^Lieferant;Artikel;Lieferanten-Nr;Preis/);
  assert.match(ex.csv, /1250,50/);
  const back = must(supplierPriceImport(w.ctx, { csv: ex.csv }), 'round trip preview');
  assert.deepEqual(back.counts, { rows: 2, new: 0, duplicate: 2, refused: 0 });
  // §H-TENANT: the other workspace exports nothing.
  assert.equal(must(supplierPriceExport(w.other, {}), 'other').rowCount, 0);
});
