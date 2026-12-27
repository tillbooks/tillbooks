/**
 * Non-author critic of `docs/planning/design/stated-price-paper.md` (24.12.2026). Report: docs/planning/critics/stated-price-paper-critic.md.
 * His probes measured the engine before the paper was built; each is turned by the author to what is built now, with his numbers.
 * SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { convertedPrice } from '../../dist/core/purchase/linePrice.js';
import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const SELF = { priceStatement: { by: 'person' } };
const eur = (/** @type {any} */ s, rate = '0.948') => s.must('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf: '2026-07-10', source: 'manual' });
const learning = (/** @type {string} */ name) => world(name, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send', 'purchasing.price_units': true } });
const rows = (/** @type {any} */ s) => s.all('SELECT currency, price_rappen AS p, source FROM supplier_item_price WHERE item_id = ? AND supplier_contact_id = ? ORDER BY rowid', s.item, s.vendor).map((/** @type {any} */ r) => `${r.currency} ${r.p}${r.source === null ? '' : ` ${r.source}`}`);

/** A book that learned CHF 480.00 before a word was kept, as every book on develop with the setting on may have. */
function learnedBefore(/** @type {string} */ name) {
  const s = learning(name);
  s.deps.backupDir = mkdtempSync(join(tmpdir(), 'till-stp-'));
  s.must('po_send', { poId: s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }) });
  s.db.prepare("UPDATE supplier_item_price SET statement_id = NULL WHERE source = 'learned'").run();
  s.db.prepare('DELETE FROM po_price_statement').run();
  assert.deepEqual(rows(s), ['CHF 50000', 'CHF 48000 learned']);
  return s;
}

test('C-1: a book with a learned row from before is backed up, and no trigger guards the list', () => {
  const s = learnedBefore('backup');
  s.must('create_backup');
  assert.deepEqual(s.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('supplier_item_price', 'po_price_statement')"), []);
});

test('C-1: and its older backup is restored, learned row and all', () => {
  const s = learnedBefore('restore');
  const r = s.must('restore_backup', { source: s.must('create_backup').artifactRef, newWorkspaceName: 'Kopie zwei', confirmed: true, reason: 'Testfall' });
  assert.deepEqual(s.all("SELECT price_rappen AS p, statement_id AS w FROM supplier_item_price WHERE workspace_id = ? AND source = 'learned'", r.workspaceId), [{ p: 48_000, w: null }]);
});

test('C-2: two orders of one item, prepared and sent one after the other: the later price is his price', () => {
  const s = learning('two-orders');
  const one = s.draft({ qty: 1, unitPriceRappen: 48_000, ...SELF });
  const two = s.draft({ qty: 1, unitPriceRappen: 47_000, ...SELF });
  s.must('po_send', { poId: one });
  s.must('po_send', { poId: two });
  assert.deepEqual(rows(s), ['CHF 50000', 'CHF 48000 learned', 'CHF 47000 learned'], 'two words of one instant: the one stored later is the younger');
});

test('C-3: the cost of the item is signed in the order\'s own currency, and a mark on it is not stored', () => {
  const s = learning('item-cost');
  s.db.prepare('UPDATE item SET cost_price_minor = 41200 WHERE id = ?').run(s.item);
  const p = s.read('po_line_suggest', { supplierContactId: s.vendor2, itemId: s.item, currency: 'CHF', qty: 1 });
  assert.deepEqual([p.unitPriceMicro, p.priceSource], [412_000_000, 'item_cost']);
  const saved = s.must('po_upsert', { supplierContactId: s.vendor2, lines: [{ itemId: s.item, qty: 1, unitPriceMicro: p.unitPriceMicro, ...SELF, ...VAT }] });
  assert.deepEqual(saved.warnings.map((/** @type {any} */ w) => w.code), ['price_is_tills_own']);
  s.must('po_send', { poId: saved.poId });
  assert.deepEqual(s.all('SELECT price_rappen AS p FROM supplier_item_price WHERE supplier_contact_id = ?', s.vendor2), [], 'our own cost is not the price of a supplier who never named one');
});

test('C-2: his newer price in another currency is not beaten by an older word', () => {
  const s = learning('other-currency');
  eur(s);
  const poId = s.draft({ qty: 1, unitPriceRappen: 49_000, ...SELF }, { currency: 'EUR' });
  // An hour later, as on any clock that moves.
  s.deps.clock = { now: () => '2026-07-16T23:00:00.000Z' };
  s.addPrice({ priceRappen: 55_000, validFrom: '2026-07-16' });
  const sent = s.must('po_send', { poId });
  const p = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'CHF', qty: 1 });
  assert.deepEqual([rows(s), sent.learnedPricesSkipped.map((/** @type {any} */ x) => x.reason)], [['CHF 50000', 'CHF 55000'], ['list_is_newer']]);
  assert.equal(p.unitPriceMicro, 550_000_000, 'the next order in francs is proposed at his 550.00');
});

test('C-5: a price below 1.00 comes back from EUR in other words, and the word still fits', () => {
  const s = learning('small-price');
  eur(s);
  const poId = s.draft({ qty: 1000, unitPriceRappen: 50, ...SELF });
  s.must('po_upsert', { poId, currency: 'EUR' });
  s.must('po_upsert', { poId, currency: 'CHF' });
  const l = s.read('po_get', { poId }).lines[0];
  assert.deepEqual([l.unitPriceMicro, l.priceUnit, l.priceStatedBy.by], [5_000_000, 10, 'person'], 'stated 0.50 a piece, now 5.00 per 10');
});

test('C-3, the net and its holes: a Karton of 12 written as one of 24 is not recognised, which the paper says', () => {
  const ratio = { num: 1_000_000_000_000n, den: 948_000_000_000n };
  const at = (/** @type {number} */ rappen, factor = 1) => convertedPrice({ micro: rappen * 10_000, mainMilli: 1000 }, ratio, factor);
  const karton = at(50_000, 12);
  assert.notEqual(2 * karton.unitPriceMicro, at(50_000, 24).unitPriceMicro);
});
