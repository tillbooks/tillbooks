// @ts-nocheck
/**
 * D00 US-D00.48 (critic 22.12.2026, F2): under `items.price.approval` = `by_other` no write changes what a customer pays
 * without a second person, whichever door it takes. `guardCustomerPrices` asks for the prices before and after a segment
 * change or a merge; the refusal names them. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { stateKeyedDialCapabilities } from '../../dist/core/agent/dialMap.js';
import { resolvePrice } from '../../dist/core/sales/index.js';
import { guardCustomerPrices } from '../../dist/core/sales/customerPriceGuard.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DAY = '2026-07-16';

function world() {
  const w = book({ name: 'Kaffee Rohner GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const other = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids });
  const as2 = (verb, input) => getAction(verb).run(other, { workspaceId: w.workspaceId, ...input });
  const item = (name, minor, extra = {}) => w.must('create_item', { name, defaultUnitPriceMinor: minor, defaultTaxCode: 'UST81', idempotencyKey: w.key('it'), ...extra }).item.id;
  const contact = (name, segments = []) => w.must('create_contact', { name, partyRole: 'customer', segments, idempotencyKey: w.key('ct') }).contact.id;
  const list = (scope) => w.must('price_lists_upsert', { name: w.key('Liste'), ...scope, idempotencyKey: w.key('pl') }).priceList.id;
  const price = (priceListId, itemId, priceMinor, extra = {}) =>
    w.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('pp'), ...extra }).priceListItem;
  const ask = (contactId, itemId, extra = {}) => w.must('price_resolve', { itemId, contactId, at: DAY, ...extra }).priceMinor;
  const merge = (sourceId, targetId, key = w.key('m')) => w.run('contacts_merge', { sourceId, targetId, idempotencyKey: key });
  const merged = (id) => w.store.db.prepare('SELECT merged_into_id AS m FROM contact WHERE id = ?').get(id).m;
  return { ...w, set, as2, item, contact, list, price, ask, merge, merged };
}

const refused = (r) => {
  assert.equal(r.error, 'price_change_needs_approval', JSON.stringify(r));
  assert.equal(r.setting, 'items.price.approval');
  return (r.prices ?? []).map((p) => [p.contactName, p.itemName, p.quantityMilli, p.before.priceMinor, p.after.priceMinor]);
};

test('a merge into a priced segment is refused either way round and names the price; the same key passes once allowed', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const c = w.contact('Café Sonnenhof');
  const twin = w.contact('Sonnenhof', ['Gastro']);
  w.set('items.price.approval', 'by_other');
  assert.deepEqual(refused(w.merge(c, twin, 'm')), [['Café Sonnenhof', 'Kaffeemaschine', 1000, 10000, 8000]]);
  assert.deepEqual(refused(w.merge(twin, c, 'n')), [['Sonnenhof', 'Kaffeemaschine', 1000, 8000, 10000]]);
  assert.deepEqual([w.merged(c), w.merged(twin)], [null, null], 'nothing written');
  // The way through: the customer gets the same price on a list of their own, accepted by another person.
  const own = w.price(w.list({ contactId: c }), it, 8000);
  refused(w.merge(c, twin, 'm'));
  assert.equal(w.as2('price_change_decide', { priceRowId: own.id, decision: 'accept', idempotencyKey: 'ok' }).status, 'accepted');
  assert.ok(w.merge(c, twin, 'm').ok);
  assert.equal(w.ask(twin, it), 8000);
});

test('a merge onto another customer\'s own list is refused', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const c = w.contact('Café Sonnenhof');
  const rich = w.contact('Hotel Bellevue');
  w.price(w.list({ contactId: rich }), it, 7000, { minQtyMilli: 5000 });
  w.set('items.price.approval', 'by_other');
  assert.deepEqual(refused(w.merge(c, rich)), [['Café Sonnenhof', 'Kaffeemaschine', 5000, 10000, 7000]], 'only from five pieces');
});

test('a merge that changes no price passes: no list, the same segment, lists with the same prices, the setting off', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const pl = w.list({ segment: 'Gastro' });
  w.price(pl, it, 8000);
  w.price(w.list({ segment: 'Hotel' }), it, 8000);
  w.price(w.list({ segment: 'Listenpreis' }), it, 10000);
  w.set('items.price.approval', 'by_other');
  for (const [a, b] of [[[], []], [['Gastro'], ['gastro', 'Newsletter']], [['Gastro'], ['Hotel']], [[], ['Listenpreis']], [['Newsletter'], []]]) {
    const m = w.merge(w.contact('Alt', a), w.contact('Neu', b));
    assert.ok(m.ok, `${a} into ${b}: ${JSON.stringify(m)}`);
    assert.equal('pricesWaiting' in m, false);
  }
  w.set('items.price.approval', 'off');
  assert.ok(w.merge(w.contact('Alt'), w.contact('Neu', ['Gastro'])).ok, 'off: as before');
});

test('a price that moves later counts: a row that starts, one that ends, one that waits, the own list that ends', () => {
  for (const [label, rows] of [
    ['starts', (w, it) => w.price(w.list({ segment: 'Gastro' }), it, 8000, { validFrom: '2026-10-01' })],
    ['ends', (w, it) => {
      const pl = w.list({ segment: 'Gastro' });
      w.price(pl, it, 10000, { validTo: '2026-09-30' });
      w.price(pl, it, 8000, { validFrom: '2026-10-01' });
    }],
  ]) {
    const w = world();
    const it = w.item('Kaffeemaschine', 10000);
    rows(w, it);
    w.set('items.price.approval', 'by_other');
    const r = w.merge(w.contact('Alt'), w.contact('Neu', ['Gastro']));
    refused(r);
    assert.deepEqual([...new Set(r.prices.map((p) => p.at))], ['2026-10-01'], label);
  }
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const pl = w.list({ segment: 'Gastro' });
  const c = w.contact('Café Sonnenhof');
  w.set('items.price.approval', 'by_other');
  w.price(pl, it, 8000);
  const waits = w.run('contacts_tag', { contactId: c, segments: ['Gastro'], idempotencyKey: 't' });
  refused(waits);
  assert.equal(waits.prices[0].onceAccepted, true, 'the second person would accept a list price, not this customer');
  w.set('items.price.approval', 'off');
  const it2 = w.item('Mühle', 5000);
  w.price(w.list({ segment: 'Hotel' }), it2, 4000);
  w.price(w.list({ contactId: c }), it2, 4500);
  w.set('items.price.approval', 'by_other');
  const hidden = w.run('contacts_tag', { contactId: c, segments: ['Hotel'], idempotencyKey: 't2' });
  assert.deepEqual(refused(hidden), [['Café Sonnenhof', 'Mühle', 1000, 5000, 4000]]);
  assert.equal(hidden.prices[0].whenOwnListEnds, true);
});

test('the own list of the duplicate still arrives waiting; the answer names the prices, a replay answers the same', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  const c = w.contact('Café Sonnenhof');
  const twin = w.contact('Sonnenhof');
  w.price(w.list({ contactId: c }), it, 9000);
  w.set('items.price.approval', 'by_other');
  const m = w.merge(c, twin, 'm');
  assert.ok(m.ok, JSON.stringify(m));
  assert.deepEqual(m.pricesWaiting.map((p) => [p.itemName, p.before.priceMinor, p.after.priceMinor]), [['Kaffeemaschine', 9000, 10000]]);
  assert.deepEqual(w.merge(c, twin, 'm'), m);
  // Nor when a waiting segment row would price the customer meanwhile, once someone accepts it as a list price.
  const e = w.contact('Eisdiele');
  const vip = w.contact('Eisdiele AG', ['VIP']);
  w.set('items.price.approval', 'off');
  w.price(w.list({ contactId: e }), it, 9000);
  w.set('items.price.approval', 'by_other');
  w.price(w.list({ segment: 'VIP' }), it, 6000);
  const once = w.merge(e, vip);
  assert.deepEqual(refused(once), [['Eisdiele', 'Kaffeemaschine', 1000, 9000, 6000]]);
  assert.equal(once.prices[0].onceAccepted, true);
  // But not when the survivor would meanwhile pay a third price nobody looked at.
  const d = w.contact('Dorfladen');
  const gastro = w.contact('Dorfladen AG', ['Gastro']);
  w.set('items.price.approval', 'off');
  w.price(w.list({ contactId: d }), it, 9000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  w.set('items.price.approval', 'by_other');
  assert.deepEqual(refused(w.merge(d, gastro)), [['Dorfladen', 'Kaffeemaschine', 1000, 9000, 8000]]);
});

test('a break from 1 unit on is a step too: half a metre pays another price, so the change is refused', () => {
  const w = world();
  const it = w.item('Stoff am Meter', 2000, { unit: 'piece' });
  w.price(w.list({ segment: 'Gastro' }), it, 1500);
  w.price(w.list({ segment: 'Hotel' }), it, 1500, { minQtyMilli: 1000 });
  const c = w.contact('Atelier Nord', ['Gastro']);
  w.set('items.price.approval', 'by_other');
  const r = w.merge(c, w.contact('Atelier Nord AG', ['Hotel']));
  assert.deepEqual(refused(r), [['Atelier Nord', 'Stoff am Meter', 1, 1500, 2000]]);
  refused(w.run('update_contact', { contactId: c, patch: { segments: ['Hotel'] } }));
});

/**
 * THE PROPERTY. Whatever the lists hold, a write passes only when a walk over a fine grid of quantities, days and units
 * finds no price that moved, for the merged customer and for the survivor. Breaks sit at, below and above one unit, in
 * pieces and in boxes; rows start and end inside the walk; group rows, own lists and a warehouse list take part.
 */
test('property, 60 random books: the guard passes a merge or a segment change only when brute force finds no moved price', () => {
  const tally = { mergePassed: 0, mergeRefused: 0, tagPassed: 0, tagRefused: 0 };
  const QUANTITIES = [1, 83, 84, 166, 167, 499, 500, 750, 999, 1000, 1001, 1999, 2000, 5999, 6000, 11999, 12000];
  const DAYS = ['2026-07-16', '2026-07-31', '2026-08-01', '2026-10-01', '2026-12-01'];
  for (let seed = 1; seed <= 60; seed += 1) {
    let s = seed * 7919;
    const r = (n) => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return (s >> 8) % n;
    };
    const pick = (xs) => xs[r(xs.length)];
    const w = world();
    // Every other book knows pieces only: a box line has its own steps below one unit, which would show what the piece
    // line must show by itself.
    const boxes = seed % 2 === 0;
    if (boxes) w.set('items.units', 'on');
    const site = r(3) === 0;
    if (site) w.set('items.price.site_scope', 'on');
    const itemId = w.item('Stoff', 1200, { unit: 'piece' });
    if (boxes) w.must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
    w.must('update_item', { itemId, patch: { priceGroup: 'G' } });
    // A row, and a list as a few rows. Few different prices, so many lists agree at most steps and differ at one.
    const row = () => ({
      validFrom: pick(['2026-01-01', '2026-01-01', '2026-08-01']),
      validTo: r(4) === 0 ? pick(['2026-07-31', '2026-09-30', '2026-11-30']) : undefined,
      minQtyMilli: r(2) === 0 ? pick([500, 1000, 1000, 2000, 12000]) : undefined,
      boxed: boxes && r(4) === 0,
      each: pick([1200, 600, 600]),
      group: r(4) === 0,
    });
    const spec = () => Array.from({ length: 1 + Number(r(3) === 0) }, row);
    /** The same list with one term of one row changed: the pair a careless comparison calls equal. */
    const almost = (rows) => {
      const field = pick(['minQtyMilli', 'minQtyMilli', 'validFrom', 'validTo', 'each', 'none']);
      return rows.map((x, k) => (k > 0 || field === 'none' ? x : { ...x, [field]: row()[field] }));
    };
    const write = (pl, rows) => {
      for (const { boxed, each, group, ...terms } of rows) {
        const input = { priceListId: pl, ...JSON.parse(JSON.stringify(terms)), priceMinor: each * (boxed ? 12 : 1), ...(boxed ? { unit: 'Karton' } : {}), idempotencyKey: w.key('p') };
        if (group) w.run('price_lists_set_group_price', { ...input, priceGroup: 'G' });
        else w.run('price_lists_set_price', { ...input, itemId });
      }
    };
    const tags = ['Gastro', 'VIP', 'Hotel'];
    const gastro = spec();
    for (const [segment, rows] of [['Gastro', gastro], ['VIP', almost(gastro)], ['Hotel', spec()]]) write(w.list({ segment }), rows);
    let warehouseId;
    if (site) {
      warehouseId = w.must('warehouse_create', { code: 'BE', name: 'Lager Bern', idempotencyKey: 'wh' }).warehouse.id;
      write(w.list({ warehouseId }), spec());
    }
    const some = () => tags.filter(() => r(3) === 0);
    const twins = r(3) > 0;
    const people = (twins ? [['Gastro'], ['VIP']] : [some(), some()]).map((segments, i) => {
      const c = w.contact(`K${i}`, segments);
      if (r(5) === 0) write(w.list({ contactId: c }), spec());
      return c;
    });
    w.set('items.price.segment_order', pick(['contact_order', 'lowest_price']));
    const walk = (contactId) => {
      const out = [];
      for (const at of DAYS) for (const unit of boxes ? [undefined, 'Karton'] : [undefined]) for (const quantityMilli of QUANTITIES) for (const wh of warehouseId === undefined ? [undefined] : [undefined, warehouseId]) {
        const p = resolvePrice(w.ctx, { itemId, contactId, at, quantityMilli, ...(unit ? { unit } : {}), ...(wh ? { warehouseId: wh } : {}) });
        out.push(p.ok ? p.priceMinor : p.error);
      }
      return out.join();
    };
    const [a, b] = people;
    const third = w.contact('Dritte', twins ? ['VIP'] : some());
    const was = [walk(a), walk(b), walk(third)];
    w.set('items.price.approval', 'by_other');
    const t = w.run('update_contact', { contactId: third, patch: { segments: twins ? ['Gastro'] : some() } });
    assert.equal(walk(third), was[2], `seed ${seed}: ${t.ok ? 'passed' : 'refused'}, and the customer pays what they paid`);
    if (!t.ok) refused(t);
    tally[t.ok ? 'tagPassed' : 'tagRefused'] += 1;
    const m = w.merge(a, b);
    if (m.ok) {
      const now = walk(b);
      assert.equal(now, was[1], `seed ${seed}: the survivor pays what they paid`);
      // An own list of the duplicate waits for the second person, and the answer says so. Otherwise nothing moved.
      if (m.pricesWaiting === undefined) assert.equal(now, was[0], `seed ${seed}: the merged customer pays what they paid`);
      tally.mergePassed += 1;
    } else {
      refused(m);
      assert.ok(m.prices.length > 0);
      assert.equal(w.merged(a), null, `seed ${seed}: rolled back`);
      assert.notEqual(was[0], was[1], `seed ${seed}: refused only when the two pay different prices`);
      tally.mergeRefused += 1;
    }
    // Every read prepares its statements; closing the book frees them before the next one.
    w.store.close();
  }
  assert.ok(Object.values(tally).every((n) => n >= 8), JSON.stringify(tally));
});

test('an agent drafts a merge that joins two differently priced contacts under catalog, like the segment change', () => {
  const w = world();
  const it = w.item('Kaffeemaschine', 10000);
  w.price(w.list({ segment: 'Gastro' }), it, 8000);
  const plain = w.contact('Alt');
  const priced = w.contact('Neu', ['Gastro']);
  const own = w.contact('Eigen');
  w.price(w.list({ contactId: own }), it, 7000);
  const caps = (sourceId, targetId) => stateKeyedDialCapabilities(w.ctx, 'contacts_merge', { sourceId, targetId });
  for (const [a, b] of [[plain, priced], [priced, plain], [plain, own], [own, plain]]) assert.deepEqual(caps(a, b), ['catalog']);
  assert.deepEqual(caps(plain, w.contact('Auch ohne')), []);
  assert.deepEqual(caps(priced, w.contact('Auch Gastro', ['Gastro'])), []);
});

test('more prices than the cap are refused, never passed unread; twenty are named, and that there are more', () => {
  const w = world();
  const pl = w.list({ segment: 'Gastro' });
  for (let i = 0; i < 25; i += 1) w.price(pl, w.item(`Artikel ${i}`, 1000 + i), 900);
  const c = w.contact('Alt');
  w.set('items.price.approval', 'by_other');
  const write = () => {
    w.store.db.prepare('UPDATE contact SET segments = ? WHERE id = ?').run('["Gastro"]', c);
    return { ok: true };
  };
  const over = guardCustomerPrices(w.ctx, { contactId: c, segments: ['Gastro'] }, write, 3);
  assert.deepEqual([over.error, over.cap], ['price_change_needs_approval', 3]);
  const named = guardCustomerPrices(w.ctx, { contactId: c, segments: ['Gastro'] }, write);
  assert.deepEqual([named.prices.length, named.pricesMore], [20, true]);
  assert.equal(guardCustomerPrices(w.ctx, { contactId: c, segments: [] }, write).error, 'price_change_needs_approval', 'a write that does more than it said');
  assert.equal(w.store.db.prepare('SELECT segments AS s FROM contact WHERE id = ?').get(c).s, '[]');
});

// --- The census: who writes who a customer is -----------------------------------------------------------------------

/** Every function that writes `segments` or `merged_into_id` of a contact, and the one that runs the write guarded. */
const GUARDED = {
  'src/core/sales/contact.ts:updateContactUnderLock': 'updateContactUnderLock',
  'src/core/sales/contact.ts:tagContact': 'tagContact',
  'src/core/sales/contactMerge.ts:mergeContacts': 'mergeContacts',
};
const OUTSIDE = {
  'src/core/sales/contact.ts:createContact': 'a new customer (the import too): no price resolved before it. Joining it to an existing one is the merge',
  'src/core/sales/contactMerge.ts:anonymiseContact': 'the erasure duty of the revDSG: the person is gone from the book, and no approval may hold that back',
  'src/core/data/restoredPowers.ts:landAgentPowers': 'a restore switches ledger_grounding_enabled off in the new company: what the agent may read for a draft, which no price reads',
  'src/core/sales/contact.ts:archiveContact': 'the archived flag, which no price reads',
  'src/core/sales/contact.ts:unarchiveContact': 'the archived flag, which no price reads',
};

test('census: every writer of a contact runs under the check, or stands here with the reason', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(join(ROOT, 'src'));
  const found = new Set();
  for (const file of files) {
    const rel = relative(ROOT, file);
    if (rel === 'src/core/store/migrations.ts') continue; // schema migrations, before any session
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+contact\b(?!_)/g)) {
      const line = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index);
      if (/^\s*(\*|\/\/)/.test(line)) continue;
      const head = text.slice(0, m.index).match(/^(?:export )?function (\w+)/gm);
      found.add(`${rel}:${head === null ? '<top>' : head.at(-1).replace(/^(?:export )?function /, '')}`);
    }
  }
  assert.deepEqual([...found].sort(), [...Object.keys(GUARDED), ...Object.keys(OUTSIDE)].sort(), 'a new writer of a contact: run it inside guardCustomerPrices, or say here why no price can move');
  for (const [key, entry] of Object.entries(GUARDED)) {
    const text = readFileSync(join(ROOT, key.split(':')[0]), 'utf8');
    const at = text.search(new RegExp(`^(?:export )?function ${entry}\\(`, 'm'));
    const end = text.slice(at + 1).search(/^(?:export )?function \w+/m);
    assert.ok(text.slice(at, at + 1 + end).includes('guardCustomerPrices('), `${key} runs under guardCustomerPrices`);
  }
});
