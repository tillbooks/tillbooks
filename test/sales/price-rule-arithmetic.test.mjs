// @ts-nocheck
/**
 * D04.4a, proof (b) of spec D04 §4.9: a second price calculator against the engine.
 *
 * What it proves: over several hundred random questions in random synthetic books, a price tried with random drafts is
 * the price §4.9 describes, to the Rappen; the drafts that count are the ones the paper lets count, in the paper's
 * order; and every other draft is named with a reason that is true.
 *
 * The calculator below was written from the paper (§4.1, §4.2, §4.9) by somebody else than the author of the engine,
 * without reading the engine's rule arithmetic. When the two disagree, settle it on the paper, never by bending this
 * file. It takes one thing from the engine: the base price, from the answer of `price_explain` WITHOUT rules, which
 * `price-rules-parity.test.mjs` proves by itself. The case by case tests are in `price-rule-drafts.test.mjs`.
 *
 * Deterministic (a seeded generator), offline, invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

const BOOKS = 20;
const QUESTIONS = 90;
const RULES = 48;
const MAIN_DAY = '2026-07-16';
const DAYS = ['2026-07-14', '2026-07-15', MAIN_DAY, '2026-07-17', '2026-07-18'];

// ---------------------------------------------------------------------------------------------------------------------
// The calculator, from the paper. Fractions are [numerator, denominator], BigInt, denominator above 0.
// ---------------------------------------------------------------------------------------------------------------------

const big = (n) => BigInt(n);
const mul = ([a, b], [c, d]) => [a * c, b * d];
const div = ([a, b], [c, d]) => [a * d, b * c];
const add = ([a, b], [c, d]) => [a * d + c * b, b * d];
const cmp = ([a, b], [c, d]) => (a * d < c * b ? -1 : a * d > c * b ? 1 : 0);
const whole = (n) => [big(n), 1n];
const ZERO = whole(0);
/** To the next multiple of `step`, half away from zero (a price is never below 0, so half goes up). */
const roundTo = ([n, d], step) => ((2n * n + step * d) / (2n * step * d)) * step;

/** «A segment matches by segmentKey»: as the price lists do, whatever its case and the spaces around it. */
const sameSegment = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A merged contact is read as the one that is left. */
const survivor = (world, id) => {
  let at = id;
  while (world.mergedInto.has(at)) at = world.mergedInto.get(at);
  return at;
};

/** One unit in main units of the item; null is its main unit; undefined: the item lacks it. */
const factorOf = (item, unit) => (unit === null || unit === item.unit ? whole(1) : item.units.get(unit));

function hits(world, item, { axis, value }) {
  switch (axis) {
    case 'item': return value === item.id;
    case 'category': return item.categoryId !== null && (value === item.categoryId || value === world.parentOf.get(item.categoryId));
    case 'price_group': return value === item.priceGroup;
    case 'discount_group': return value === item.discountGroup;
    case 'supplier': return item.firstSupplier !== null && survivor(world, item.firstSupplier) === survivor(world, value);
    default: throw new Error(`axis ${axis}`);
  }
}

/** §4.9, 1: everything about the rule beside this question that keeps it out, before any price is worked out. */
function facts(world, rule, q, base) {
  const { item } = q;
  const out = new Set();
  const customer = q.contactId === null ? null : world.contacts.get(survivor(world, q.contactId));
  const isFor = ({ axis, value }) =>
    customer !== null && (axis === 'contact' ? survivor(world, value) === customer.id : customer.segments.some((s) => sameSegment(s, value)));
  if (!rule.whoAll && !rule.who.some(isFor)) out.add('not_this_customer');
  if (!rule.whatAll) {
    const axes = [...new Set(rule.what.map((v) => v.axis))];
    if (!axes.every((axis) => rule.what.some((v) => v.axis === axis && hits(world, item, v)))) out.add('not_this_item');
  }
  if (rule.except.some((v) => hits(world, item, v))) out.add('excluded');
  if (rule.validFrom !== null && q.at < rule.validFrom) out.add('not_yet');
  if (rule.validTo !== null && q.at > rule.validTo) out.add('ended');
  if (rule.kind !== 'percent') {
    if (factorOf(item, rule.unit) === undefined) out.add('other_unit');
    if (rule.currency !== base.currency) out.add('other_currency');
  }
  if (rule.scale !== null) {
    const s = factorOf(item, rule.scale.unit);
    if (s === undefined) out.add('other_unit');
    else if (reached(rule, q, base, s) === undefined) out.add('quantity');
  }
  return out;
}

/** The highest row with q x U >= row x S. */
function reached(rule, q, base, s) {
  const asked = mul(whole(base.quantityMilli), factorOf(q.item, base.unit));
  let best;
  for (const row of rule.scale.rows) if (cmp(asked, mul(whole(row.from), s)) >= 0 && (best === undefined || row.from > best.from)) best = row;
  return best;
}

/** §4.9, 2 to 7: the price, the rules that count in their order, and for every other rule the reasons that are true. */
function calculate(world, rules, q, base, settings) {
  const B = whole(base.priceMinor);
  const used = [];
  const why = new Map();
  const seen = { steps: [], sumIsNotChain: false };
  const all = rules.map((rule) => ({ rule, facts: facts(world, rule, q, base) }));
  // Two true facts about one rule (another customer AND over since yesterday): the paper leaves open which is named.
  for (const { rule, facts: f } of all) if (f.size > 0) why.set(rule.id, f);

  // 8: a return that takes the credit price is left alone by every rule.
  if (base.source === 'credit') {
    for (const { rule } of all) why.set(rule.id, new Set([...(why.get(rule.id) ?? []), 'return_price']));
    return { priceMinor: base.priceMinor, used, why, seen };
  }

  const U = factorOf(q.item, base.unit);
  const valueOf = (rule) => (rule.scale === null ? rule : reached(rule, q, base, factorOf(q.item, rule.scale.unit)));
  const inUnit = (rule) => div(mul(whole(valueOf(rule).valueMinor), U), factorOf(q.item, rule.unit));
  /** The price after one rule; a percent is taken of `basis`. Held at 0. */
  const after = (rule, P, basis) => {
    const next = rule.kind === 'price' ? inUnit(rule) : add(P, rule.kind === 'amount' ? inUnit(rule) : div(mul(basis, whole(valueOf(rule).valueBp)), whole(10000)));
    return cmp(next, ZERO) < 0 ? ZERO : next;
  };
  const heldAtZero = (rule) => rule.kind === 'amount' && cmp(add(P, inUnit(rule)), ZERO) < 0;
  /** Why a rule does not count on the price `P`, or null when it does. */
  const idle = (rule, P, next) => {
    const c = cmp(next, P);
    if (rule.kind === 'price') return c < 0 || (c === 0 && rule.net) ? null : c > 0 ? 'would_cost_more' : 'changes_nothing';
    return c === 0 ? 'changes_nothing' : null;
  };
  const older = (a, b) => a.age - b.age;

  let P = B;
  let net = false;
  const only = (rule, reason) => why.set(rule.id, new Set([reason]));
  for (const step of ['customer', 'discount', 'surcharge']) {
    const mode = step === 'surcharge' ? 'chain' : settings[step];
    const mine = all.filter((x) => x.rule.step === step);
    if (step === 'customer' && base.source === 'contact' && !settings.onOwn) {
      // A rule that does not fit anyway may be named by either.
      for (const { rule } of mine) why.set(rule.id, new Set([...(why.get(rule.id) ?? []), 'own_price']));
      continue;
    }
    let fit = mine.filter((x) => x.facts.size === 0).map((x) => x.rule).sort(older);
    if (net) {
      // Here too: a rule kept out by the net price and by a fact of its own may be named by either.
      for (const { rule } of mine) if (!rule.alsoOnNet) why.set(rule.id, new Set([...(why.get(rule.id) ?? []), 'net_price']));
      fit = fit.filter((r) => r.alsoOnNet);
    }
    const start = P;
    const count = { mode, step, used: 0, beaten: 0, tie: false };
    const win = (rule, next) => {
      used.push(rule.id);
      if (heldAtZero(rule)) seen.held = true;
      if (rule.net && cmp(next, P) === 0) seen.netEqual = true;
      if (rule.alsoOnNet && net) seen.alsoOnNet = true;
      count.used += 1;
      P = next;
      if (rule.net) net = true;
    };
    /** Of several, each on the same price: the lowest counts, a tie goes to the older one. */
    const lowest = (list) => {
      let best;
      const results = [];
      for (const rule of list) {
        const next = after(rule, start, start);
        const reason = idle(rule, start, next);
        if (reason !== null) { only(rule, reason); continue; }
        const c = best === undefined ? -1 : cmp(next, best.next);
        if (best !== undefined) { count.beaten += 1; if (c === 0) count.tie = true; }
        results.push({ rule, next });
        if (c < 0) best = { rule, next };
      }
      for (const r of results) if (r.rule !== best.rule) only(r.rule, cmp(r.next, best.next) === 0 ? 'same_price' : 'better_rule');
      if (best !== undefined) win(best.rule, best.next);
    };
    if (mode === 'best') lowest(fit);
    else {
      const prices = fit.filter((r) => r.kind === 'price');
      lowest(prices);
      // A price that lost to a net price in a chain: «better_rule» and «net_price» are both true of it.
      if (net) for (const rule of prices) if (!rule.alsoOnNet && why.has(rule.id)) why.get(rule.id).add('net_price');
      const basis = P;
      let chained = P;
      for (const rule of fit) {
        if (rule.kind === 'price') continue;
        if (net && !rule.alsoOnNet) { only(rule, 'net_price'); continue; }
        const next = after(rule, P, mode === 'sum' ? basis : P);
        chained = after(rule, chained, chained);
        const reason = idle(rule, P, next);
        if (reason !== null) only(rule, reason);
        else win(rule, next);
      }
      if (mode === 'sum' && roundTo(chained, 1n) !== roundTo(P, 1n)) seen.sumIsNotChain = true;
    }
    seen.steps.push(count);
  }

  // 4: untouched without a rule, else rounded once at the end.
  if (used.length === 0) return { priceMinor: base.priceMinor, used, why, seen };
  const rappen = roundTo(P, 1n);
  let result = rappen;
  seen.rappen = P[0] % P[1] !== 0n;
  seen.half = P[1] === 1n ? false : (2n * P[0]) % P[1] === 0n && P[0] % P[1] !== 0n;
  if (settings.five && base.currency === 'CHF') {
    const five = roundTo(P, 5n);
    const up = cmp(P, B) <= 0 && cmp([five, 1n], B) > 0;
    const down = cmp(P, B) >= 0 && cmp([five, 1n], B) < 0;
    const gone = five === 0n && cmp(P, ZERO) !== 0;
    if (!up && !down && !gone) result = five;
    seen.five = result !== rappen;
    seen.notUp = up;
    seen.notDown = down && !gone;
    seen.notGone = gone && !down && rappen !== 0n;
  }
  return { priceMinor: Number(result), used, why, seen };
}

// ---------------------------------------------------------------------------------------------------------------------
// Random books, drafts and questions.
// ---------------------------------------------------------------------------------------------------------------------

/** mulberry32 */
function generator(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const chance = (p) => next() < p;
  const pick = (list) => list[int(0, list.length - 1)];
  const shuffle = (list) => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i -= 1) { const j = int(0, i); [out[i], out[j]] = [out[j], out[i]]; }
    return out;
  };
  const some = (list, n) => shuffle(list).slice(0, n);
  return { int, chance, pick, shuffle, some };
}

const SEGMENTS = ['Gastro', 'Handel', 'Bäckerei', 'VIP'];
const spelled = (r, s) => r.pick([s, s.toLowerCase(), s.toUpperCase(), ` ${s} `, `${s.toLowerCase()}  `]);

function makeWorld(seed) {
  const r = generator(seed);
  const w = book({ name: `Muster Handel ${seed} GmbH` });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('s') });
  set('items.price.rules', 'on');
  // Without the unit model an item has one unit and lacks every other. Whether kg and g still know each other there is
  // not said in the paper, so such a book names only the item's own unit and units nobody has.
  const units = seed % 5 !== 0;
  if (units) set('items.units', 'on');
  const world = { r, w, set, units, mergedInto: new Map(), contacts: new Map(), parentOf: new Map(), items: [], suppliers: [], rules: [], log: [] };
  const merge = (from, to) => {
    w.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(to, from);
    world.mergedInto.set(from, to);
  };
  const contact = (name, partyRole, segments) => w.must('create_contact', { name, partyRole, segments, idempotencyKey: w.key('c') }).contact.id;

  for (let i = 0; i < 7; i += 1) {
    const segments = r.some(SEGMENTS, r.pick([0, 1, 1, 2])).map((s) => spelled(r, s));
    const id = contact(`Kundschaft ${i}`, 'customer', segments);
    world.contacts.set(id, { id, segments });
  }
  world.suppliers = [0, 1, 2, 3].map((i) => contact(`Lieferant ${i}`, 'vendor', []));

  const category = (name, parentId) => {
    const id = w.must('item_categories_upsert', { name, ...(parentId ? { parentId } : {}), idempotencyKey: w.key('k') }).category.id;
    world.parentOf.set(id, parentId ?? null);
    return id;
  };
  const roots = ['Elektro', 'Garten'].map((n) => category(n));
  const leaves = [category('Leitungen', roots[0]), category('Dosen', roots[0]), category('Pflanzen', roots[1])];
  const categories = [...roots, ...leaves];

  const prices = r.shuffle([0, 1, 2, 3333, 3700, 1998, 99_999_995, r.int(3, 40), r.int(200, 800) * 5 + 1, r.int(100, 9_999) * 1000]);
  prices.forEach((price, i) => {
    const unit = r.pick(['piece', 'piece', 'kg', 'g']);
    const currency = r.chance(0.2) ? 'EUR' : 'CHF';
    const item = { unit, currency, price, units: new Map(), categoryId: r.chance(0.75) ? r.pick(categories) : null, priceGroup: null, discountGroup: null, firstSupplier: null };
    item.id = w.must('create_item', { name: `Artikel ${i}`, sku: `A-${seed}-${i}`, unit, kind: 'product', currency, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }).item.id;
    if (i < 3 || r.chance(0.6)) item.priceGroup = ['G1', 'g1', 'G2'][i] ?? r.pick(['G1', 'g1', 'G2']);
    if (i < 2 || r.chance(0.6)) item.discountGroup = ['R1', 'R2'][i] ?? r.pick(['R1', 'R2']);
    const creditPriceMinor = r.chance(0.6) ? Math.floor(price * 0.7) : null;
    const patch = { ...(item.categoryId ? { categoryId: item.categoryId } : {}), ...(item.priceGroup ? { priceGroup: item.priceGroup } : {}), ...(item.discountGroup ? { discountGroup: item.discountGroup } : {}), ...(creditPriceMinor === null ? {} : { creditPriceMinor }) };
    if (Object.keys(patch).length > 0) w.must('update_item', { itemId: item.id, patch });
    if (units) {
      // The shared standard, then units of the item's own.
      if (unit === 'kg') item.units.set('g', [1n, 1000n]);
      if (unit === 'g') item.units.set('kg', [1000n, 1n]);
      for (const [name, choices] of [['Karton', [[12, 1], [10, 1], [25, 2]]], ['Dose', [[1, 3], [1, 4]]]]) {
        if (!r.chance(0.65)) continue;
        const [num, den] = r.pick(choices);
        w.must('item_unit_set', { itemId: item.id, unit: name, num, den, idempotencyKey: w.key('u') });
        item.units.set(name, [big(num), big(den)]);
      }
    }
    // The supplier of an item is the one with rank 1; one with only a second rank has none.
    r.some(world.suppliers, r.int(0, 3)).forEach((supplier, n) => {
      const rank = n + (r.chance(0.2) ? 2 : 1);
      if (n > 0 && item.lastRank >= rank) return;
      item.lastRank = rank;
      if (rank === 1) item.firstSupplier = supplier;
      w.store.db.prepare('INSERT INTO supplier_item_preference (workspace_id, item_id, supplier_contact_id, rank, updated_at) VALUES (?, ?, ?, ?, ?)').run(w.workspaceId, item.id, supplier, rank, MAIN_DAY);
    });
    world.items.push(item);
  });

  // Price lists: four customers with one of their own, one list of a segment.
  const ids = [...world.contacts.keys()];
  const lists = ids.slice(0, 4).map((contactId, i) => w.must('price_lists_upsert', { name: `Liste ${i}`, contactId, idempotencyKey: w.key('l') }).priceList.id);
  lists.push(w.must('price_lists_upsert', { name: 'Liste Segment', segment: spelled(r, 'Handel'), idempotencyKey: w.key('l') }).priceList.id);
  for (const priceListId of lists) {
    for (const item of r.some(world.items, 4)) {
      const unit = item.units.size > 0 && r.chance(0.3) ? r.pick([...item.units.keys()]) : null;
      w.must('price_lists_set_price', { priceListId, itemId: item.id, priceMinor: r.pick([5, 1250, 3700, 3700, Math.max(1, Math.floor(item.price * 0.9))]), currency: item.currency, validFrom: r.pick(['2026-01-01', MAIN_DAY]), ...(unit ? { unit } : {}), ...(r.chance(0.25) ? { minQtyMilli: 5000 } : {}), idempotencyKey: w.key('p') });
    }
  }

  // Drafts. Some name a contact that is merged only afterwards; some are begun early and finished last: `seq` counts from
  // the first version, so such a draft is older than its last change.
  const unitNames = units ? ['piece', 'kg', 'g', 'Karton', 'Dose'] : ['piece', 'Sack'];
  const later = [];
  for (let i = 0; i < RULES; i += 1) {
    const rule = randomRule(world, categories, unitNames, i);
    const { age, id: _none, ...stored } = rule;
    const input = Object.fromEntries(Object.entries(stored).filter(([, v]) => v !== null && v !== false && !(Array.isArray(v) && v.length === 0)));
    if (r.chance(0.12)) {
      const begun = w.must('price_rules_draft', { name: rule.name, idempotencyKey: w.key('r') }).rule;
      later.push(() => w.must('price_rules_draft', { id: begun.id, rev: begun.rev, ...input, idempotencyKey: w.key('r') }));
      rule.id = begun.id;
    } else rule.id = w.must('price_rules_draft', { ...input, idempotencyKey: w.key('r') }).rule.id;
    world.rules.push(rule);
  }
  for (const finish of r.shuffle(later)) finish();

  // Merges, one of them over two steps. The merged contacts keep segments and lists of their own, which must not count.
  merge(ids[1], ids[5]);
  merge(ids[5], ids[0]);
  merge(ids[4], ids[6]);
  merge(world.suppliers[1], world.suppliers[0]);
  return world;
}

function randomRule(world, categories, unitNames, age) {
  const { r, items } = world;
  const step = r.pick(['customer', 'customer', 'customer', 'discount', 'discount', 'discount', 'discount', 'surcharge', 'surcharge']);
  const kind = r.pick(step === 'surcharge' ? ['percent', 'amount'] : step === 'customer' ? ['percent', 'percent', 'amount', 'price', 'price'] : ['percent', 'percent', 'percent', 'amount', 'amount', 'price']);
  const rule = { id: null, age, name: `Regel ${age}`, step, kind, valueBp: null, valueMinor: null, currency: null, unit: null, whoAll: false, who: [], whatAll: false, what: [], except: [], scale: null, validFrom: null, validTo: null, net: false, alsoOnNet: r.chance(0.3) };

  if (step !== 'customer' && r.chance(0.7)) rule.whoAll = true;
  else if (r.chance(0.5)) rule.who = r.some([...world.contacts.keys()], r.int(1, 4)).map((value) => ({ axis: 'contact', value }));
  else {
    // A segment is known when a customer or a list carries it.
    const known = ['Handel', ...[...world.contacts.values()].flatMap((c) => c.segments.map((s) => SEGMENTS.find((x) => sameSegment(x, s))))];
    rule.who = r.some([...new Set(known)], r.int(1, 2)).map((s) => ({ axis: 'segment', value: spelled(r, s) }));
  }
  const values = (axis) => ({ item: items.map((i) => i.id), category: categories, price_group: ['G1', 'g1', 'G2'], discount_group: ['R1', 'R2'], supplier: world.suppliers })[axis];
  const on = (axis, n) => r.some(values(axis), n).map((value) => ({ axis, value }));
  const axes = ['item', 'category', 'price_group', 'discount_group', 'supplier'];
  if (r.chance(0.5)) rule.whatAll = true;
  else rule.what = r.shuffle(r.some(axes, r.pick([1, 1, 2, 2, 3])).flatMap((axis) => on(axis, axis === 'item' ? r.int(2, 6) : r.int(1, 2))));
  if (r.chance(0.2)) rule.except = r.some(axes, r.pick([1, 1, 2])).flatMap((axis) => on(axis, 1));

  const sign = step === 'surcharge' ? 1 : -1;
  const value = () => {
    if (kind === 'percent') return { valueBp: sign * (r.chance(0.06) ? r.pick([10_000, 9_999]) : r.pick([1, 1, 7, 50, 333, 500, 800, 1000, 1250, 2500, 3333, r.int(1, 4000)])) };
    if (kind === 'amount') return { valueMinor: sign * r.pick([1, 1, 2, 5, 33, 100, 200, r.int(1, 900)]) };
    if (r.chance(0.04)) return { valueMinor: 0 };
    const like = r.pick(items).price;
    return { valueMinor: r.pick([like, like, Math.floor(like * 0.95), Math.floor(like * 0.9), Math.floor(like * 0.8), Math.floor(like * 1.1), 3700]) };
  };
  if (kind !== 'percent') {
    rule.currency = r.chance(0.8) ? 'CHF' : 'EUR';
    if (r.chance(0.35)) rule.unit = r.pick(unitNames);
  }
  if (r.chance(0.35)) {
    const froms = r.some([1, 250, 500, 1000, 1001, 2000, 5000, 7500, 12_000, 50_000], r.int(1, 4));
    rule.scale = { ...(r.chance(0.6) ? { unit: r.pick(unitNames) } : { unit: null }), rows: froms.map((from) => ({ from, ...value() })) };
  } else Object.assign(rule, value());
  if (r.chance(0.3)) {
    const [a, b] = r.some(DAYS, 2).sort();
    if (r.chance(0.7)) rule.validFrom = a;
    if (rule.validFrom === null || r.chance(0.5)) rule.validTo = b;
  }
  if (step === 'customer' && kind === 'price') rule.net = r.chance(0.7);
  return rule;
}

function randomQuestion(world, base) {
  const { r } = world;
  // The tiny and the free ones are asked too, but not most of the time: there every discount ends at 0.00.
  const item = r.pick(r.chance(0.6) ? world.items.filter((x) => x.price > 1000) : world.items);
  const contactId = r.chance(0.85) ? r.pick([...world.contacts.keys()]) : null;
  const unit = item.units.size > 0 && r.chance(0.5) ? r.pick([...item.units.keys()]) : null;
  const q = { item, contactId, at: r.pick([MAIN_DAY, MAIN_DAY, ...DAYS]), unit, quantityMilli: r.pick([null, 1, 500, 1000, 5000, 12_000, r.int(1, 90_000)]), forCredit: r.chance(0.12) };
  // Often a quantity right at, or one thousandth beside, a row of some scale.
  const scale = r.pick(world.rules.filter((x) => x.scale !== null)).scale;
  const s = factorOf(item, scale.unit);
  if (s !== undefined && r.chance(0.5)) {
    const [n, d] = div(mul(whole(r.pick(scale.rows).from), s), factorOf(item, unit));
    const at = Number((n + d - 1n) / d) + r.pick([0, 0, -1, 1]);
    if (at > 0) q.quantityMilli = at;
  }
  const answer = base(q);
  // Up to 8 drafts in random order. Most of them fit (else hardly a question would combine two), some miss by one fact,
  // the rest are any.
  const n = r.pick([0, 1, 1, 1, 2, 2, 3, 4, 5, 6, 7, 8]);
  const missing = (k) => (answer.ok ? world.rules.filter((x) => facts(world, x, q, answer).size === k) : []);
  const chosen = new Set([...r.some(missing(0), Math.ceil(n * 0.7)), ...r.some(missing(1), Math.floor(n * 0.2))]);
  // Sometimes only the fine cases: a rule that moves the price by almost nothing, or names the very price it has.
  if (r.chance(0.12)) {
    const fine = missing(0).filter((x) => x.scale === null && (Math.abs(x.valueBp ?? x.valueMinor) === 1 || (x.kind === 'price' && x.valueMinor === answer.priceMinor)));
    if (fine.length > 0) return { q: { ...q, rules: r.some(fine, r.pick([1, 1, 2])) }, answer };
  }
  for (const x of r.shuffle(world.rules)) if (chosen.size < n) chosen.add(x);
  q.rules = r.shuffle([...chosen]);
  return { q, answer };
}

// ---------------------------------------------------------------------------------------------------------------------

test('a second calculator, written from the paper, meets every price and every reason', () => {
  const wrong = [];
  const seen = new Map();
  const count = (key) => seen.set(key, (seen.get(key) ?? 0) + 1);
  let questions = 0;

  for (let b = 1; b <= BOOKS; b += 1) {
    const world = makeWorld(b);
    const { r, w, set } = world;
    const settings = { customer: 'best', discount: 'best', onOwn: false, five: false, credit: 'same' };
    const ask = (q, contactId, rules) =>
      w.run('price_explain', {
        itemId: q.item.id, at: q.at, ...(contactId === null ? {} : { contactId }), ...(q.unit === null ? {} : { unit: q.unit }),
        ...(q.quantityMilli === null ? {} : { quantityMilli: q.quantityMilli }), ...(q.forCredit ? { forCredit: true } : {}), ...(rules ? { rules } : {}),
      });
    for (let i = 0; i < QUESTIONS; i += 1) {
      if (i % 4 === 0) {
        Object.assign(settings, { customer: r.pick(['best', 'chain', 'sum']), discount: r.pick(['best', 'chain', 'sum']), onOwn: r.chance(0.5), five: r.chance(0.6), credit: r.pick(['same', 'own']) });
        set('items.price.combine_customer', settings.customer);
        set('items.price.combine_discount', settings.discount);
        set('items.price.customer_discount_on_own', settings.onOwn ? 'yes' : 'no');
        set('items.price.round', settings.five ? 'five' : 'rappen');
        set('items.price.credit', settings.credit);
      }
      // 9: a merged contact is asked as his survivor, for the base price and for the rules.
      const { q, answer: base } = randomQuestion(world, (x) => ask(x, x.contactId === null ? null : survivor(world, x.contactId)));
      questions += 1;
      const ids = q.rules.map((x) => x.id);
      // An id named twice counts once.
      const got = ask(q, q.contactId, ids.length > 0 && r.chance(0.1) ? [...ids, ids[0]] : ids);
      const report = (what, expected, actual) =>
        wrong.push({ book: b, question: i, what, expected, actual, settings: { ...settings }, item: { ...q.item, units: [...q.item.units].map(([k, f]) => `${k} ${f.join('/')}`) }, contactId: q.contactId, at: q.at, unit: q.unit, quantityMilli: q.quantityMilli, base: base.ok ? { priceMinor: base.priceMinor, currency: base.currency, unit: base.unit, quantityMilli: base.quantityMilli, source: base.source } : base, rules: q.rules });

      if (ids.length === 0) {
        // «Without rules, or with an empty list, it answers exactly as today»: a merged contact too, as he is asked today.
        assert.deepEqual(got, ask(q, q.contactId));
        count('no rules');
        continue;
      }
      if (!base.ok) {
        // 8: the refusal of the resolver is the answer.
        count(`refused ${base.error}`);
        if (got.ok || got.error !== base.error) report('refusal', base.error, got);
        continue;
      }
      if (!got.ok) { report('answer', 'ok', got); continue; }
      const mine = calculate(world, q.rules, q, base, settings);
      if (got.priceMinor !== mine.priceMinor) report('priceMinor', mine.priceMinor, got.priceMinor);
      if (got.currency !== base.currency || got.unit !== base.unit) report('unit', [base.currency, base.unit], [got.currency, got.unit]);
      if (got.basePriceMinor !== base.priceMinor) report('basePriceMinor', base.priceMinor, got.basePriceMinor);
      const used = got.rules.filter((x) => x.used).map((x) => x.id);
      if (used.slice().sort().join() !== mine.used.slice().sort().join() || got.rules.length !== ids.length) report('used', mine.used, got.rules);
      const steps = got.steps.filter((s) => s.ruleId !== undefined).map((s) => s.ruleId);
      if (steps.join() !== mine.used.join()) report('order of the steps', mine.used, steps);
      const out = got.notUsed.filter((x) => x.source === 'rule');
      const expected = ids.filter((id) => !mine.used.includes(id));
      if (out.map((x) => x.ruleId).sort().join() !== expected.slice().sort().join()) report('notUsed', expected, out.map((x) => [x.ruleId, x.reason]));
      for (const { ruleId, reason } of out) {
        const accepted = mine.why.get(ruleId);
        if (accepted === undefined) continue;
        if (!accepted.has(reason)) report(`reason of ${ruleId}`, [...accepted], reason);
        // Only a reason that was the single true one proves anything about itself.
        else if (accepted.size === 1) count(`reason ${reason}`);
      }

      // What this question was a proof of.
      for (const id of mine.used) { const x = world.rules.find((y) => y.id === id); count(`${x.step} ${x.kind}`); if (x.scale) count('scale used'); if (x.net) count('net used'); }
      for (const s of mine.seen.steps) {
        if (s.mode === 'best' ? s.used === 1 && s.beaten > 0 : s.used > 1) count(`${s.step} ${s.mode} with two`);
        if (s.tie) count('tie');
      }
      if (mine.seen.sumIsNotChain) count('sum is not chain');
      for (const key of ['rappen', 'half', 'five', 'notUp', 'notDown', 'notGone']) if (mine.seen[key]) count(`rounding ${key}`);
      for (const key of ['held', 'netEqual', 'alsoOnNet']) if (mine.seen[key]) count(key);
      if (settings.five && base.currency === 'EUR' && mine.used.length > 0) count('five in EUR');
      if (world.mergedInto.has(q.contactId) && mine.used.length > 0) count('merged customer');
      if (mine.used.length > 0 && mine.used.some((id) => world.rules.find((x) => x.id === id).step === 'customer') && base.source === 'contact') count('customer discount on own price');
      count(`source ${base.source}`);
      for (const x of q.rules) {
        const s = x.scale === null ? undefined : factorOf(q.item, x.scale.unit);
        if (s === undefined) continue;
        const asked = mul(whole(base.quantityMilli), factorOf(q.item, base.unit));
        const other = cmp(s, factorOf(q.item, base.unit)) !== 0;
        for (const row of x.scale.rows) if (other && cmp(asked, mul(whole(row.from), s)) === 0) count('scale met exactly in another unit');
      }
    }
    w.store.db.close();
  }

  if (process.env.TILL_PRICE_ARITHMETIC_SHOW) console.log(questions, Object.fromEntries([...seen].sort()));
  assert.equal(wrong.length, 0, `${wrong.length} disagreements, the first: ${JSON.stringify(wrong.slice(0, 2), null, 1)}`);

  // The run must have reached what it claims to prove.
  const needed = [
    ...['better_rule', 'same_price', 'net_price', 'own_price', 'other_currency', 'would_cost_more', 'changes_nothing', 'other_unit', 'quantity', 'not_yet', 'ended', 'not_this_customer', 'not_this_item', 'excluded', 'return_price'].map((x) => `reason ${x}`),
    ...['customer percent', 'customer amount', 'customer price', 'discount percent', 'discount amount', 'discount price', 'surcharge percent', 'surcharge amount'],
    ...['customer', 'discount'].flatMap((s) => ['best', 'chain', 'sum'].map((m) => `${s} ${m} with two`)),
    'surcharge chain with two', 'sum is not chain', 'tie', 'net used', 'netEqual', 'alsoOnNet', 'held', 'scale used', 'scale met exactly in another unit',
    'rounding rappen', 'rounding half', 'rounding five', 'rounding notUp', 'rounding notDown', 'rounding notGone', 'five in EUR',
    'merged customer', 'customer discount on own price', 'no rules', 'refused unit_conversion_inexact',
    ...['base', 'contact', 'segment', 'credit'].map((s) => `source ${s}`),
  ];
  assert.deepEqual(needed.filter((key) => !seen.has(key)), []);
  assert.ok(questions >= 1800);
});
