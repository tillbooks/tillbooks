// @ts-nocheck
/**
 * D00 S4a x G1 (MWSTG Art. 19 para. 2, MI04 Ziff. 4.2.1.3): the 70 % test of a set weighs every component at its price
 * per STOCK unit. A price stated per box or pallet (`items.units` on) counted as the price of one piece, so honey at
 * 114.00 per box of 12 outweighed wine at 30.00 and the set went out at 2.6 % instead of 8.1 %.
 *
 * How the assertions bite: both orders of the rates; a share of exactly 70 % that only an exact fraction reaches, and
 * one Rappen beside it; quote, order and invoice with the posted VAT; units off reads the old answer. The read-only
 * check over issued documents finds the invoice issued on the old basis and writes nothing.
 *
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDocument, convertDocument, transitionDocument, getDocument, issueInvoice, createQuote, sendQuote, acceptQuote,
  createItem, updateItem, setItemComponents, checkSetLine,
} from '../../dist/core/sales/index.js';
import { itemUnitSet } from '../../dist/core/sales/itemUnits.js';
import { setVatDifferences } from '../../scripts/check-set-vat-basis.mjs';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book, accountId, setSetting, AT } from './line-fill-support.mjs';

const DAY = '2026-07-16';
const okR = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
let seq = 0;
const key = (k) => `svb-${k}-${(seq += 1)}`;

function unitBook() {
  const b = book();
  setSetting(b.ctx, 'items.units', 'on');
  return b;
}
function item(b, name, price, code, per) {
  const id = okR(createItem(b.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: code, kind: 'product', unit: 'piece', revenueAccountId: accountId(b.ctx, '3400'), idempotencyKey: key('i') })).item.id;
  if (per !== undefined) {
    okR(itemUnitSet(b.ctx, { itemId: id, unit: per[0], num: per[1], den: per[2] ?? 1, idempotencyKey: key('u') }));
    okR(updateItem(b.ctx, { itemId: id, patch: { unitPrice: per[0], defaultUnitPriceMinor: price } }));
  }
  return id;
}
const list = (...parts) => parts.map(([itemId, quantityMilli = 1000]) => ({ itemId, quantityMilli }));
const judge = (b, set, taxCode, components) => checkSetLine(b.ctx, { setItemId: set, taxCode, supplyDate: DAY, components });

/** Honey 114.00 per box of 12 at 2.6 % (9.50 a jar) and wine 30.00 at 8.1 %, the set at 39.50. */
function gift(b, code = 'UST81') {
  const honey = item(b, 'Honig', 11400, 'UST26', ['box', 12]);
  const wine = item(b, 'Wein', 3000, 'UST81');
  return { honey, wine, set: item(b, 'Geschenkset', 3950, code), components: list([honey], [wine]) };
}

test('honey per box of 12 and wine, one piece each: 8.1 % leads, 2.6 % is refused, whichever comes first', () => {
  const b = unitBook();
  const g = gift(b);
  for (const components of [g.components, [...g.components].reverse()]) {
    const right = okR(judge(b, g.set, 'UST81', components));
    assert.equal(right.basis.predominant, 'output:810');
    assert.equal(right.basis.totalMilli, 3950 * 1000, '9.50 + 30.00');
    assert.deepEqual(right.basis.shares, { 'output:260': 950000, 'output:810': 3000000 });
    const wrong = judge(b, g.set, 'UST26', components);
    assert.deepEqual([wrong.error, wrong.expected], ['set_vat_not_predominant', 'output:810']);
  }
  const shown = okR(judge(b, g.set, 'UST81', g.components)).basis.components[0];
  assert.deepEqual([shown.unitPriceMinor, shown.priceUnit, shown.priceUnitNum, shown.priceUnitDen, shown.amountMilli], [11400, 'box', 12, 1, 950000]);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
});

test('the mirror case: a normal-rate part per box and a reduced-rate part per piece leads at 2.6 %', () => {
  const b = unitBook();
  const candle = item(b, 'Kerze', 11400, 'UST81', ['box', 12]);
  const tea = item(b, 'Tee', 3000, 'UST26');
  const set = item(b, 'Teeset', 3950, 'UST26');
  for (const c of [list([candle], [tea]), list([tea], [candle])]) {
    assert.equal(okR(judge(b, set, 'UST26', c)).basis.predominant, 'output:260');
    assert.equal(judge(b, set, 'UST81', c).error, 'set_vat_not_predominant');
  }
});

test('three components, one per pallet of 1440, same rates summed; none reaching 70 % is refused', () => {
  const b = unitBook();
  const water = item(b, 'Mineral', 144000, 'UST26', ['pallet', 1440]); // 1.00 a bottle
  const wine = item(b, 'Wein', 3000, 'UST81');
  const glass = item(b, 'Glas', 6000, 'UST81', ['box', 6]); // 10.00 each
  const set = item(b, 'Apero', 4000, 'UST81');
  const r = okR(judge(b, set, 'UST81', list([water, 6000], [wine], [glass, 2000])));
  assert.deepEqual(r.basis.shares, { 'output:260': 600000, 'output:810': 5000000 });
  assert.equal(judge(b, set, 'UST81', list([water, 40000], [wine], [glass, 2000])).error, 'set_mixed_vat', '40.00 against 50.00');
});

test('exactly 70 % passes on the exact fraction, a Rappen less does not', () => {
  const b = unitBook();
  // 100.00 per box of 3 = 33.33.. a piece; 7 against 3 of the same price is exactly 70 %, and no Rappen price says so.
  const a = item(b, 'Teil A', 10000, 'UST81', ['box', 3]);
  const c = item(b, 'Teil B', 10000, 'UST26', ['box', 3]);
  const set = item(b, 'Grenzset', 30000, 'UST81');
  assert.equal(okR(judge(b, set, 'UST81', list([a, 7000], [c, 3000]))).basis.predominant, 'output:810');
  // Mixed denominators: 70.00 per box of 7 is 10.00, 90.00 per box of 21 is 4.2857..: 10 : 4.2857.. is exactly 70 : 30.
  const d = item(b, 'Teil C', 7000, 'UST81', ['box', 7]);
  const e = item(b, 'Teil D', 9000, 'UST26', ['box', 21]);
  assert.equal(okR(judge(b, set, 'UST81', list([d], [e]))).basis.predominant, 'output:810');
  okR(updateItem(b.ctx, { itemId: e, patch: { unitPrice: 'box', defaultUnitPriceMinor: 9001 } }));
  assert.equal(judge(b, set, 'UST81', list([d], [e])).error, 'set_mixed_vat');
  // A unit smaller than the stock unit: 1.00 per 1/10 piece is 10.00 a piece.
  const f = item(b, 'Teil E', 100, 'UST81', ['tenth', 1, 10]);
  assert.equal(okR(judge(b, set, 'UST81', list([f]))).basis.totalMilli, 1000 * 1000);
});

test('a zero price per box weighs nothing; only zero prices are refused', () => {
  const b = unitBook();
  const free = item(b, 'Muster', 0, 'UST26', ['box', 12]);
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Probe', 3000, 'UST81');
  assert.equal(okR(judge(b, set, 'UST81', list([free], [wine]))).basis.predominant, 'output:810');
  assert.equal(judge(b, set, 'UST81', list([free])).error, 'set_zero_total');
});

test('a price unit without a factor is refused with the article and the way, and writes nothing', () => {
  const b = unitBook();
  const g = gift(b);
  b.store.db.prepare('DELETE FROM item_unit WHERE workspace_id = ? AND item_id = ?').run(b.ctx.workspaceId, g.honey);
  const r = setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') });
  assert.deepEqual([r.error, r.name, r.unit, r.stockUnit], ['set_component_price_unit', 'Honig', 'box', 'piece']);
  assert.match(r.reason, /Honig.*box.*item_unit_set/);
  assert.equal(b.store.db.prepare('SELECT COUNT(*) AS n FROM item_component').get().n, 0);
});

test('items.units off: the stored number is the price of a piece, as before', () => {
  const b = unitBook();
  const g = gift(b);
  setSetting(b.ctx, 'items.units', 'off');
  const r = okR(judge(b, g.set, 'UST26', g.components));
  assert.deepEqual([r.basis.totalMilli, 'priceUnit' in r.basis.components[0]], [14400 * 1000, false]);
});

test('quote, order and invoice with the set: only 8.1 % is issued, 39.50 net with 3.20 VAT', () => {
  const b = unitBook();
  const g = gift(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const vatOf = (id) => okR(getDocument(b.ctx, { documentId: id })).document.taxMinor;
  const line = [{ itemId: g.set, fillFromItem: true }];
  const q = okR(createQuote(b.ctx, { contactId: b.plain, lines: line, idempotencyKey: key('q') })).document.id;
  okR(sendQuote(b.ctx, { quoteId: q, idempotencyKey: key('qs') }));
  okR(acceptQuote(b.ctx, { quoteId: q, actor: 'user_1', idempotencyKey: key('qa') }));
  const order = okR(convertDocument(b.ctx, { documentId: q, toType: 'order', idempotencyKey: key('qo') })).document.id;
  for (const to of ['issued', 'sent', 'confirmed']) okR(transitionDocument(b.ctx, { documentId: order, to, idempotencyKey: key('oc') }));
  const fromOrder = okR(convertDocument(b.ctx, { documentId: order, toType: 'invoice', idempotencyKey: key('oi') })).document.id;
  const direct = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: line })).document.id;
  for (const id of [fromOrder, direct]) {
    okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
    assert.equal(vatOf(id), 320);
  }
  const wrong = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, description: 'Set', unitPriceMinor: 3950, taxCode: 'UST26' }] })).document.id;
  assert.equal(issueInvoice(b.ctx, { invoiceId: wrong, idempotencyKey: key('iss') }).error, 'set_vat_not_predominant');
});

test('the read-only check names the invoice and the quote issued on the old basis, and writes nothing', () => {
  const b = unitBook();
  const g = gift(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const issue = (id) => okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
  const right = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] })).document.id;
  issue(right);
  assert.deepEqual(setVatDifferences(b.store.db), { checked: 1, found: [], unclear: [] }, 'an invoice of the repaired test is not named');
  // The old engine's record: honey counted at 114.00 without a unit, 2.6 % leading.
  const old = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] })).document.id;
  issue(old);
  const read = () => b.store.db.prepare('SELECT set_basis FROM document_line WHERE document_id = ?').get(old).set_basis;
  const basis = JSON.parse(read());
  for (const f of ['priceUnit', 'priceUnitNum', 'priceUnitDen']) delete basis.components[0][f];
  Object.assign(basis, { version: 1, predominant: 'output:260', lineTaxCode: 'UST26', lineTreatment: 'output:260' });
  b.store.db.prepare('UPDATE document_line SET set_basis = ? WHERE document_id = ?').run(JSON.stringify(basis), old);
  const q = okR(createQuote(b.ctx, { contactId: b.plain, lines: [{ itemId: g.set, description: 'Set', unitPriceMinor: 3950, taxCode: 'UST26' }], idempotencyKey: key('q') })).document.id;
  okR(sendQuote(b.ctx, { quoteId: q, idempotencyKey: key('qs') }));
  const changes = b.store.db.prepare('SELECT total_changes() AS n');
  const before = changes.get().n;
  const r = setVatDifferences(b.store.db);
  assert.equal(changes.get().n, before);
  assert.equal(r.checked, 3);
  assert.deepEqual(new Map(r.found.map((f) => [f.documentId, [f.source, f.before, f.now]])), new Map([[old, ['recorded', 'output:260', 'output:810']], [q, ['today', 'output:260', 'output:810']]]));
  setSetting(b.ctx, 'items.units', 'off');
  assert.deepEqual(setVatDifferences(b.store.db).found.map((f) => [f.documentId, f.unitsOnToday]), [[old, false]], 'a recorded basis is still named after units went off');
});

/** A set issued before the repair: the basis as the old build wrote it, version 1 and no unit beside the price. */
function issuedBefore(b, g) {
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
  const at = b.store.db.prepare('SELECT set_basis AS s FROM document_line WHERE document_id = ?');
  const basis = JSON.parse(at.get(id).s);
  assert.equal(basis.version, 2, 'the repaired test signs its basis');
  for (const c of basis.components) for (const f of ['priceUnit', 'priceUnitNum', 'priceUnitDen']) delete c[f];
  Object.assign(basis, { version: 1, predominant: 'output:260', lineTreatment: 'output:260' });
  b.store.db.prepare('UPDATE document_line SET set_basis = ? WHERE document_id = ?').run(JSON.stringify(basis), id);
  return id;
}

test('V2: a basis of the repaired test says version 2, and the check skips it whatever the item becomes', () => {
  const b = unitBook();
  const honey = item(b, 'Honig', 950, 'UST26');
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Honigset', 10000, 'UST26');
  okR(setItemComponents(b.ctx, { itemId: set, components: list([honey, 8000], [wine]), idempotencyKey: key('s') }));
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: set, fillFromItem: true }] })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
  okR(itemUnitSet(b.ctx, { itemId: honey, unit: 'box', num: 12, den: 1, idempotencyKey: key('u') }));
  okR(updateItem(b.ctx, { itemId: honey, patch: { unitPrice: 'box', defaultUnitPriceMinor: 11400 } }));
  assert.deepEqual(setVatDifferences(b.store.db), { checked: 1, found: [], unclear: [] });
});

test('V1: an old invoice whose article was corrected since is not clear, with what was counted and what holds today', () => {
  const b = unitBook();
  const g = gift(b);
  const id = issuedBefore(b, g);
  assert.deepEqual(setVatDifferences(b.store.db).found.map((f) => f.documentId), [id], 'before anybody corrects the article it is named');
  okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: null, defaultUnitPriceMinor: 950 } }));
  for (const units of ['on', 'off']) {
    setSetting(b.ctx, 'items.units', units);
    const r = setVatDifferences(b.store.db);
    assert.deepEqual([r.found, r.unclear.map((u) => [u.documentId, u.why, u.article, u.priceThenMinor, u.priceTodayMinor, u.unit])], [[], [[id, 'price_changed', 'Honig', 11400, 950, 'piece']]]);
  }
});

test('V1: another price per box, and another factor, are not clear either; the price of a set of one rate never matters', () => {
  const b = unitBook();
  const g = gift(b);
  issuedBefore(b, g);
  okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: 'box', defaultUnitPriceMinor: 12000 } }));
  assert.deepEqual(setVatDifferences(b.store.db).unclear.map((u) => [u.why, u.unit]), [['price_changed', 'box']]);
  okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: 'box', defaultUnitPriceMinor: 11400 } }));
  okR(itemUnitSet(b.ctx, { itemId: g.honey, unit: 'box', num: 1, den: 1, reason: 'neue Packung', idempotencyKey: key('u') }));
  assert.deepEqual(setVatDifferences(b.store.db).unclear.map((u) => [u.why, u.unit]), [['factor_changed', 'box']]);

  const same = unitBook();
  const jam = item(same, 'Konfi', 6000, 'UST26', ['box', 6]);
  const tea = item(same, 'Tee', 800, 'UST26');
  issuedBefore(same, { set: item(same, 'Zmorge', 1800, 'UST26'), components: list([jam], [tea]) });
  okR(updateItem(same.ctx, { itemId: jam, patch: { unitPrice: null, defaultUnitPriceMinor: 1000 } }));
  assert.deepEqual(setVatDifferences(same.store.db), { checked: 1, found: [], unclear: [] }, 'one rate leads at any weight');
});

test('V1: a book that never had units is not asked about a changed price', () => {
  const b = book();
  const honey = item(b, 'Honig', 950, 'UST26');
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Honigset', 10000, 'UST26');
  issuedBefore(b, { set, components: list([honey, 8000], [wine]) });
  okR(updateItem(b.ctx, { itemId: honey, patch: { defaultUnitPriceMinor: 990 } }));
  assert.deepEqual(setVatDifferences(b.store.db), { checked: 1, found: [], unclear: [] });
});

test('V5: the check leaves the folder of a closed book as it was, reads a WAL that was left behind, and says what it could not tell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'set-vat-check-'));
  try {
    const path = join(dir, 'book.db');
    const store = new SqliteStore({ location: path, clock: { now: () => AT } });
    const b = book({ store });
    setSetting(b.ctx, 'items.units', 'on');
    const g = gift(b);
    issuedBefore(b, g);
    const shot = (d) => readdirSync(d).sort().filter((f) => f !== 'left').map((f) => [f, f.endsWith('-shm') ? '' : createHash('sha256').update(readFileSync(join(d, f))).digest('hex')]);
    const run = (p) => spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/check-set-vat-basis.mjs', import.meta.url)), p], { encoding: 'utf8' });

    // A copy of the book and its WAL without the -shm: what the last program wrote sits in the WAL alone.
    const left = join(dir, 'left');
    mkdirSync(left);
    copyFileSync(path, join(left, 'book.db'));
    copyFileSync(`${path}-wal`, join(left, 'book.db-wal'));
    assert.ok(readFileSync(join(left, 'book.db-wal')).length > 0);
    const leftBefore = shot(left);
    const inWal = run(join(left, 'book.db'));
    assert.deepEqual([inWal.status, shot(left)], [1, leftBefore], inWal.stderr);
    assert.match(inWal.stdout, /Judged differently now: 1\. Not clear: 0/);

    // In use elsewhere: read in place, the change made last is seen.
    okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: null, defaultUnitPriceMinor: 950 } }));
    const live = shot(dir);
    const inUse = run(path);
    assert.deepEqual([inUse.status, shot(dir)], [1, live], inUse.stderr);
    assert.match(inUse.stdout, /Judged differently now: 0\. Not clear: 1/);
    assert.match(inUse.stdout, /"Honig" counted at 114\.00.*9\.50 per piece today/);

    store.db.close();
    const closed = shot(dir);
    assert.deepEqual(closed.map(([f]) => f), ['book.db'], 'the book is closed');
    assert.equal(run(path).status, 1);
    assert.deepEqual(shot(dir), closed, 'no -wal and no -shm beside it, and the same bytes');
    assert.equal(run(join(dir, 'none.db')).status, 2);
    assert.equal(existsSync(join(dir, 'none.db')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
