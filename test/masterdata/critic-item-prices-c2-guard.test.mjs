// @ts-nocheck
/**
 * CRITIC PROBES round 2 (non-author): guardCustomerPrices, priceSteps and segmentEffects against a brute force of my
 * own, and the doors around the second person. FINDING: what the head does today. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { createItem } from '../../dist/core/sales/index.js';
import { stateKeyedDialCapabilities } from '../../dist/core/agent/dialMap.js';

const DAY = '2026-07-16';
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };

function world() {
  const w = book({ name: 'Kaffee Rohner GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const other = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids });
  const as2 = (verb, input) => getAction(verb).run(other, { workspaceId: w.workspaceId, ...input });
  const item = (name, minor, extra = {}) => { const r = createItem(w.ctx, { name, defaultUnitPriceMinor: minor, defaultTaxCode: 'UST81', idempotencyKey: w.key('it'), ...extra }); assert.ok(r.ok, JSON.stringify(r)); return r.item.id; };
  const contact = (name, segments = []) => w.must('create_contact', { name, partyRole: 'customer', segments, idempotencyKey: w.key('ct') }).contact.id;
  const list = (scope) => w.must('price_lists_upsert', { name: w.key('Liste'), ...scope, idempotencyKey: w.key('pl') }).priceList.id;
  const price = (priceListId, itemId, priceMinor, extra = {}) => w.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('pp'), ...extra });
  const ask = (contactId, itemId, extra = {}) => { const r = w.run('price_resolve', { itemId, contactId, at: DAY, ...extra }); return r.ok ? `${r.priceMinor} ${r.currency}` : r.error; };
  const merge = (sourceId, targetId) => w.run('contacts_merge', { sourceId, targetId, idempotencyKey: w.key('m') });
  return { ...w, set, as2, item, contact, list, price, ask, merge };
}
const NEEDS = 'price_change_needs_approval';

/** One random book: 3 items (one in boxes), 3 segments, breaks in pieces and boxes, dates, some own lists. */
function randomBook(seed, approval) {
  const r = rng(seed);
  const w = world();
  w.set('items.units', 'on');
  w.set('items.price.segment_order', r(2) === 0 ? 'contact_order' : 'lowest_price');
  const items = [w.item('A', 12000, { unit: 'piece' }), w.item('B', 6000, { unit: 'piece' }), w.item('C', 3600, { unit: 'kg' })];
  w.must('item_unit_set', { itemId: items[0], unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u1' });
  w.must('item_unit_set', { itemId: items[1], unit: 'Paar', num: 5, den: 2, idempotencyKey: 'u2' });
  const units = [['piece', 'Karton'], ['piece', 'Paar'], ['kg']];
  const days = new Set([DAY, '2027-01-01']);
  const qs = new Set([1, 500, 1000, 1001, 7000]);
  const step = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const row = (pl, i) => {
    const from = ['2026-01-01', '2026-08-01', '2026-10-01'][r(3)];
    const to = r(3) === 0 ? ['2026-09-30', '2026-12-31', '2026-10-01'][r(3)] : undefined;
    const u = units[i][r(units[i].length)];
    const min = [undefined, undefined, 1000, 2500, 5000, 333][r(6)];
    const p = w.run('price_lists_set_price', { priceListId: pl, itemId: items[i], priceMinor: [12000, 6000, 3600, 6000][r(4)], validFrom: from, ...(to ? { validTo: to } : {}), ...(u !== units[i][0] ? { unit: u } : {}), ...(min ? { minQtyMilli: min } : {}), idempotencyKey: w.key('r') });
    if (!p.ok) return;
    for (const d of [from, to, to && step(to, 1), step(from, -1)]) if (d && d >= DAY) days.add(d);
    if (min) for (const f of [1, u === 'Karton' ? 12 : 1 / 12, u === 'Paar' ? 2.5 : 0.4]) for (const e of [-1, 0, 1]) { const q = Math.ceil(min * f) + e; if (q > 0) qs.add(q); }
  };
  const names = ['Gastro', 'VIP', 'Verein'];
  for (const segment of names) { const pl = w.list({ segment }); for (let k = 1 + r(4); k > 0; k -= 1) row(pl, r(3)); }
  const tags = () => names.filter(() => r(2) === 0).sort(() => r(3) - 1);
  const a = w.contact('Alt', tags());
  const b = w.contact('Neu', tags());
  if (r(3) === 0) { const pl = w.list({ contactId: b }); row(pl, r(3)); }
  const next = tags();
  const act = r(2) === 0 ? () => w.merge(a, b) : () => w.run('update_contact', { contactId: b, patch: { segments: next } });
  if (approval) w.set('items.price.approval', 'by_other');
  const cached = new Map();
  const prepare = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (sql) => { if (!cached.has(sql)) cached.set(sql, prepare(sql)); return cached.get(sql); };
  const grid = () => {
    const out = new Map();
    // A merged customer is priced as the contact that survives.
    const payer = (c) => w.store.db.prepare('SELECT merged_into_id AS m FROM contact WHERE id = ?').get(c).m ?? c;
    for (const c of [a, b]) items.forEach((it, i) => { for (const at of days) for (const u of units[i]) for (const quantityMilli of qs) {
      out.set(`${c === a ? 'a' : 'b'}|${i}|${at}|${u}|${quantityMilli}`, w.ask(payer(c), it, { at, quantityMilli, ...(u !== units[i][0] ? { unit: u } : {}) }));
    } });
    return out;
  };
  return { ...w, act, grid, a, b, items };
}

test('random books: a write that passes moves no price of the grid; one that is refused moves one (or when the own list ends)', async () => {
  let passed = 0, refused = 0, own = 0;
  for (let seed = 1; seed <= 45; seed += 1) {
    await new Promise(setImmediate); // SQLite statements are freed between two books, not inside one loop
    const on = randomBook(seed * 7919, true);
    const before = on.grid();
    const r = on.act();
    const diff = (x, y) => [...x].filter(([k, v]) => y.get(k) !== v).map(([k, v]) => `${k}: ${v} > ${y.get(k)}`);
    if (r.ok) { passed += 1; assert.deepEqual(diff(before, on.grid()), [], `seed ${seed} let through`); continue; }
    assert.equal(r.error, NEEDS, JSON.stringify(r));
    assert.deepEqual(diff(before, on.grid()), [], `seed ${seed}: a refusal writes nothing`);
    const off = randomBook(seed * 7919, false);
    const b2 = off.grid();
    assert.ok(off.act().ok);
    if (diff(b2, off.grid()).length === 0) { own += 1; assert.ok(r.prices.every((p) => p.whenOwnListEnds), `seed ${seed} refused for nothing: ${JSON.stringify(r)}`); }
    refused += 1;
  }
  console.log('PROBE random', { passed, refused, own });
  assert.ok(passed > 5 && refused > 15);
});

test('segmentEffects names exactly the customer and item pairs a brute force moves: archived customers, lists that end, boxes, breaks', async () => {
  let seen = 0;
  for (let seed = 1; seed <= 20; seed += 1) {
    await new Promise(setImmediate);
    const w = randomBook(seed * 104729, false);
    w.must('archive_contact', { contactId: w.a });
    const withSegments = w.grid();
    const told = new Set();
    for (let offset = 0; offset !== null;) {
      const e = w.must('price_lists_list', { segmentEffects: true, at: DAY, limit: 2, offset }).segmentEffects;
      for (const c of e.changes) { told.add(`${c.contactId === w.a ? 'a' : 'b'}|${w.items.indexOf(c.itemId)}`); assert.equal(c.archived === true, c.contactId === w.a); }
      offset = e.nextOffset;
    }
    w.store.db.prepare("UPDATE contact SET segments = '[]'").run();
    const without = w.grid();
    const brute = new Set([...withSegments].filter(([k, v]) => without.get(k) !== v).map(([k]) => k.split('|').slice(0, 2).join('|')));
    assert.deepEqual([...told].sort(), [...brute].sort(), `seed ${seed}`);
    seen += brute.size;
  }
  console.log('PROBE effects pairs', seen);
  assert.ok(seen > 20);
});

test('doors: list re-scoped, renamed, deleted, a row set, unset; contact import; a tag after a refusal under the same key', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const pl = w.list({ segment: 'Gastro' });
  w.price(pl, it, 8000);
  const c = w.contact('Café Sonnenhof', []);
  const g = w.contact('Bar Linde', ['Hotel']);
  const mine = w.list({ contactId: g });
  w.price(mine, it, 7000);
  w.set('items.price.approval', 'by_other');
  const out = {
    renameSegment: w.run('price_lists_upsert', { priceListId: pl, segment: 'Hotel', idempotencyKey: 'a' }).error,
    moveOwn: w.run('price_lists_upsert', { priceListId: mine, contactId: c, idempotencyKey: 'b' }).error,
    del: w.run('price_lists_delete', { priceListId: pl, idempotencyKey: 'c' }).error,
    tag: w.run('contacts_tag', { contactId: c, segments: ['gastro'], idempotencyKey: 'd' }).error,
    tagAgain: w.run('contacts_tag', { contactId: c, segments: ['gastro'], idempotencyKey: 'd' }).error,
    patch: w.run('update_contact', { contactId: c, patch: { segments: ['GASTRO '] } }).error,
    row: w.run('price_lists_set_price', { priceListId: pl, itemId: it, priceMinor: 1, validFrom: '2026-02-01', idempotencyKey: 'e' }).priceListItem?.status,
    imported: JSON.stringify(w.run('contacts_import', { rows: [{ name: 'Café Sonnenhof', partyRole: 'customer', segments: ['Gastro'] }], idempotencyKey: 'f' })).slice(0, 300),
    segmentsNow: w.store.db.prepare('SELECT segments AS s FROM contact WHERE id = ?').get(c).s,
    prices: [w.ask(c, it), w.ask(g, it)],
  };
  console.log('PROBE doors', JSON.stringify(out));
  assert.deepEqual([out.renameSegment, out.moveOwn, out.del, out.tag, out.tagAgain, out.patch, out.row], [NEEDS, NEEDS, NEEDS, NEEDS, NEEDS, NEEDS, 'pending']);
  assert.deepEqual(out.prices, ['10000 CHF', '7000 CHF']);
});

test('a day before today is not compared, and a backdated invoice does not take the ended price', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Aktion' }), it, 5000, { validTo: '2026-07-15' });
  const c = w.contact('Café Sonnenhof', []);
  w.set('items.price.approval', 'by_other');
  const r = w.run('update_contact', { contactId: c, patch: { segments: ['Aktion'] } });
  const inv = w.run('create_document', { type: 'invoice', contactId: c, issueDate: '2026-07-15', lines: [{ itemId: it, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'i' });
  const p = inv.ok ? w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE document_id = ?').get(inv.document.id).p : inv.error;
  console.log('PROBE backdated', r.ok, p);
  assert.equal(p, 10000);
});

test('harmless merges: an untagged twin without a document into a customer with a segment price', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof', ['Gastro']);
  const twin = w.contact('Cafe Sonnenhof', []);
  w.set('items.price.approval', 'by_other');
  const m = w.merge(twin, c);
  const t = w.run('contacts_tag', { contactId: twin, segments: ['Gastro'], idempotencyKey: 't' });
  console.log('PROBE twin', m.error, t.error, m.hint);
  // G2 stays open as a unit of its own; the hint names a way, and that way works.
  assert.deepEqual([m.error, t.error], [NEEDS, NEEDS]);
  assert.match(m.hint, /switches items\.price\.approval off for the merge/);
  w.set('items.price.approval', 'off');
  assert.ok(w.merge(twin, c).ok);
});

test('dial: which verbs draft under catalog', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof', []);
  const twin = w.contact('Sonnenhof', ['Gastro']);
  const d = (v, i) => stateKeyedDialCapabilities(w.ctx, v, i).includes('catalog');
  const got = [d('update_contact', { contactId: c, patch: { segments: ['gastro'] } }), d('contacts_tag', { contactId: c, segments: ['Gastro'] }), d('contacts_merge', { sourceId: c, targetId: twin }), d('update_contact', { contactId: c, patch: { segments: ['Presse'] } }), d('create_contact', { name: 'X', segments: ['Gastro'] })];
  console.log('PROBE dial', JSON.stringify(got));
  assert.deepEqual(got.slice(0, 4), [true, true, true, false]);
});

test('tenant: another book\'s segment, list and contact move nothing here', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const c = w.contact('Café Sonnenhof', []);
  const z = book({ name: 'Fremd AG', store: w.store, ids: w.ids });
  const zi = z.must('create_item', { name: 'Fremd', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'zi' }).item.id;
  const zl = z.must('price_lists_upsert', { name: 'F', segment: 'Gastro', idempotencyKey: 'zl' }).priceList.id;
  z.must('price_lists_set_price', { priceListId: zl, itemId: zi, priceMinor: 1, validFrom: '2026-01-01', idempotencyKey: 'zp' });
  w.set('items.price.approval', 'by_other');
  assert.ok(w.run('update_contact', { contactId: c, patch: { segments: ['Gastro'] } }).ok);
  assert.equal(w.ask(c, it), '10000 CHF');
  assert.deepEqual(w.must('price_lists_list', { segmentEffects: true }).segmentEffects.changes, []);
  assert.equal(z.run('contacts_tag', { contactId: c, segments: ['Gastro'], idempotencyKey: 'zt' }).ok, false);
});

test('time: 4000 items, 5000 customers', () => {
  const w = world();
  const t = (label, f) => { const s = performance.now(); const r = f(); console.log('PROBE time', label, Math.round(performance.now() - s), 'ms', r.error ?? 'ok', r.probes ?? ''); return r; };
  const items = Array.from({ length: 4000 }, (_, i) => w.item(`Artikel ${i}`, 1000 + i));
  const g = w.list({ segment: 'Gastro' }), h = w.list({ segment: 'Hotel' }), v = w.list({ segment: 'VIP' });
  w.store.tx(() => { for (const [i, it] of items.entries()) { w.price(g, it, 900 + i); w.price(h, it, 900 + i); w.price(v, it, 900 + i, { minQtyMilli: 5000 }); } return { ok: true }; });
  const people = Array.from({ length: 5000 }, (_, i) => w.contact(`Kundin ${i}`, i % 3 === 0 ? ['Gastro'] : []));
  t('segmentEffects 200 pairs', () => w.run('price_lists_list', { segmentEffects: true }));
  t('segmentEffects 1000 pairs, late page', () => w.run('price_lists_list', { segmentEffects: true, limit: 1000, offset: 6000000 }));
  w.set('items.price.approval', 'by_other');
  t('merge alike', () => w.merge(people[1], people[2]));
  t('tag refused', () => w.run('contacts_tag', { contactId: people[4], segments: ['Gastro'], idempotencyKey: 'a' }));
  t('tag same prices', () => w.run('update_contact', { contactId: people[3], patch: { segments: ['Hotel'] } }));
  t('tag with breaks', () => w.run('update_contact', { contactId: people[6], patch: { segments: ['Gastro', 'VIP'] } }));
});
