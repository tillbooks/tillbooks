// @ts-nocheck
/**
 * D04.1 (spec §7.1): `price_explain` moves no price. Random synthetic books (customer, segment and warehouse lists,
 * price groups in percent, amount and price, units, breaks, first and last days, rows waiting for a second person,
 * sets, credit prices, two currencies) are asked several hundred questions, and some of the questions become a line of
 * a quote and of an order.
 *
 *  1. OLD AGAINST NEW. `price-explain-parity.fixture.json` holds what develop `afc30f8b5`, the build before this
 *     slice, answered to the same questions: price, currency, source, row or refusal, and the prices it wrote on the
 *     lines. This build must answer the same, to the Rappen. The file is written by running this file on that build:
 *     `PARITY_OUT=<file> node --test test/sales/price-explain-parity.test.mjs`.
 *     It holds no amount, only fingerprints of the answers: hundreds of random amounts sooner or later equal one in
 *     somebody's real papers, and the private-data scan is right to stop on that. Per book one SHA-256 over the exact
 *     JSON of all its answers, and one of twelve characters per answer, which names the questions that differ. Both are
 *     written in the letters a to p, so no digits in the file can look like an amount.
 *  2. THE STEPS TELL THE SAME PRICE. The last step is the price, every effect is the difference of two prices of one
 *     unit, a refusal of the resolver is the refusal of the answer.
 *  3. A REASON IS A FACT of the row as it is stored, beside the question asked: its break above the quantity, its first
 *     day after the day, its last day before it, its unit another one, worked out here from the table on its own.
 *  4. NOBODY ELSE'S PRICE. Every list an answer names reaches the customer who asked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { book } from './so-w0-support.mjs';

const FIXTURE = fileURLToPath(new URL('./price-explain-parity.fixture.json', import.meta.url));
const BOOKS = 12;
const QUESTIONS = 60;
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };
const DAYS = ['2025-12-31', '2026-01-01', '2026-03-15', '2026-07-16', '2026-12-31', '2027-02-01'];
const pick = (r, list) => list[r(list.length)];

function world(seed) {
  const r = rng(seed * 7919 + 17);
  const w = book({ name: 'Muster Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const units = seed % 3 !== 0;
  if (units) set('items.units', 'on');
  if (seed % 2 === 0) set('items.price.segment_order', 'lowest_price');
  if (seed % 2 === 1) set('items.price.credit', 'own');
  set('items.price.site_scope', 'on');
  set('items.price.kit_mode', ['own', 'sum', 'sum_discounted'][seed % 3]);

  const items = Array.from({ length: 14 }, (_, i) => {
    const id = w.must('create_item', {
      name: `Artikel ${i}`, sku: `PX-${i}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 12 * (1 + r(3000)), currency: r(12) === 0 ? 'EUR' : 'CHF',
      defaultTaxCode: 'UST81', idempotencyKey: `i${i}`,
    }).item.id;
    if (units && r(3) > 0) {
      w.must('item_unit_set', { itemId: id, unit: 'Karton', num: pick(r, [12, 6, 5]), den: 1, idempotencyKey: `u${i}` });
      if (r(3) === 0) w.run('update_item', { itemId: id, patch: { unitPrice: 'Karton' } });
    }
    w.run('update_item', { itemId: id, patch: { ...(r(2) === 0 ? { priceGroup: pick(r, ['G1', 'G2']) } : {}), ...(r(3) === 0 ? { creditPriceMinor: 12 * (1 + r(2000)) } : {}) } });
    return id;
  });
  for (let k = 0; k < 2; k += 1) {
    const kit = w.must('create_item', { name: `Set ${k}`, sku: `PS-${k}`, defaultUnitPriceMinor: 5000 + r(9000), defaultTaxCode: 'UST81', idempotencyKey: `k${k}` }).item.id;
    w.run('item_components_set', { itemId: kit, components: [{ itemId: items[k], quantityMilli: 1000 * (1 + r(3)) }, { itemId: items[k + 4], quantityMilli: 1000 + 500 * r(3) }], idempotencyKey: `kc${k}` });
    w.run('update_item', { itemId: kit, patch: { kitDiscountBp: pick(r, [500, 1000, 1250]) } });
    items.push(kit);
  }
  const segments = [['Gastro'], ['Handwerk', 'Gastro'], ['Gastro', 'Handwerk', 'Schule'], [], ['Schule']];
  const people = segments.map((s, i) => w.must('create_contact', { name: `Kundschaft ${i}`, partyRole: 'customer', segments: s, idempotencyKey: `c${i}` }).contact.id);
  const warehouse = w.must('warehouse_create', { code: 'N', name: 'Nord', idempotencyKey: 'wh' });
  const warehouseId = warehouse.warehouse?.id ?? warehouse.id;
  const lists = [];
  const list = (name, scope) => lists.push({ ...scope, id: w.must('price_lists_upsert', { name, ...scope, idempotencyKey: `l${lists.length}` }).priceList.id });
  list('Eigene Null', { contactId: people[0] });
  list('Eigene Eins', { contactId: people[1] });
  for (const segment of ['Gastro', 'Handwerk', 'Schule']) list(segment, { segment });
  list('Lager Nord', { warehouseId });
  for (let k = 0; k < 90; k += 1) {
    if (k === 80) set('items.price.approval', 'by_other');
    const l = pick(r, lists);
    const from = pick(r, DAYS);
    const base = {
      priceListId: l.id, validFrom: from, idempotencyKey: `p${k}`,
      ...(r(4) === 0 ? { validTo: pick(r, DAYS.filter((d) => d >= from)) } : {}),
      ...(r(3) === 0 ? { minQtyMilli: 1000 * pick(r, [2, 5, 10]) } : {}),
      ...(units && r(4) === 0 ? { unit: 'Karton' } : {}),
    };
    if (r(3) === 0) {
      const rule = pick(r, [{ adjustBp: pick(r, [-1000, -750, 333]) }, { adjustMinor: 12 * (r(200) - 150) }, { priceMinor: 12 * (1 + r(2500)) }]);
      w.run('price_lists_set_group_price', { ...base, priceGroup: pick(r, ['G1', 'G2']), ...rule });
    } else w.run('price_lists_set_price', { ...base, itemId: pick(r, items), priceMinor: 12 * (1 + r(2500)), ...(r(15) === 0 ? { currency: 'EUR' } : {}) });
  }
  return { w, r, items, people, segments, lists, warehouseId, units };
}

function questions(b) {
  const { r, items, people, warehouseId, units } = b;
  return Array.from({ length: QUESTIONS }, () => ({
    itemId: pick(r, items),
    ...(r(6) > 0 ? { contactId: pick(r, people) } : {}),
    at: pick(r, DAYS),
    quantityMilli: 1000 * pick(r, [1, 1, 2, 4, 5, 10, 60]),
    ...(units && r(3) === 0 ? { unit: 'Karton' } : {}),
    ...(r(5) === 0 ? { warehouseId } : {}),
    ...(r(8) === 0 ? { forCredit: true } : {}),
  }));
}

/** SHA-256 over the exact JSON, its sixteen digits written as the letters a to p. */
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').replace(/./g, (c) => 'abcdefghijklmnop'[parseInt(c, 16)]);
const SHORT = 12;
const printed = (answers) => ({ book: fingerprint(answers), answers: answers.map((a) => fingerprint(a).slice(0, SHORT)).join('') });

/** The answers of a book that are not what the file says, each with its question (from 1) and what this build answers. */
function differences(now, before) {
  const is = printed(now);
  if (is.book === before.book) return [];
  const old = before.answers.match(new RegExp(`.{1,${SHORT}}`, 'g')) ?? [];
  let question = 0;
  const found = now.flatMap((answer, i) => {
    const line = answer.length === 4 && typeof answer[0] === 'string';
    if (!line) question += 1;
    return fingerprint(answer).slice(0, SHORT) === old[i] ? [] : [`question ${question}${line ? ' (as a line of a quote and an order)' : ''}: now ${JSON.stringify(answer)}`];
  });
  if (old.length !== now.length) found.push(`${now.length} answers, ${old.length} before`);
  return found.length > 0 ? found : ['the book differs and no single answer does'];
}

/** What a build answers and writes: only what an older build answers too. */
function run(seed, explain) {
  const b = world(seed);
  const { w } = b;
  const out = [];
  questions(b).forEach((q, i) => {
    const res = w.run('price_resolve', q);
    out.push(res.ok ? [res.priceMinor, res.currency, res.source, res.priceRowId ?? null] : [res.error]);
    explain?.question(b, q, res);
    if (i % 3 === 0 && q.contactId !== undefined && q.warehouseId === undefined && q.forCredit === undefined) {
      const line = { itemId: q.itemId, quantityMilli: q.quantityMilli, ...(q.unit !== undefined ? { unit: q.unit } : {}) };
      const quote = w.run('quotes_create', { contactId: q.contactId, lines: [{ ...line, ...(i % 2 === 0 ? { fillFromItem: true } : {}) }], idempotencyKey: `q${i}` });
      const order = w.run('sales_order_create', { contactId: q.contactId, orderDate: q.at, lines: [line], idempotencyKey: `o${i}` });
      const stored = w.store.db.prepare("SELECT (SELECT group_concat(unit_price_minor) FROM document_line) AS q, (SELECT group_concat(unit_price_rappen) FROM so_line) AS o").get();
      out.push([quote.ok ? 'quote' : quote.error, String(stored.q).split(',').pop(), order.ok ? 'order' : order.error, String(stored.o).split(',').pop()]);
      explain?.lines(b, q);
    }
  });
  return out;
}

if (typeof process.env.PARITY_OUT === 'string') {
  test('writes the answers of this build', () => {
    const books = Array.from({ length: BOOKS }, (_, i) => run(i + 1));
    writeFileSync(process.env.PARITY_OUT, `[\n${books.map((x) => JSON.stringify(printed(x))).join(',\n')}\n]\n`);
  });
} else {
  const before = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const seen = { asked: 0, priced: 0, lines: 0, kept: 0, facts: 0, sources: new Set(), kinds: new Set(), reasons: new Set(), states: new Set() };

  const explain = {
    question(b, q, res) {
      const { w } = b;
      const e = w.run('price_explain', q);
      seen.asked += 1;
      if (!res.ok) {
        assert.equal(e.ok, false, JSON.stringify(e));
        assert.equal(e.error, res.error);
        return;
      }
      assert.ok(e.ok, JSON.stringify(e));
      seen.priced += 1;
      assert.deepEqual([e.priceMinor, e.currency, e.source, e.day], [res.priceMinor, res.currency, res.source, q.at]);
      checkSteps(e);
      if (res.priceRowId !== undefined) assert.ok(e.steps.some((s) => s.priceRowId === res.priceRowId), 'the row that answered is a step');
      checkLists(b, q, e);
      seen.sources.add(e.source);
    },
    lines(b, q) {
      const { w } = b;
      for (const [table, price] of [['document_line', 'unit_price_minor'], ['so_line', 'unit_price_rappen']]) {
        const l = w.store.db.prepare(`SELECT id, item_id, ${price} AS price FROM ${table} ORDER BY rowid DESC LIMIT 1`).get();
        if (l === undefined) continue;
        // D04.2: the steps kept with the line first, then, without them, what today's prices say: the same way to the same price.
        const kept = w.must('price_explain', { lineId: l.id });
        w.store.db.prepare(`UPDATE ${table} SET price_trace_id = NULL WHERE id = ?`).run(l.id);
        const e = w.must('price_explain', { lineId: l.id });
        if (kept.from === 'stored') {
          seen.kept += 1;
          assert.deepEqual([kept.line.state, kept.priceMinor], ['priced', l.price]);
          checkSteps(kept);
          if (e.line.state === 'same') assert.deepEqual(kept.steps.map((s) => [s.kind, s.source, s.beforeMinor, s.afterMinor, s.perUnit, s.priceRowId]), e.steps.map((s) => [s.kind, s.source, s.beforeMinor, s.afterMinor, s.perUnit, s.priceRowId]));
        }
        seen.lines += 1;
        seen.states.add(e.line.state);
        assert.equal(e.line.unitPriceMinor, l.price);
        assert.ok(['same', 'not_priced'].includes(e.line.state), `${table} ${JSON.stringify(e.line)}`);
        if (e.line.state === 'same') {
          assert.equal(e.priceMinor, l.price);
          checkSteps(e);
        }
      }
    },
  };

  function checkSteps(e) {
    assert.ok(e.steps.length >= 1);
    assert.equal(e.steps.at(-1).afterMinor, e.priceMinor);
    e.steps.forEach((s, i) => {
      seen.kinds.add(s.kind);
      assert.equal(s.n, i + 1);
      const last = e.steps[i - 1];
      assert.equal(s.beforeMinor, last === undefined ? null : last.afterMinor);
      if (last !== undefined && last.perUnit === s.perUnit) assert.equal(s.effectMinor, s.afterMinor - last.afterMinor);
      else assert.equal(s.effectMinor, null);
      if (s.kind === 'amount') assert.equal(s.effectMinor, s.amountMinor);
      // A percent, worked out here on its own: exact, then rounded once, half up.
      if (s.kind === 'percent' && s.source !== 'item') assert.equal(s.afterMinor, Math.floor((s.beforeMinor * (10000 + s.bp) * 2 + 10000) / 20000));
      if (s.kind === 'unit') assert.equal(s.afterMinor * s.factor.den, s.beforeMinor * s.factor.num);
      assert.ok(s.words.de.length > 0 && s.words.en.length > 0);
    });
  }

  function checkLists(b, q, e) {
    const person = b.people.indexOf(q.contactId);
    const reached = new Set(b.lists.filter((l) =>
      (l.contactId !== undefined && l.contactId === q.contactId) ||
      (l.segment !== undefined && person >= 0 && b.segments[person].includes(l.segment)) ||
      (l.warehouseId !== undefined && l.warehouseId === q.warehouseId)).map((l) => l.id));
    for (const x of [...e.steps, ...e.notUsed]) if (x.priceListId !== undefined) assert.ok(reached.has(x.priceListId), JSON.stringify(x));
    for (const x of e.notUsed) {
      seen.reasons.add(x.reason);
      if (x.priceRowId !== undefined && !['more_specific', 'other_segment', 'return_price'].includes(x.reason)) {
        const db = b.w.store.db;
        const row = db.prepare(`SELECT * FROM ${x.viaGroup ? 'price_list_group_price' : 'price_list_item'} WHERE id = ?`).get(x.priceRowId);
        const item = db.prepare('SELECT unit FROM item WHERE id = ?').get(q.itemId);
        const held = (unit) => (unit === null || unit === undefined || unit === item.unit ? 1 : db.prepare('SELECT num FROM item_unit WHERE item_id = ? AND unit = ?').get(q.itemId, unit)?.num);
        const fact = {
          quantity: () => row.min_qty_milli * held(row.unit) > q.quantityMilli * held(q.unit),
          not_yet: () => row.valid_from > q.at && x.from === row.valid_from,
          ended: () => row.valid_to < q.at && x.until === row.valid_to,
          other_unit: () => row.unit !== null && row.unit !== (q.unit ?? item.unit),
          waiting: () => row.status === 'pending' && x.from === row.valid_from,
          item_before_group: () => x.viaGroup === true,
        }[x.reason];
        assert.ok(fact(), JSON.stringify([q, x, row]));
        assert.equal(x.priceMinor ?? null, row.price_minor);
        seen.facts += 1;
      }
      assert.ok(x.words.de.length > 0 && x.words.en.length > 0);
      assert.ok(!e.steps.some((s) => s.priceRowId !== undefined && s.priceRowId === x.priceRowId), 'a row that counts is not told as unused');
    }
  }

  test('several hundred random questions: the same price, currency, source, row and refusal as before, and the steps lead to it', () => {
    assert.equal(before.length, BOOKS);
    for (let i = 0; i < BOOKS; i += 1) assert.deepEqual(differences(run(i + 1, explain), before[i]), [], `book ${i + 1}: not the answers of the build before`);
    assert.ok(seen.asked >= 700 && seen.priced >= 500 && seen.lines >= 200 && seen.kept >= 150 && seen.facts >= 300, JSON.stringify([seen.asked, seen.priced, seen.lines, seen.kept, seen.facts]));
    assert.deepEqual([...seen.sources].sort(), ['base', 'contact', 'credit', 'segment', 'site']);
    assert.deepEqual([...seen.kinds].sort(), ['amount', 'percent', 'price', 'sum', 'unit']);
    for (const reason of ['more_specific', 'other_segment', 'return_price', 'item_before_group', 'quantity', 'other_unit', 'not_yet', 'ended', 'waiting', 'no_price']) assert.ok(seen.reasons.has(reason), reason);
  });

  test('mechanism: the comparison sees a price that moved by one Rappen, a row, a line and a missing answer, and names the question', () => {
    const now = run(1);
    assert.deepEqual(differences(now, before[0]), []);
    const changed = (at, change) => differences(now.map((x, i) => (i === at ? change([...x]) : x)), before[0]);
    const third = now.map((x, i) => [x, i]).filter(([x]) => typeof x[0] === 'number')[2][1];
    const asked = now.slice(0, third + 1).filter((x) => !(x.length === 4 && typeof x[0] === 'string')).length;
    const moved = changed(third, (x) => [x[0] + 1, ...x.slice(1)]);
    assert.equal(moved.length, 1);
    assert.ok(moved[0].startsWith(`question ${asked}: now [${now[third][0] + 1},`), moved[0]);
    assert.equal(changed(third, (x) => [...x.slice(0, 3), 'price_list_item_0']).length, 1);
    const line = now.findIndex((x) => x[0] === 'quote');
    assert.match(changed(line, (x) => [x[0], String(Number(x[1]) + 1), ...x.slice(2)])[0], /as a line of a quote/);
    assert.ok(differences(now.slice(0, -1), before[0]).some((d) => /answers, \d+ before/.test(d)));
  });

  test('the file holds fingerprints and not one digit', () => {
    assert.doesNotMatch(readFileSync(FIXTURE, 'utf8'), /\d/);
    for (const b of before) assert.match(b.book, /^[a-p]{64}$/);
  });
}
