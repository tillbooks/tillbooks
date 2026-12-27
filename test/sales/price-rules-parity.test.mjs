// @ts-nocheck
/**
 * D04.6 (spec §4.8): THE RULES SAY EVERYTHING THE PRICE NEEDS.
 *
 * `calculate` below is a second price calculator. It was written by the critic of the paper, not by the author of the
 * engine, from the text of §4.8 alone, and it is given nothing but the answer of `price_rules_list`, the factors of the
 * units, the item's main unit, the customer's segments and the five settings. Random books and random questions (days
 * before, in and after every window, breaks at, below and above) must meet `price_resolve` to the Rappen, or refuse
 * where it refuses. Which of two true refusals comes first is not compared.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './so-w0-support.mjs';
import { unitFactor } from '../../dist/core/sales/itemUnits.js';
import { segmentKey, segmentsOfContact } from '../../dist/core/sales/segmentLists.js';

const BOOKS = Number(process.env.PRICE_RULES_BOOKS ?? 24);
const QUESTIONS = 60;
const DAYS = ['2025-11-30', '2026-01-01', '2026-04-10', '2026-07-16', '2026-07-17', '2026-10-01', '2027-01-15'];
const shift = (day, by) => new Date(Date.parse(day) + by * 864e5).toISOString().slice(0, 10);

function random(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

class Refusal extends Error {}
const refuse = (code) => { throw new Refusal(code); };

/** The price of a set: its parts at their own prices, the discount on the exact sum, rounded once. */
function sumOf(w, kit, at) {
  let sum = 0n;
  for (const part of kit.parts) {
    const own = w.must('price_rules_list', { itemId: part.itemId }).rules.find((r) => r.origin === 'item');
    if (own.currency !== kit.currency) refuse('set_component_currency');
    const f = own.unit === null ? { num: 1, den: 1 } : unitFactor(w.ctx, part.itemId, own.unit, { at });
    if (!f) refuse('unit_conversion_inexact');
    const whole = BigInt(own.priceMinor) * BigInt(f.den);
    if (whole % BigInt(f.num) !== 0n) refuse('unit_conversion_inexact');
    sum += (whole / BigInt(f.num)) * BigInt(part.quantityMilli);
  }
  const over = 10_000_000n;
  return { p: Number((2n * sum * BigInt(10000 - (kit.bp ?? 0)) + over) / (2n * over)), u: null, c: kit.currency };
}

function calculate(w, rules, q, { mainUnit, segments, settings }) {
  const factor = (u) => (u === null ? { num: 1, den: 1 } : unitFactor(w.ctx, q.itemId, u, { at: q.at })) || refuse('unit_factor_invalid');
  const plain = (u) => (u === mainUnit ? null : u);
  const convert = (p, from, to) => {
    const a = factor(from);
    const b = factor(to);
    if (from === to) return p;
    const n = BigInt(p) * BigInt(b.num) * BigInt(a.den);
    const d = BigInt(b.den) * BigInt(a.num);
    return n % d === 0n ? Number(n / d) : refuse('unit_conversion_inexact');
  };
  const live = rules.filter((r) => r.state === 'live' && !r.off && (r.from === null || r.from <= q.at) && (r.to === null || r.to >= q.at) && !(r.except ?? []).some((d) => d.from <= q.at && d.to >= q.at));
  const kit = live.find((r) => r.origin === 'kit');
  // A set that cannot be summed refuses the question before any list is asked.
  const kitSum = kit === undefined ? null : sumOf(w, kit, q.at);
  const unit = q.unit !== undefined && q.unit !== mainUnit ? q.unit : null;
  const lineFactor = factor(unit);
  const base = () => {
    if (kitSum !== null) return kitSum;
    const own = live.find((r) => r.origin === 'item');
    return { p: own.priceMinor, u: plain(own.unit), c: own.currency };
  };
  const reached = (r) => {
    const f = factor(r.unit);
    return BigInt(q.quantityMilli) * BigInt(lineFactor.num) * BigInt(f.den) >= BigInt(r.minQtyMilli ?? 0) * BigInt(lineFactor.den) * BigInt(f.num);
  };
  // The unit goes before the break.
  const best = (rows) => {
    for (const u of unit === null ? [null] : [unit, null]) {
      const hit = rows.filter((r) => !r.unread && plain(r.unit) === u && reached(r)).sort((a, b) => (b.minQtyMilli ?? 0) - (a.minQtyMilli ?? 0))[0];
      if (hit) return hit;
    }
    return undefined;
  };
  const inList = (rows) => best(rows.filter((r) => r.origin === 'list_item')) ?? best(rows.filter((r) => r.origin === 'list_group'));
  const priceOf = (r) => {
    if (r.kind === 'price') return { p: convert(r.priceMinor, plain(r.unit), unit), c: r.currency };
    const b = base();
    if (r.kind === 'amount' && r.currency !== b.c) refuse('currency_mismatch');
    const own = convert(b.p, b.u, plain(r.unit));
    const p = r.kind === 'percent' ? Number((BigInt(own) * BigInt(10000 + r.bp) * 2n + 10000n) / 20000n) : own + r.amountMinor;
    if (p < 0) refuse('invalid_price');
    return { p: convert(p, plain(r.unit), unit), c: b.c };
  };

  const credit = live.find((r) => r.origin === 'credit');
  if (q.forCredit && credit) return { p: convert(credit.priceMinor, plain(credit.unit), unit), c: credit.currency, s: 'credit' };
  const lists = live.filter((r) => r.priceListId !== undefined);
  const own = inList(lists.filter((r) => r.who.contactId !== undefined));
  if (own) return { ...priceOf(own), s: 'contact' };

  const answers = [];
  for (const segment of segments) {
    for (const id of new Set(lists.filter((r) => r.who.segment !== undefined && segmentKey(r.who.segment) === segment).map((r) => r.priceListId))) {
      const hit = inList(lists.filter((r) => r.priceListId === id));
      if (!hit) continue;
      try {
        answers.push(priceOf(hit));
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        answers.push({ refusal: e });
      }
    }
  }
  if (answers.length > 0) {
    let win = answers[0];
    if (settings['items.price.segment_order'] === 'lowest_price') {
      win = answers.find((a) => a.refusal) ?? win;
      if (!win.refusal) for (const a of answers) if (a.c === win.c && a.p < win.p) win = a;
    }
    if (win.refusal) throw win.refusal;
    return { ...win, s: 'segment' };
  }
  const site = q.warehouseId === undefined ? undefined : inList(lists.filter((r) => r.where.warehouseId === q.warehouseId));
  if (site) return { ...priceOf(site), s: 'site' };
  const b = base();
  return { p: convert(b.p, b.u, unit), c: b.c, s: 'base' };
}

/** A random synthetic book. */
function world(seed) {
  const r = random(seed * 7919 + 13);
  const pick = (list) => list[r(list.length)];
  const w = book({ name: 'Muster Handel GmbH' });
  const settings = {};
  const set = (key, value) => { w.must('settings_set', { key, value, idempotencyKey: w.key('s') }); settings[key] = value; };
  set('items.units', 'on');
  set('items.price.site_scope', 'on');
  set('items.price.kit_mode', pick(['own', 'sum', 'sum_discounted']));
  if (r(2)) set('items.price.credit', 'own');
  if (r(2)) set('items.price.segment_order', 'lowest_price');

  const items = Array.from({ length: 8 }, (_, i) => {
    const id = w.must('create_item', {
      name: `Artikel ${i}`, sku: `A${i}`, unit: pick(['piece', 'piece', 'kg', 'g']), kind: 'product', defaultTaxCode: 'UST81',
      defaultUnitPriceMinor: r(3) ? 84 * r(900) : r(70000), currency: r(6) ? 'CHF' : 'EUR', idempotencyKey: `i${i}`,
    }).item.id;
    for (const unit of ['Karton', 'Palette']) if (r(3)) w.run('item_unit_set', { itemId: id, unit, num: pick([12, 6, 7, 5]), den: pick([1, 1, 2]), idempotencyKey: w.key('u') });
    const patch = { ...(r(4) ? { priceGroup: pick(['A', 'B']) } : {}), ...(r(2) ? { creditPriceMinor: 84 * r(500) } : {}) };
    if (Object.keys(patch).length > 0) w.run('update_item', { itemId: id, patch });
    if (!r(3)) w.run('update_item', { itemId: id, patch: { unitPrice: 'Karton' } });
    return id;
  });
  for (let k = 0; k < 2; k += 1) {
    const id = w.must('create_item', { name: `Set ${k}`, sku: `S${k}`, unit: 'piece', defaultUnitPriceMinor: 84 * r(900), defaultTaxCode: 'UST81', idempotencyKey: `k${k}` }).item.id;
    w.run('item_components_set', { itemId: id, components: [{ itemId: items[r(4)], quantityMilli: pick([1000, 3000, 1500]) }, { itemId: items[4 + r(4)], quantityMilli: 1000 }], idempotencyKey: `kc${k}` });
    w.run('update_item', { itemId: id, patch: { kitDiscountBp: 1000, priceGroup: pick(['A', 'B']) } });
    items.push(id);
  }
  const people = [['Gastro'], ['Handwerk', 'Gastro'], ['Gastro', 'Handwerk', 'Schule'], [], ['schule ']].map(
    (segments, i) => w.must('create_contact', { name: `Kundschaft ${i}`, partyRole: 'customer', segments, idempotencyKey: `c${i}` }).contact.id,
  );
  const made = w.must('warehouse_create', { code: 'N', name: 'Nord', idempotencyKey: 'wh' });
  const warehouseId = made.warehouse?.id ?? made.id;
  const scopes = [{ contactId: people[0] }, { contactId: people[1] }, { segment: 'Gastro' }, { segment: 'Handwerk' }, { segment: 'Schule' }, { warehouseId }];
  const lists = scopes.map((scope, i) => w.must('price_lists_upsert', { name: `Liste ${i}`, ...scope, idempotencyKey: `l${i}` }).priceList.id);

  for (let k = 0; k < 90; k += 1) {
    const validFrom = pick(DAYS);
    const row = {
      priceListId: pick(lists), validFrom, idempotencyKey: `p${k}`,
      ...(r(3) ? {} : { validTo: pick(DAYS.filter((d) => d >= validFrom)) }),
      ...(r(3) ? {} : { minQtyMilli: 1000 * pick([2, 5, 12]) }),
      ...(r(3) ? {} : { unit: pick(['Karton', 'Palette', 'piece', 'kg']) }),
      ...(r(9) ? {} : { currency: 'EUR' }),
    };
    const res = r(2)
      ? w.run('price_lists_set_group_price', { ...row, priceGroup: pick(['A', 'B']), ...pick([{ adjustBp: pick([-1000, -333, 1250]) }, { adjustMinor: 84 * (r(9) - 6) }, { priceMinor: 84 * r(300) }]) })
      : w.run('price_lists_set_price', { ...row, itemId: pick(items), priceMinor: 84 * r(700) });
    if (res.ok && !r(12)) {
      const id = (res.priceListItem ?? res.groupPrice).id;
      const status = pick(['pending', 'rejected']);
      for (const table of ['price_list_item', 'price_list_group_price']) w.store.db.prepare(`UPDATE ${table} SET status = ? WHERE id = ?`).run(status, id);
    }
  }
  // An older or imported book can hold rows that overlap; the writer of today refuses them (`price_rows_overlap`).
  w.store.db.prepare("UPDATE price_list_item SET valid_to = '2027-03-31' WHERE valid_to IS NOT NULL AND rowid % 2 = 0").run();
  // A switch turned off afterwards: the rows stay and stop counting.
  if (!r(5)) set('items.price.site_scope', 'off');
  if (!r(5)) set('items.units', 'off');
  return { w, r, pick, items, people, warehouseId, settings };
}

test('a calculator that sees only the rules meets price_resolve on every question', () => {
  const seen = { asked: 0, priced: 0, refused: 0, sources: new Set(), kinds: new Set(), states: new Set(), off: new Set(), marks: new Set() };
  for (let seed = 1; seed <= BOOKS; seed += 1) {
    const { w, r, pick, items, people, warehouseId, settings } = world(seed);
    const mainUnit = w.store.db.prepare('SELECT unit FROM item WHERE id = ?');
    for (let i = 0; i < QUESTIONS; i += 1) {
      const day = pick(DAYS);
      const contactId = r(6) ? pick(people) : undefined;
      const q = {
        itemId: pick(items),
        at: pick([day, day, shift(day, -1), shift(day, 1)]),
        quantityMilli: pick([1000, 1999, 2000, 5000, 12000, 60000, 417]),
        ...(contactId !== undefined ? { contactId } : {}),
        ...(settings['items.units'] === 'on' && !r(2) ? { unit: pick(['Karton', 'Palette', 'piece', 'kg', 'g']) } : {}),
        ...(r(3) ? {} : { warehouseId }),
        ...(r(5) ? {} : { forCredit: true }),
      };
      const { rules } = w.must('price_rules_list', { itemId: q.itemId, ...(contactId !== undefined ? { contactId } : {}) });
      // Without a customer no customer's and no segment's row may be used.
      const mine = contactId === undefined ? rules.filter((x) => x.who.contactId === undefined && x.who.segment === undefined) : rules;
      for (const x of rules) {
        seen.kinds.add(x.kind); seen.states.add(x.state); (x.off ?? []).forEach((k) => seen.off.add(k));
        if (x.unread) seen.marks.add('unread');
        for (const k of ['writtenTo', 'writtenFrom', 'except']) if (x[k]) seen.marks.add(k);
        if (x.bp && x.parts) seen.marks.add('discounted set');
        if (contactId !== undefined && x.who.contactId !== undefined) assert.equal(x.who.contactId, contactId, "nobody else's list");
      }
      const res = w.run('price_resolve', q);
      let mineIs;
      try {
        const a = calculate(w, mine, q, { mainUnit: mainUnit.get(q.itemId).unit, segments: contactId === undefined ? [] : segmentsOfContact(w.ctx, contactId).map(segmentKey), settings });
        mineIs = [a.p, a.c, a.s];
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        mineIs = 'refused';
      }
      assert.deepEqual(mineIs, res.ok ? [res.priceMinor, res.currency, res.source] : 'refused', `book ${seed}, question ${i}: ${JSON.stringify(q)} ${res.error ?? ''}`);
      seen.asked += 1;
      if (res.ok) { seen.priced += 1; seen.sources.add(res.source); } else seen.refused += 1;
    }
  }
  // The books reached what they were made for.
  assert.equal(seen.asked, BOOKS * QUESTIONS);
  assert.ok(seen.priced > seen.asked / 2, `${seen.priced} priced`);
  assert.ok(seen.refused > 50, `${seen.refused} refused`);
  assert.deepEqual([...seen.sources].sort(), ['base', 'contact', 'credit', 'segment', 'site']);
  assert.deepEqual([...seen.kinds].sort(), ['amount', 'percent', 'price', 'sum']);
  assert.deepEqual([...seen.states].sort(), ['live', 'rejected', 'replaced', 'waiting']);
  assert.ok(seen.off.has('items.units') && seen.off.has('items.price.site_scope'));
  assert.deepEqual([...seen.marks].sort(), ['discounted set', 'except', 'unread', 'writtenFrom', 'writtenTo']);
});
