// D236 Einkauf (ek-io-import, ek-price-import): the import header aliases are written once, with their umlauts,
// and both the file's header and the alias are folded (ä/ö/ü to ae/oe/ue) before they are compared. So a file
// from a tool or keyboard that cannot write umlauts still maps its columns, and a file that writes them maps too.
//
// This file spells the ASCII headers ON PURPOSE (it is the file such a tool writes); it is a NEGATIVE_ASSERTION
// entry of test/style/umlaut-transliteration.test.mjs for exactly that reason.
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
import { headerKey, parseCsvText, cell } from '../../dist/core/purchase/purchasingIo.js';
import { poImport } from '../../dist/core/purchase/poIo.js';
import { supplierPriceImport } from '../../dist/core/purchase/supplierPriceIo.js';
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
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Muster Handel AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  must(createContact(ctx, { partyRole: 'vendor', name: 'Alpha Werkzeug AG', idempotencyKey: 'v' }), 'v');
  must(createItem(ctx, { name: 'Schraube M6', sku: 'SCH-6', defaultUnitPriceMinor: 90, idempotencyKey: 'i' }), 'i');
  return { ctx };
}

test('headerKey folds case, space and the three umlauts, composed or decomposed', () => {
  assert.equal(headerKey('  Währung '), 'waehrung');
  assert.equal(headerKey('Waehrung'), 'waehrung');
  assert.equal(headerKey('GÜLTIG AB'), 'gueltig ab');
  assert.equal(headerKey('Gültig bis'), 'gueltig bis', 'a decomposed ü (u + U+0308) folds like the composed one');
  const parsed = parseCsvText('Waehrung;Gültig ab\r\nEUR;01.06.2026\r\n');
  assert.equal(cell(parsed.rows[0], ['währung']), 'EUR');
  assert.equal(cell(parsed.rows[0], ['gültig ab']), '01.06.2026');
});

for (const [label, header] of [['umlauts', 'Währung;Gültig ab;Gültig bis'], ['ASCII', 'Waehrung;Gueltig ab;Gueltig bis']]) {
  test(`ek-price-import: a ${label} header maps the currency and validity columns`, () => {
    const w = world();
    must(settingsSet(w.ctx, { key: 'purchasing.price_valid_to', value: 'on', idempotencyKey: 'vt' }), 'valid_to on');
    const csv = `Lieferant;Artikel;Preis;${header}\r\nAlpha Werkzeug AG;SCH-6;12,50;EUR;01.06.2026;31.12.2026\r\n`;
    const p = must(supplierPriceImport(w.ctx, { csv }), 'preview');
    assert.deepEqual(p.counts, { rows: 1, new: 1, duplicate: 0, refused: 0 });
    assert.equal(p.rows[0].price.currency, 'EUR', 'the currency column was read, not defaulted to CHF');
    assert.equal(p.rows[0].price.validFrom, '2026-06-01', 'the valid-from column was read, not defaulted to today');
    assert.equal(p.rows[0].price.validTo, '2026-12-31');
  });

  test(`ek-io-import: a ${label} currency header maps the order currency`, () => {
    const w = world();
    const cur = header.split(';')[0];
    const csv = `Bestellung;Lieferant;Artikel;Menge;Preis;${cur}\r\nA-1;Alpha Werkzeug AG;SCH-6;4;12,50;EUR\r\n`;
    const p = must(poImport(w.ctx, { csv }), 'preview');
    assert.deepEqual(p.counts, { orders: 1, refused: 0 });
    assert.equal(p.orders[0].currency, 'EUR');
  });
}

test('ek-io-import: a mapping target written with or without its umlaut lands on the same column', () => {
  const w = world();
  const csv = 'Bestellung;Lieferant;Artikel;Menge;Devise\r\nA-1;Alpha Werkzeug AG;SCH-6;4;EUR\r\n';
  for (const to of ['Währung', 'Waehrung']) {
    const p = must(poImport(w.ctx, { csv, mapping: { Devise: to } }), `mapped to ${to}`);
    assert.equal(p.orders[0].currency, 'EUR');
  }
});
