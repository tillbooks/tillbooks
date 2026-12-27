// @ts-nocheck
/**
 * CRITIC PROBES (non-author) for claude/fix-item-prices-c, part S1: segment price lists. Synthetic data only.
 * `before` is measured without the new code's own switch: the customer's segments are emptied in the row, the price
 * asked, and the segments put back. A probe named "FINDING" asserts what the head does today, with the fault stated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';
import { stateKeyedDialCapabilities } from '../../dist/core/agent/dialMap.js';

const DAY = '2026-07-16';

function world(name) {
  const w = book(name ? { name } : {});
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const item = (label, minor, extra = {}) => {
    const r = createItem(w.ctx, { name: label, defaultUnitPriceMinor: minor, defaultTaxCode: 'UST81', idempotencyKey: w.key('it'), ...extra });
    assert.ok(r.ok, JSON.stringify(r));
    return r.item.id;
  };
  const list = (scope) => w.must('price_lists_upsert', { name: w.key('Liste'), ...scope, idempotencyKey: w.key('pl') }).priceList.id;
  const price = (priceListId, itemId, priceMinor, extra = {}) =>
    w.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('pp'), ...extra });
  const contact = (label, segments = []) => w.must('create_contact', { name: label, partyRole: 'customer', segments, idempotencyKey: w.key('ct') }).contact.id;
  const raw = (id, json) => w.store.db.prepare('UPDATE contact SET segments = ? WHERE id = ?').run(json, id);
  const ask = (contactId, itemId, at, quantityMilli = 1000) => {
    const r = w.run('price_resolve', { itemId, contactId, at, quantityMilli });
    return r.ok ? `${r.priceMinor} ${r.currency}` : r.error;
  };
  /** The price as if segments did not exist, by emptying them in the row. */
  const without = (contactId, itemId, at, q) => {
    const was = w.store.db.prepare('SELECT segments AS s FROM contact WHERE id = ?').get(contactId).s;
    raw(contactId, '[]');
    try {
      return ask(contactId, itemId, at, q);
    } finally {
      raw(contactId, was);
    }
  };
  const effects = (at = DAY, limit = 7) => {
    const out = [];
    let offset = 0;
    for (;;) {
      const e = w.must('price_lists_list', { segmentEffects: true, at, limit, offset }).segmentEffects;
      out.push(...e.changes);
      if (e.nextOffset === null) return out;
      offset = e.nextOffset;
    }
  };
  return { ...w, set, item, list, price, contact, raw, ask, without, effects };
}

function rng(seed) {
  let s = seed;
  return (n) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return (s >> 8) % n;
  };
}

for (const rule of ['contact_order', 'lowest_price']) {
  test(`segmentEffects = brute force of every customer and item on the day (${rule}, 8 random books)`, () => {
    let seen = 0;
    for (let seed = 1; seed <= 8; seed += 1) {
      const r = rng(seed * 7919);
      const w = world();
      w.set('items.price.segment_order', rule);
      const names = ['Gastro', 'Wiederverkäufer', 'VIP', 'Export', 'Verein'];
      const items = Array.from({ length: 7 }, (_, i) => w.item(`Artikel ${i}`, 1000 * (i + 1)));
      const breaks = [1000, 5000, 20000];
      for (const segment of names) {
        const pl = w.list({ segment });
        for (const it of items) {
          for (let k = r(3); k > 0; k -= 1) {
            const from = ['2025-01-01', '2026-03-01', '2026-10-01'][r(3)];
            const q = breaks[r(3)];
            w.price(pl, it, 700 + r(6) * 1000, { validFrom: from, ...(q > 1000 ? { minQtyMilli: q } : {}), ...(r(4) === 0 ? { currency: 'EUR' } : {}) });
          }
        }
      }
      const people = [];
      for (let i = 0; i < 12; i += 1) {
        const tags = Array.from({ length: r(4) }, () => names[r(5)]).map((t) => (r(3) === 0 ? t.toUpperCase() : t));
        const c = w.contact(`Kundin ${i}`, tags);
        people.push(c);
        if (r(4) === 0) w.price(w.list({ contactId: c }), items[r(7)], 555);
      }
      w.raw(people[0], '["Gastro",');
      w.raw(people[1], '["GASTRO","gastro"," Gastro ",7,null]');
      const brute = new Set();
      for (const c of people) for (const it of items) for (const q of breaks) if (w.ask(c, it, DAY, q) !== w.without(c, it, DAY, q)) brute.add(`${c}|${it}`);
      const told = new Set(w.effects().filter((e) => e.at === DAY).map((e) => `${e.contactId}|${e.itemId}`));
      assert.deepEqual([...told].sort(), [...brute].sort(), `seed ${seed}`);
      seen += brute.size;
    }
    assert.ok(seen > 60, `the books move prices (${seen})`);
  });
}

test('later days: walking every day of a year finds exactly the moves segmentEffects names, own lists and ends included (6 random books)', () => {
  let seen = 0;
  for (let seed = 1; seed <= 6; seed += 1) {
    const r = rng(seed * 104729);
    const w = world();
    const items = [w.item('A', 10000), w.item('B', 5000)];
    const span = () => {
      const from = 1 + r(11);
      const to = from + r(12 - from + 1);
      return { validFrom: `2026-${String(from).padStart(2, '0')}-01`, ...(r(3) > 0 ? { validTo: `2026-${String(to).padStart(2, '0')}-28` } : {}) };
    };
    const maybe = (pl, it) => w.run('price_lists_set_price', { priceListId: pl, itemId: it, priceMinor: 1000 * (1 + r(5)), ...span(), idempotencyKey: w.key('pp') });
    for (const segment of ['Gastro', 'VIP']) {
      const pl = w.list({ segment });
      for (const it of items) for (let k = 0; k < 2; k += 1) maybe(pl, it);
    }
    const people = [['Gastro'], ['VIP', 'Gastro'], ['Gastro']].map((tags, i) => {
      const c = w.contact(`Kundin ${i}`, tags);
      if (i > 0) {
        const own = w.list({ contactId: c });
        for (const it of items) maybe(own, it);
      }
      return c;
    });
    const brute = [];
    for (const c of people) for (const it of items) {
      let last = null;
      for (let d = new Date(`${DAY}T00:00:00Z`); d < new Date('2027-07-16T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
        const at = d.toISOString().slice(0, 10);
        const pair = `${w.without(c, it, at)} > ${w.ask(c, it, at)}`;
        const [x, y] = pair.split(' > ');
        if (x !== y && pair !== last) brute.push(`${c}|${it}|${at}|${pair}`);
        last = pair;
      }
    }
    const told = w.effects().filter((e) => e.quantityMilli === 1000).map((e) => `${e.contactId}|${e.itemId}|${e.at}|${e.before.priceMinor} CHF > ${e.after.priceMinor} CHF`);
    assert.deepEqual(told.sort(), brute.sort(), `seed ${seed}`);
    seen += brute.length;
  }
  assert.ok(seen > 15, `the books move prices (${seen})`);
});

test('F3 closed: segmentEffects names a price that moves later because the customer\'s own list ends, with the day', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof', ['Gastro']);
  w.price(w.list({ contactId: c }), it, 9000, { validTo: '2026-12-31' });
  assert.deepEqual([w.without(c, it, '2027-01-02'), w.ask(c, it, '2027-01-02')], ['10000 CHF', '8000 CHF'], 'the price does move');
  assert.deepEqual(w.effects().map((e) => [e.contactId, e.at, e.before.priceMinor, e.after.priceMinor]), [[c, '2027-01-01', 10000, 8000]]);
});

test('F4 closed: an archived customer still takes an invoice (with a reason) at the segment price, and segmentEffects names them, marked', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof', ['Gastro']);
  w.must('archive_contact', { contactId: c });
  const inv = w.must('create_document', { type: 'invoice', contactId: c, overrideReason: 'Schlussrechnung', issueDate: DAY, lines: [{ itemId: it, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'i' });
  assert.equal(w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE document_id = ?').get(inv.document.id).p, 8000);
  assert.deepEqual(w.effects().map((e) => [e.contactId, e.archived, e.before.priceMinor, e.after.priceMinor]), [[c, true, 10000, 8000]]);
});

test('quote, order, invoice and price_resolve agree on the segment price; a line stored before keeps its own', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const c = w.contact('Café Sonnenhof', []);
  const fill = [{ itemId: it, quantityMilli: 2000, fillFromItem: true }];
  const old = w.must('create_document', { type: 'invoice', contactId: c, issueDate: DAY, lines: fill, idempotencyKey: 'old' }).document.id;
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  w.raw(c, '["Gastro"]');
  const p = (id) => w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((r) => r.p);
  assert.deepEqual(p(old), [10000]);
  w.must('update_document', { documentId: old, patch: { reference: 'neu' } });
  assert.deepEqual(p(old), [10000], 'an edit of another field moves no price');
  const inv = w.must('create_document', { type: 'invoice', contactId: c, issueDate: DAY, lines: fill, idempotencyKey: 'i' }).document.id;
  const q = w.must('quotes_create', { contactId: c, lines: [{ itemId: it, quantityMilli: 2000 }], idempotencyKey: 'q' });
  const qid = q.quote?.id ?? q.document?.id;
  const so = w.must('sales_order_create', { contactId: c, lines: [{ itemId: it, quantityMilli: 2000 }], idempotencyKey: 's' }).salesOrder.id;
  assert.deepEqual([p(inv), p(qid)], [[8000], [8000]]);
  assert.equal(w.ask(c, it, DAY, 2000), '8000 CHF');
  assert.equal(w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line WHERE sales_order_id = ?').get(so).p, 8000);
  // S15 of the benchmark, repaired 23.12.2026 (R8-B1 amended): the customer on the quote prices a re-sent line.
  w.must('quotes_update', { quoteId: qid, patch: { lines: [{ itemId: it, quantityMilli: 2000 }] }, idempotencyKey: 'qu' });
  assert.deepEqual(p(qid), [8000], 'the same line re-sent to the quote keeps the segment price');
});

test('a renamed or a removed segment list stops pricing at once', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const pl = w.list({ segment: 'Gastro' });
  w.price(pl, it, 8000);
  const c = w.contact('Café Sonnenhof', ['gastro']);
  assert.equal(w.ask(c, it, DAY), '8000 CHF');
  w.must('price_lists_upsert', { priceListId: pl, segment: 'Hotel', idempotencyKey: 'rn' });
  assert.equal(w.ask(c, it, DAY), '10000 CHF');
  w.must('update_contact', { contactId: c, patch: { segments: ['Hotel'] } });
  assert.equal(w.ask(c, it, DAY), '8000 CHF');
  w.must('price_lists_delete', { priceListId: pl, idempotencyKey: 'del' });
  assert.equal(w.ask(c, it, DAY), '10000 CHF');
});

test('F2 closed: under items.price.approval nobody gives an existing customer the segment prices by merging them into a new one', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof', []);
  const so = w.must('sales_order_create', { contactId: c, lines: [{ itemId: it, quantityMilli: 1000 }], idempotencyKey: 's' }).salesOrder.id;
  w.set('items.price.approval', 'by_other');
  assert.equal(w.run('contacts_tag', { contactId: c, segments: ['Gastro'], idempotencyKey: 't' }).error, 'price_change_needs_approval', 'the front door is shut');
  const twin = w.contact('Café Sonnenhof', ['Gastro']);
  assert.equal(stateKeyedDialCapabilities(w.ctx, 'contacts_merge', { sourceId: c, targetId: twin }).includes('catalog'), true, 'an agent drafts it under catalog');
  const m = w.run('contacts_merge', { sourceId: c, targetId: twin, idempotencyKey: 'm' });
  assert.equal(m.error, 'price_change_needs_approval', JSON.stringify(m));
  assert.deepEqual(m.prices.map((p) => [p.contactId, p.itemId, p.before.priceMinor, p.after.priceMinor]), [[c, it, 10000, 8000]]);
  assert.equal(w.store.db.prepare('SELECT contact_id AS c FROM sales_order WHERE id = ?').get(so).c, c, 'the order stays with its customer');
});
