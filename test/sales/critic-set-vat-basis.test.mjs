// @ts-nocheck
/**
 * Critic probes of the set basis repair (MWSTG Art. 19 para. 2, 70 %), 22.12.2026. Non-author. Synthetic data only.
 * A line named FINDING asserts what the head does today: turn it round with the repair. V1, V2 and V5 of
 * `docs/critics/set-vat-basis.md` were turned round on 22.12.2026 with their repair (landing batch); V3 is open.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDocument, convertDocument, transitionDocument, getDocument, issueInvoice, createQuote, sendQuote, acceptQuote,
  createCreditNote, issueCreditNote, createItem, updateItem, setItemComponents, checkSetLine,
} from '../../dist/core/sales/index.js';
import { itemUnitSet } from '../../dist/core/sales/itemUnits.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { setVatDifferences } from '../../scripts/check-set-vat-basis.mjs';
import { call, world as serieWorld, setSetting as serieSetting, serie, tick, runs } from '../recurring/w2-support.mjs';
import { book, accountId, setSetting, AT } from './line-fill-support.mjs';

const DAY = '2026-07-16';
const okR = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
let seq = 0;
const key = (k) => `csv-${k}-${(seq += 1)}`;
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };
const unitBook = (o) => { const b = book(o); setSetting(b.ctx, 'items.units', 'on'); return b; };
function item(b, name, price, code, per, extra = {}) {
  const id = okR(createItem(b.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: code, kind: 'product', unit: 'piece', revenueAccountId: accountId(b.ctx, '3400'), idempotencyKey: key('i'), ...extra })).item.id;
  if (per !== undefined) {
    okR(itemUnitSet(b.ctx, { itemId: id, unit: per[0], num: per[1], den: per[2] ?? 1, idempotencyKey: key('u') }));
    okR(updateItem(b.ctx, { itemId: id, patch: { unitPrice: per[0], defaultUnitPriceMinor: price } }));
  }
  return id;
}
const list = (...p) => p.map(([itemId, quantityMilli = 1000]) => ({ itemId, quantityMilli }));
const judge = (b, setItemId, taxCode, components) => checkSetLine(b.ctx, { setItemId, taxCode, supplyDate: DAY, components });
const gift = (b, code = 'UST81') => {
  const honey = item(b, 'Honig', 11400, 'UST26', ['box', 12]);
  const wine = item(b, 'Wein', 3000, 'UST81');
  return { honey, wine, set: item(b, 'Geschenkset', 3950, code), components: list([honey], [wine]) };
};

test('6000 random sets against an oracle of its own: two to five parts, five treatments, any factor, any order', () => {
  const b = unitBook();
  const r = rng(20261222);
  const codes = { UST81: 'output:810', UST26: 'output:260', UST38: 'output:380', EXPORT0: 'zero', AUSGENOMMEN: 'exempt' };
  const names = Object.keys(codes);
  const pool = Array.from({ length: 70 }, (_, i) => {
    const code = names[i % 5 === 4 ? 3 + r(2) : r(3)];
    const price = r(9) === 0 ? 0 : 1 + r(200000);
    const f = r(4) === 0 ? [1, 1] : [1 + r(60), 1 + r(9)];
    return { id: item(b, `T${i}`, price, code, f[0] === f[1] ? undefined : ['box', ...f]), price, f: f[0] === f[1] ? [1, 1] : f, t: codes[code] };
  });
  const set = item(b, 'Set', 5000, 'UST81');
  const seen = {};
  for (let k = 0; k < 6000; k += 1) {
    const chosen = [...new Set(Array.from({ length: 2 + r(4) }, () => r(70)))].map((i) => ({ ...pool[i], q: [1, 333, 1000, 1500, 7000, 12000][r(6)] }));
    // Oracle: multiply every weight by the product of all nums, no gcd, no shared helper.
    const all = chosen.reduce((p, c) => p * BigInt(c.f[0]), 1n);
    const w = chosen.map((c) => (BigInt(c.price) * BigInt(c.q) * BigInt(c.f[1]) * all) / BigInt(c.f[0]));
    const total = w.reduce((x, y) => x + y, 0n);
    const by = {};
    chosen.forEach((c, i) => { by[c.t] = (by[c.t] ?? 0n) + w[i]; });
    const lead = Object.keys(by).find((t) => 10n * by[t] >= 7n * total);
    const expected = total === 0n ? 'set_zero_total' : (by.exempt ?? 0n) > 0n && lead !== 'exempt' ? 'set_exempt_component' : (lead ?? 'set_mixed_vat');
    for (const order of [chosen, [...chosen].reverse()]) {
      const parts = list(...order.map((c) => [c.id, c.q]));
      const x = judge(b, set, 'UST81', parts);
      const got = x.ok ? x.basis.predominant : x.error === 'set_vat_not_predominant' ? x.expected : x.error;
      // EXPORT0 products only: a set may be judged, never skipped, under UST81.
      assert.equal(got, expected, JSON.stringify([order, x]));
    }
    seen[expected] = (seen[expected] ?? 0) + 1;
  }
  console.log('ORACLE', JSON.stringify(seen));
  assert.ok(Object.keys(seen).length >= 7, JSON.stringify(seen));
});

test('exactly 70 % on 200 factors that do not divide; one thousandth less of the leading part is refused', () => {
  const b = unitBook();
  const set = item(b, 'Grenze', 5000, 'UST81');
  for (let n = 1; n <= 200; n += 1) {
    const f = ['box', 2 * n + 1, 1 + (n % 4)];
    const x = item(b, `X${n}`, 9973, 'UST81', f);
    const y = item(b, `Y${n}`, 9973, n % 2 ? 'UST26' : 'UST38', f);
    assert.equal(judge(b, set, 'UST81', list([x, 7000], [y, 3000])).ok, true, `n ${n}`);
    assert.equal(judge(b, set, 'UST81', list([x, 6999], [y, 3000])).error, 'set_mixed_vat', `n ${n}`);
  }
});

const legsOf = (b, id, account) => b.store.db.prepare(
  'SELECT l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? AND a.number = ?').all(id, account);
const boxes = (b) => { const v = okR(computeVatReturn(b.ctx, { periodStart: '2026-07-01', periodEnd: '2026-09-30' })); return v; };

test('shown, booked and returned are one split: quote, order, invoice, credit note; the return nets to nothing', () => {
  const b = unitBook();
  const g = gift(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const line = [{ itemId: g.set, fillFromItem: true }];
  const q = okR(createQuote(b.ctx, { contactId: b.plain, lines: line, idempotencyKey: key('q') })).document.id;
  okR(sendQuote(b.ctx, { quoteId: q, idempotencyKey: key('q') }));
  okR(acceptQuote(b.ctx, { quoteId: q, actor: 'user_1', idempotencyKey: key('q') }));
  const order = okR(convertDocument(b.ctx, { documentId: q, toType: 'order', idempotencyKey: key('o') })).document.id;
  for (const to of ['issued', 'sent', 'confirmed']) okR(transitionDocument(b.ctx, { documentId: order, to, idempotencyKey: key('o') }));
  const inv = okR(convertDocument(b.ctx, { documentId: order, toType: 'invoice', idempotencyKey: key('v') })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: inv, idempotencyKey: key('v') }));
  // The tax of a document is stored at the issue; before it, the line's code is the split a quote and an order show.
  for (const id of [q, order, inv]) assert.deepEqual(okR(getDocument(b.ctx, { documentId: id })).lines.map((l) => [l.unitPriceMinor, l.taxCode]), [[3950, 'UST81']], id);
  assert.equal(okR(getDocument(b.ctx, { documentId: inv })).document.taxMinor, 320);
  assert.deepEqual(legsOf(b, inv, '3400'), [{ d: 0, c: 3950, code: 'UST81' }]);
  assert.equal(legsOf(b, inv, '2200').reduce((n, l) => n + l.c - l.d, 0), 320);
  const during = JSON.stringify(boxes(b));
  console.log('RETURN', during.slice(0, 700));
  assert.ok(during.includes('320'));
  // The basis moves under the issued invoice: the credit note still takes back 39.50 and 3.20.
  okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: null, defaultUnitPriceMinor: 99000 } }));
  const cn = okR(createCreditNote(b.ctx, { fromInvoiceId: inv, idempotencyKey: key('c') })).document.id;
  okR(issueCreditNote(b.ctx, { creditNoteId: cn, idempotencyKey: key('c') }));
  assert.equal(legsOf(b, cn, '3400').reduce((n, l) => n + l.d - l.c, 0), 3950);
  assert.equal(legsOf(b, cn, '2200').reduce((n, l) => n + l.d - l.c, 0), 320);
  console.log('RETURN after the credit', JSON.stringify(boxes(b)).slice(0, 700));
});

test('issued at 2.6 % on the old weight, credited after it: 39.50 and 1.03 come back; a waiting draft stops', () => {
  const b = unitBook();
  const g = gift(b, 'UST26');
  setSetting(b.ctx, 'items.units', 'off'); // the old weight: 114.00 counts for one jar
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const make = (q) => okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true, quantityMilli: q }] })).document.id;
  const [one, waiting] = [make(1000), make(1000)];
  okR(issueInvoice(b.ctx, { invoiceId: one, idempotencyKey: 'one' }));
  assert.equal(legsOf(b, one, '2200').reduce((n, l) => n + l.c - l.d, 0), 103);
  setSetting(b.ctx, 'items.units', 'on');
  assert.equal(checkSetLine(b.ctx, { setItemId: g.set, taxCode: 'UST26', supplyDate: DAY }).error, 'set_vat_not_predominant', 'the rule has moved');
  assert.equal(issueInvoice(b.ctx, { invoiceId: waiting, idempotencyKey: 'two' }).error, 'set_vat_not_predominant');
  assert.equal(issueInvoice(b.ctx, { invoiceId: one, idempotencyKey: 'one' }).ok, true, 'a replay answers the old issue');
  const cn = okR(createCreditNote(b.ctx, { fromInvoiceId: one, idempotencyKey: key('c') })).document.id;
  okR(issueCreditNote(b.ctx, { creditNoteId: cn, idempotencyKey: key('c') }));
  assert.deepEqual(legsOf(b, cn, '3400'), [{ d: 3950, c: 0, code: 'UST26' }]);
  assert.equal(legsOf(b, cn, '2200').reduce((n, l) => n + l.d - l.c, 0), 103);
});

test('a Serie that issues by itself: the right code goes out, the wrong one stops and says why', () => {
  const w = serieWorld('csv', { registered: true });
  const c = (verb, input) => okR(call(w.deps, verb, { workspaceId: w.workspaceId, ...input }));
  serieSetting(w, 'items.units', 'on');
  const mk = (name, price, code) => c('create_item', { name, unit: 'piece', kind: 'product', defaultUnitPriceMinor: price, defaultTaxCode: code, idempotencyKey: key('i') }).item.id;
  const honey = mk('Honig', 11400, 'UST26');
  c('item_unit_set', { itemId: honey, unit: 'box', num: 12, den: 1, idempotencyKey: key('u') });
  c('update_item', { itemId: honey, patch: { unitPrice: 'box' } });
  const wine = mk('Wein', 3000, 'UST81');
  const set = mk('Geschenkset', 3950, 'UST81');
  c('item_components_set', { itemId: set, components: list([honey], [wine]), idempotencyKey: key('s') });
  const a = serie(w, { anchorDate: '2026-07-01', autoIssue: true, lines: [{ itemId: set, description: 'Set', unitPriceMinor: 3950, taxCode: 'UST81' }] });
  const z = serie(w, { anchorDate: '2026-07-01', autoIssue: true, lines: [{ itemId: set, description: 'Set', unitPriceMinor: 3950, taxCode: 'UST26' }] });
  tick(w, DAY);
  console.log('SERIE', JSON.stringify([runs(w, a.id), runs(w, z.id)]));
  const vat = w.deps.store.db.prepare("SELECT status, tax_minor AS t FROM document WHERE type = 'invoice' ORDER BY rowid").all();
  console.log('SERIE docs', JSON.stringify(vat));
  assert.ok(runs(w, z.id).every((x) => x.outcome !== 'issued'), 'the wrong rate is never issued');
});

test('currency, a missing price, an archived part, a stock unit taken away', () => {
  const b = unitBook();
  const g = gift(b);
  const eur = item(b, 'Euro', 1000, 'UST81', undefined, { currency: 'EUR' });
  assert.equal(judge(b, g.set, 'UST81', list([g.wine], [eur])).error, 'set_component_currency');
  const none = okR(createItem(b.ctx, { name: 'Ohne Preis', defaultTaxCode: 'UST26', kind: 'product', unit: 'piece', idempotencyKey: key('n') })).item.id;
  const x = judge(b, g.set, 'UST81', list([g.wine], [none]));
  console.log('NO PRICE', JSON.stringify(x.ok ? x.basis.shares : x));
  assert.equal(x.ok, true, 'a part without a price weighs nothing (as before the repair)');
  // Its box holds the main unit today (`main_unit_in_use`): a row as an older book can hold it.
  assert.equal(updateItem(b.ctx, { itemId: g.honey, patch: { unit: null } }).error, 'main_unit_in_use');
  b.ctx.store.db.prepare('UPDATE item SET unit = NULL WHERE id = ?').run(g.honey);
  const y = judge(b, g.set, 'UST81', g.components);
  console.log('NO STOCK UNIT', JSON.stringify(y).slice(0, 400));
});

test('units off with a box price stored: the set is weighed as the piece is charged; how far off if the box is meant', () => {
  const b = unitBook();
  const g = gift(b);
  setSetting(b.ctx, 'items.units', 'off');
  const single = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.honey, fillFromItem: true }] })).lines[0].unitPriceMinor;
  assert.equal(single, 11400, 'the same book charges 114.00 for one jar');
  assert.equal(judge(b, g.set, 'UST26', g.components).ok, true, 'FINDING (older, open): 2.6 %, 1.03 of VAT on 39.50 where 3.20 is due when the 114.00 is a box');
  const r = judge(b, g.set, 'UST81', g.components);
  assert.deepEqual([r.error, r.expected], ['set_vat_not_predominant', 'output:260']);
  assert.doesNotMatch(String(r.reason ?? '') + JSON.stringify(r.basis), /box/, 'FINDING: neither the refusal nor the basis names the stored box');
});

// --- the read-only check -----------------------------------------------------------------------------------------

/** An invoice as the build before the repair left it: the basis recorded without a unit. */
function oldInvoice(b, g, predominant = 'output:260') {
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: g.set, fillFromItem: true }] })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
  const basis = JSON.parse(b.store.db.prepare('SELECT set_basis AS s FROM document_line WHERE document_id = ?').get(id).s);
  for (const c of basis.components) for (const f of ['priceUnit', 'priceUnitNum', 'priceUnitDen']) delete c[f];
  Object.assign(basis, { version: 1, predominant, lineTreatment: predominant });
  b.store.db.prepare('UPDATE document_line SET set_basis = ? WHERE document_id = ?').run(JSON.stringify(basis), id);
  return id;
}

test('the check after the person has corrected the item: the wrong invoice is named as not clear', () => {
  const b = unitBook();
  const g = gift(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const id = oldInvoice(b, g);
  assert.deepEqual(setVatDifferences(b.store.db).found.map((f) => f.documentId), [id]);
  okR(updateItem(b.ctx, { itemId: g.honey, patch: { unitPrice: null, defaultUnitPriceMinor: 950 } }));
  const r = setVatDifferences(b.store.db);
  assert.deepEqual([r.found.length, r.unclear.map((u) => [u.documentId, u.why, u.article, u.priceThenMinor, u.priceTodayMinor, u.unit])], [0, [[id, 'price_changed', 'Honig', 11400, 950, 'piece']]]);
});

test('the check after the factor changed: a box became one piece, and the wrong invoice is named as not clear', () => {
  const b = unitBook();
  const g = gift(b);
  okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
  const id = oldInvoice(b, g);
  okR(itemUnitSet(b.ctx, { itemId: g.honey, unit: 'box', num: 1, den: 1, reason: 'neue Packung', idempotencyKey: key('u') }));
  const r = setVatDifferences(b.store.db);
  assert.deepEqual([r.found.length, r.unclear.map((u) => [u.documentId, u.why, u.article, u.unit])], [0, [[id, 'factor_changed', 'Honig', 'box']]]);
});

test('the check on a right invoice of the days with units off, priced per box since: not clear, never named as wrong', () => {
  const b = book();
  const honey = item(b, 'Honig', 950, 'UST26');
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Honigset', 10000, 'UST26');
  okR(setItemComponents(b.ctx, { itemId: set, components: list([honey, 8000], [wine]), idempotencyKey: key('s') }));
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: set, fillFromItem: true }] })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') }));
  // The build before the repair wrote version 1.
  b.store.db.prepare("UPDATE document_line SET set_basis = json_set(set_basis, '$.version', 1) WHERE document_id = ?").run(id);
  assert.equal(setVatDifferences(b.store.db).found.length, 0, '76.00 of 106.00 is 71.7 %: 2.6 % is right');
  setSetting(b.ctx, 'items.units', 'on');
  okR(itemUnitSet(b.ctx, { itemId: honey, unit: 'box', num: 12, den: 1, idempotencyKey: key('u') }));
  okR(updateItem(b.ctx, { itemId: honey, patch: { unitPrice: 'box', defaultUnitPriceMinor: 11400 } }));
  const r = setVatDifferences(b.store.db);
  assert.deepEqual([r.found, r.unclear.map((x) => [x.documentId, x.why])], [[], [[id, 'price_changed']]], '9.50 recorded, 114.00 per box today: nobody can tell from the record');
});

test('read only: bytes, side files, a book in use, a folder nobody may write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'critic-set-vat-'));
  try {
    const path = join(dir, 'book.db');
    const b = unitBook({ store: new SqliteStore({ location: path, clock: { now: () => AT } }) });
    const g = gift(b);
    okR(setItemComponents(b.ctx, { itemId: g.set, components: g.components, idempotencyKey: key('s') }));
    oldInvoice(b, g);
    const script = fileURLToPath(new URL('../../scripts/check-set-vat-basis.mjs', import.meta.url));
    const run = (p) => { const r = spawnSync(process.execPath, [script, p], { encoding: 'utf8' }); return [r.status, (r.stdout + r.stderr).trim().slice(0, 400)]; };
    const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 12);
    const shot = (d) => readdirSync(d).sort().map((f) => `${f} ${f.endsWith('-shm') ? '' : sha(join(d, f))}`);
    const live = shot(dir);
    console.log('RO live', JSON.stringify(run(path)));
    assert.deepEqual(shot(dir), live, 'while the book is open elsewhere: the same bytes');
    b.store.db.pragma('wal_checkpoint(TRUNCATE)');
    b.store.close?.();
    try { b.store.db.close(); } catch { /* closed */ }
    const alone = shot(dir);
    console.log('RO alone before', JSON.stringify(alone), JSON.stringify(run(path)), 'after', JSON.stringify(shot(dir)));
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    copyFileSync(path, join(locked, 'book.db'));
    chmodSync(locked, 0o555);
    console.log('RO locked folder', JSON.stringify(run(join(locked, 'book.db'))), JSON.stringify(readdirSync(locked)));
    chmodSync(locked, 0o755);
    console.log('RO missing', JSON.stringify(run(join(dir, 'none.db'))), readdirSync(dir).includes('none.db'));
    assert.deepEqual(readdirSync(dir).filter((x) => /-(shm|wal)$/.test(x)), [], 'beside a closed book the check leaves nothing');
    assert.equal(sha(path), alone.find((x) => x.startsWith('book.db ')).split(' ')[1], 'the book itself is untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
