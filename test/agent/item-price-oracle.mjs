// @ts-nocheck
/**
 * The measured table behind `item-price-unit-oracle-*.test.mjs` (paper: docs/planning/lane-rulings/unit-pins-paper.md).
 *
 * An agent drafts one item change, a unit moves, a person approves. Whether the approval had to ask again is decided by
 * the PRICES the engine answers with and without the move, never by the code of the pin: a field, a kind of item or a
 * way to read a unit that the pin forgets shows up as a wrong price that was approved. Invented data only.
 */
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolvePriceDetailed } from '../../dist/core/sales/priceLists.js';
import { unitsOf } from '../../dist/core/sales/priceGuard.js';
import { stockUnitOf, unitFactor, unitsOn } from '../../dist/core/sales/itemUnits.js';
import { UPSERT_FIELDS } from '../../dist/core/sales/index.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

/**
 * Every field the verbs take, with a value that changes the item. `price`: it says what a price means. `kit`: a discount off
 * the sum of a set. `free`: no unit has a say in it. A field missing here fails the test, so a new one is judged.
 */
const FIELDS = {
  name: ['free', 'Neu'],
  description: ['free', 'Text'],
  note: ['free', 'Notiz'],
  status: ['free', 'draft'],
  sku: ['free', 'NEU-1'],
  categoryId: ['free', (w) => w.category],
  commissionGroup: ['free', 'K'],
  saleBlockReason: ['free', 'Grund'],
  defaultTaxCode: ['free', 'none'],
  revenueAccountId: ['free', (w) => w.account('income')],
  expenseAccountId: ['free', (w) => w.account('expense')],
  purchaseTaxCode: ['free', 'none'],
  kind: ['free', 'service'],
  costPriceMinor: ['free', 77],
  trackStock: ['free', true],
  reorderPointQty: ['free', 5],
  stockType: ['free', 'stock'],
  isSold: ['free', false],
  isPurchased: ['free', false],
  saleBlock: ['free', 'warn'],
  defaultUnitPriceMinor: ['price', 120000],
  creditPriceMinor: ['price', 80000],
  currency: ['price', 'EUR'],
  unit: ['price', 'kg'],
  unitPrice: ['price', 'box'],
  unitSales: ['price', 'box'],
  unitPurchase: ['price', 'box'],
  unitShip: ['price', 'box'],
  priceGroup: ['price', 'B'],
  discountGroup: ['price', 'D'],
  kitDiscountBp: ['kit', 1000],
};
/** More than one field at once, and the values that clear one. The main unit stays on every item here, which all have sizes: `unit` is crossed in item-price-unit-pin.test.mjs. */
const MORE = {
  update_item: [{ unitPrice: null }, { unit: null }, { priceGroup: null }, { unitPrice: 'box', priceGroup: 'B' }, { kitDiscountBp: 1000, note: 'x' }],
  items_upsert: [{ defaultUnitPriceMinor: 110000, currency: 'EUR' }],
  items_bulk_update: [{ currency: 'EUR', defaultUnitPriceMinor: 120000 }],
};

const camel = (k) => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const kindOf = (patch) => (Object.keys(patch).some((k) => FIELDS[k][0] === 'price') ? 'price' : Object.keys(patch).some((k) => FIELDS[k][0] === 'kit') ? 'kit' : 'free');

export function world() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Muster GmbH', 'po');
  const { db } = deps.store;
  const ctx = { ...deps, workspaceId };
  let n = 0;
  const run = (verb, input = {}) => getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const set = (key, value) => must('settings_set', { key, value });
  const factor = (itemId, unit, num) => must('item_unit_set', { itemId, unit, num, den: 1, reason: 'neu gepackt' });
  const table = (fromUnit, toUnit, num) => must('unit_conversion_set', { fromUnit, toUnit, num, den: 1, reason: 'neu gewogen' });
  set('items.units', 'on');
  set('items.units_by_company', 'on');
  set('items.price.credit', 'own');
  table('crate', 'piece', 10);
  table('crate', 'kg', 5);

  // One customer and one list per kind of row: on one list they would hide each other. Each on a unit of its own too: two
  // rows per box hid from this table that a drafted currency lets one of them price for the first time (critic, round 4).
  const lists = {};
  for (const kind of ['percent', 'amount', 'fixed']) {
    const contactId = must('create_contact', { name: `Kundin ${kind}`, partyRole: 'customer' }).contact.id;
    lists[kind] = { contactId, id: must('price_lists_upsert', { name: kind, contactId }).priceList.id };
  }
  for (const priceGroup of ['A', 'B']) {
    const row = (kind, terms) => must('price_lists_set_group_price', { priceListId: lists[kind].id, priceGroup, validFrom: '2026-01-01', ...terms });
    row('percent', { unit: 'pack', adjustBp: priceGroup === 'A' ? -1000 : -2000 });
    row('amount', { unit: 'bag', adjustMinor: priceGroup === 'A' ? -1000 : -2000 });
    row('fixed', { unit: 'box', priceMinor: priceGroup === 'A' ? 500000 : 400000 });
  }

  const items = {};
  const make = (sku, patch = {}, price = 60000) => {
    const id = must('create_item', { name: `Ding ${sku}`, sku, unit: 'piece', defaultUnitPriceMinor: price }).item.id;
    factor(id, 'pack', 10);
    factor(id, 'box', 20);
    factor(id, 'bag', 5);
    if (Object.keys(patch).length > 0) must('update_item', { itemId: id, patch });
    return (items[sku] = id);
  };
  const G = { priceGroup: 'A' };
  make('PIECE', { creditPriceMinor: 4000 }, 6000);
  make('PIECE-G', { creditPriceMinor: 4000, ...G }, 6000);
  make('PACK', { unitPrice: 'pack', creditPriceMinor: 40000 });
  make('PACK-G', { unitPrice: 'pack', creditPriceMinor: 40000, ...G });
  make('CRATE', { unitPrice: 'crate' });
  make('PACK-ROW', { unitPrice: 'pack' });
  must('price_lists_set_price', { priceListId: lists.fixed.id, itemId: items['PACK-ROW'], unit: 'box', priceMinor: 700000, validFrom: '2026-01-01' });
  must('price_lists_set_price', { priceListId: lists.amount.id, itemId: items['PACK-ROW'], unit: 'bag', priceMinor: 150000, validFrom: '2026-01-01' });
  // A set has two parts, each priced in a unit of its own.
  const part = make('TEIL', { unitPrice: 'pack' });
  const partEur = make('TEIL-EUR', { unitPrice: 'pack' });
  const second = make('ZWEITER', { unitPrice: 'bag' }, 30000);
  const secondEur = make('ZWEITER-EUR', { unitPrice: 'bag' }, 30000);
  // The second set's component is already in the currency a draft names: else both sides would only refuse.
  for (const [sku, parts, patch] of [['SET', [part, second], {}], ['SET-G', [part, second], G], ['SET-EUR', [partEur, secondEur], {}], ['SET-EUR-G', [partEur, secondEur], G]]) {
    make(sku, { kitDiscountBp: 500, ...patch }, 9000);
    must('item_components_set', { itemId: items[sku], components: parts.map((itemId) => ({ itemId, quantityMilli: 1000 })) });
  }
  for (const itemId of [partEur, secondEur]) must('update_item', { itemId, patch: { currency: 'EUR' } });
  const stranger = make('FREMD', { unitPrice: 'pack' });

  const category = must('item_categories_upsert', { name: 'Kleinteile' });
  const w = {
    deps, workspaceId, ctx, db, run, must, set, factor, table, lists, items, part, partEur, second, secondEur, stranger,
    category: category.category?.id ?? category.id,
    account: (type) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND type = ? ORDER BY number LIMIT 1').get(workspaceId, type).id,
    draft: (verb, input) => handleRest(verb, { workspaceId, idempotencyKey: `a${(n += 1)}`, ...input }, { ...deps, actor: 'agent' }).body,
    row: (id) => db.prepare('SELECT * FROM item WHERE id = ?').get(id),
  };
  return w;
}

/** The moves between the draft and the approval. */
const pointer = (w, id) => w.must('update_item', { itemId: id, patch: { unitPrice: w.row(id).unit_price === 'box' ? null : 'box' } });
const MOVES = {
  'the pack': (w, id) => w.factor(id, 'pack', 20),
  'the box': (w, id) => w.factor(id, 'box', 40),
  'the bag': (w, id) => w.factor(id, 'bag', 10),
  'the company table': (w) => (w.table('crate', 'piece', 20), w.table('crate', 'kg', 10)),
  'items.units off': (w) => w.set('items.units', 'off'),
  'items.units_by_company off': (w) => w.set('items.units_by_company', 'off'),
  'the price pointer': pointer,
  'the pack of the component': (w) => (w.factor(w.part, 'pack', 20), w.factor(w.partEur, 'pack', 20)),
  'the price pointer of the component': (w) => (pointer(w, w.part), pointer(w, w.partEur)),
  'the box of the component': (w) => (w.factor(w.part, 'box', 40), w.factor(w.partEur, 'box', 40)),
  'the bag of the second component': (w) => (w.factor(w.second, 'bag', 10), w.factor(w.secondEur, 'bag', 10)),
  'a stranger': (w) => (w.factor(w.stranger, 'pack', 20), w.factor(w.stranger, 'box', 40)),
};
const ONLY_SETS = new Set(['the pack of the component', 'the price pointer of the component', 'the box of the component', 'the bag of the second component']);
/** A field no price depends on is crossed with these alone. */
const FREE_MOVES = new Set(['the pack', 'the box', 'the pack of the component', 'items.units off']);

const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));

/** THE PRICE CONTENT: what one stock unit costs, by every unit the item is sold in, per customer and as a credit. */
function content(w, itemId) {
  const out = {};
  const stock = stockUnitOf(w.ctx, itemId);
  const asks = { base: {}, credit: { forCredit: true } };
  for (const [kind, l] of Object.entries(w.lists)) asks[kind] = { contactId: l.contactId };
  for (const unit of unitsOf(w.ctx, itemId)) {
    const f = unitFactor(w.ctx, itemId, unit, { at: '2026-12-01' }) ?? { num: 1, den: 1 };
    for (const [ask, input] of Object.entries(asks)) {
      const r = resolvePriceDetailed(w.ctx, { itemId, ...(unit === null ? {} : { unit }), at: '2026-12-01', ...input });
      const key = `${ask} per ${unit === stock ? 'stock unit' : unit}`;
      if (!r.ok) out[key] = { refused: r.error };
      else {
        const [a, b] = [r.priceMinor * f.den, f.num];
        const g = gcd(a, b) || 1;
        out[key] = { price: `${a / g}/${b / g} ${r.currency} per ${stock}` };
      }
    }
  }
  return out;
}

/**
 * The factor of every unit the item names as the draft leaves it, and its parts at every depth (the paper's rule): four
 * pointers, and each row of the item and of its group. Stated from the book, one item at a time.
 */
function namedUnits(w, itemId, patch, seen = new Set()) {
  if (seen.has(itemId)) return '';
  seen.add(itemId);
  const after = { ...w.row(itemId) };
  for (const [k, v] of Object.entries(patch)) after[k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = v;
  const units = [after.unit_price, after.unit_sales, after.unit_purchase, after.unit_ship].filter(Boolean);
  units.push(...w.db.prepare('SELECT unit FROM price_list_item WHERE item_id = ? AND unit IS NOT NULL').pluck().all(itemId));
  units.push(...w.db.prepare('SELECT unit FROM price_list_group_price WHERE price_group = ? AND unit IS NOT NULL').pluck().all(after.price_group));
  const on = unitsOn(w.ctx);
  const own = units.sort().map((u) => `${u} ${JSON.stringify(on || u === after.unit ? (unitFactor(w.ctx, itemId, u, { at: '2026-12-01', stockUnit: after.unit }) ?? 'unknown') : 'switched off')}`);
  const parts = w.db.prepare('SELECT component_item_id FROM item_component WHERE set_item_id = ? ORDER BY 1').pluck().all(itemId);
  return [...own, ...parts.map((id) => `(${namedUnits(w, id, {}, seen)})`)].join();
}

/** The facts of the paper's section 3, each stated from the book, for the cautious rules and the coverage count. */
function facts(w, itemId, patch) {
  const row = w.row(itemId);
  const on = unitsOn(w.ctx);
  const left = 'unit' in patch ? patch.unit : row.unit;
  const f = (id, unit, stock) => (unit === null || unit === stock ? '1' : on ? JSON.stringify(unitFactor(w.ctx, id, unit, { at: '2026-12-01', stockUnit: stock }) ?? null) : 'off');
  const group = 'priceGroup' in patch ? patch.priceGroup : row.price_group;
  const rows = group === null ? [] : w.db.prepare('SELECT DISTINCT unit, adjust_minor IS NOT NULL AS amount FROM price_list_group_price WHERE price_group = ? AND unit IS NOT NULL').all(group);
  const own = w.db.prepare('SELECT DISTINCT unit FROM price_list_item WHERE item_id = ? AND unit IS NOT NULL').all(itemId);
  const parts = w.db.prepare('SELECT i.id, i.unit, i.unit_price, i.default_unit_price_minor AS p FROM item_component c JOIN item i ON i.id = c.component_item_id WHERE c.set_item_id = ?').all(itemId);
  const named = ['unitPrice', 'unitSales', 'unitPurchase', 'unitShip'].map((k) => patch[k]).filter((u) => typeof u === 'string');
  return {
    item: JSON.stringify(row),
    R1: 'unitPrice' in patch ? '' : `${on ? row.unit_price : null} ${f(itemId, on ? row.unit_price : null, left)}`,
    R2: named.map((u) => f(itemId, u, left)).join(),
    named: namedUnits(w, itemId, patch),
    R3: parts.map((p) => `${on ? p.unit_price : null} ${p.p} ${f(p.id, on ? p.unit_price : null, p.unit)}`).join(),
    R4: rows.filter((r) => r.amount).map((r) => f(itemId, r.unit, left)).join(),
    R5: [...rows, ...('unit' in patch ? own : [])].map((r) => f(itemId, r.unit, left)).join(),
    isSet: parts.length > 0,
  };
}

/** Which facts may turn a draft of this kind stale although no price it changes moved. */
function allowed(patch, mode, before, after) {
  const moved = (r) => before[r] !== after[r];
  return moved('item') || (kindOf(patch) !== 'free' && (moved('named') || (before.isSet && mode !== 'own' && moved('R3'))));
}

/** A refusal that says a part cannot be ASKED, and nothing about the drafted price. */
const NOT_ASKED = new Set(['setting_off', 'unit_factor_invalid', 'unit_conversion_inexact']);
/** An approval that says no in another word than `vorschlag_stale`, with nothing written. */
const ALSO_NO = new Set(['setting_off', 'stale_selection']);

/** The parts of the price the draft changes and the move changes again. */
function wrong(v0, v1, v2) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const parts = Object.keys(v1).filter((k) => !same(v0[k], v1[k]) && !same(v1[k], v2[k]));
  // The unit the price is stated in has lost its factor: the piece itself can no longer be priced.
  const lost = v1['base per stock unit']?.price !== undefined && v2['base per stock unit']?.refused === 'unit_factor_invalid';
  const asked = (v) => v !== undefined && !NOT_ASKED.has(v.refused);
  return lost ? parts : parts.filter((k) => asked(v1[k]) && asked(v2[k]));
}

/** The drafts of one verb: every field it takes, and a few pairs. */
function patchesOf(w, verb) {
  const declared = Object.keys(getAction('update_item').inputSchema.properties.patch.properties);
  const fields = verb === 'update_item' ? declared : [...UPSERT_FIELDS];
  for (const f of fields) assert.ok(FIELDS[f] !== undefined, `${verb} takes ${f}: say in FIELDS whether a unit has a say in it`);
  const value = (v) => (typeof v === 'function' ? v(w) : v);
  return [...fields.map((f) => ({ [f]: value(FIELDS[f][1]) })), ...MORE[verb]];
}

/**
 * Run the table for one verb and one kit mode over the named items. Answers the approvals that were wrong, the stale answers
 * no rule explains, and per way to read a unit how often it had to ask again and how often a draft of its kind ran.
 */
export async function table(verb, mode, skus) {
  const w = world();
  w.set('items.price.kit_mode', mode);
  const { db } = w;
  const back = (fn) => {
    db.exec('BEGIN');
    try {
      return fn();
    } finally {
      db.exec('ROLLBACK');
    }
  };
  const result = { cells: 0, wrongly: [], unexplained: [], stale: {}, ran: {} };
  const count = (to, before, after, patch) => {
    for (const r of ['R1', 'R2', 'R3', 'R4', 'R5']) if (after === null ? before[r] !== '' : before[r] !== after[r]) to[r] = (to[r] ?? 0) + (kindOf(patch) === 'free' ? 0 : 1);
  };
  for (const sku of skus) {
    const itemId = w.items[sku];
    for (const patch of patchesOf(w, verb)) {
      let drafted = patch;
      /** The input of the verb; for the way back a person's upsert first, whose old values the draft then restores. */
      const input = () => {
        if (verb === 'update_item') return { itemId, patch };
        if (verb === 'items_upsert') return { items: [{ sku, ...patch }] };
        const act = w.run('items_upsert', { items: [{ sku, ...patch }] });
        if (act.ok !== true || act.actId === null || act.results?.[0]?.ok !== true) return null;
        const changes = JSON.parse(db.prepare('SELECT changes_json AS j FROM item_bulk_act WHERE id = ?').get(act.actId).j);
        drafted = Object.fromEntries(Object.entries(changes[0].before).map(([k, v]) => [camel(k), v]));
        for (const k of Object.keys(drafted)) if (FIELDS[k] === undefined) delete drafted[k];
        return { revertOf: act.actId, digest: w.run('items_bulk_update', { revertOf: act.actId, dryRun: true }).digest };
      };
      const did = (r) => r.ok === true && (r.results?.[0]?.ok ?? true) === true;
      const calm = back(() => {
        const args = input();
        if (args === null) return null;
        const v0 = content(w, itemId);
        return did(w.run(verb, args)) ? { v0, v1: content(w, itemId) } : null;
      });
      gc();
      await new Promise((done) => setImmediate(done));
      if (calm === null) continue; // the verb refuses this change of this item, with or without a move
      for (const [why, move] of Object.entries(MOVES)) {
        if (ONLY_SETS.has(why) && !sku.startsWith('SET')) continue;
        if (kindOf(drafted) === 'free' && !FREE_MOVES.has(why)) continue;
        back(() => {
          const args = input();
          const card = w.draft(verb, args);
          assert.equal(card.drafted, true, `${verb} ${JSON.stringify(patch)}: ${JSON.stringify(card).slice(0, 300)}`);
          const before = facts(w, itemId, drafted);
          move(w, itemId);
          const after = facts(w, itemId, drafted);
          const rows = JSON.stringify(db.prepare('SELECT * FROM item ORDER BY id').all());
          const answer = w.run('approve_drafted_action', { actionId: card.actionId });
          const at = `${verb} ${JSON.stringify(drafted)} on ${sku}, kit_mode ${mode}, moved: ${why}`;
          result.cells += 1;
          if (answer.ok === true) {
            const parts = wrong(calm.v0, calm.v1, content(w, itemId));
            if (parts.length > 0) result.wrongly.push(`${at}: ${parts[0]}`);
            else count(result.ran, before, null, drafted);
            return;
          }
          assert.equal(JSON.stringify(db.prepare('SELECT * FROM item ORDER BY id').all()), rows, `${at}: nothing was written`);
          assert.ok(answer.error === 'vorschlag_stale' || ALSO_NO.has(answer.error), `${at}: ${JSON.stringify(answer).slice(0, 200)}`);
          // What the same act would have done, for the count and for a draft that asked again without a reason.
          const would = did(w.run(verb, args));
          const parts = would ? wrong(calm.v0, calm.v1, content(w, itemId)) : [];
          if (parts.length > 0) count(result.stale, before, after, drafted);
          else if (!allowed(drafted, mode, before, after) && answer.error === 'vorschlag_stale') result.unexplained.push(at);
        });
      }
      gc();
    }
  }
  return result;
}

/**
 * The tests of one file: no price is approved that the person did not see, no draft asks again without a reason, and
 * the table is not empty: each way to read a unit named here had to ask again at least once, and let a draft through.
 */
export function holds(test, verb, groups, ways) {
  const stale = {};
  const ran = {};
  const add = (to, from) => Object.entries(from).forEach(([k, n]) => (to[k] = (to[k] ?? 0) + n));
  for (const [mode, lots] of Object.entries(groups)) {
    for (const skus of lots) {
      test(`${verb}, kit_mode ${mode}, ${skus.join(', ')}: what is approved is the price that was shown`, async () => {
        const r = await table(verb, mode, skus);
        assert.ok(r.cells > 100, `${r.cells} cells`);
        assert.deepEqual(r.wrongly, [], 'approved at another price than the one shown');
        assert.deepEqual(r.unexplained, [], 'asked again although nothing it hangs on moved');
        add(stale, r.stale);
        add(ran, r.ran);
      });
    }
  }
  test(`${verb}: the table reaches every way to read a unit, on both sides`, () => {
    for (const way of ways) {
      assert.ok(stale[way] > 0, `${way} never had to ask again`);
      assert.ok(ran[way] > 0, `${way} never let a draft through`);
    }
  });
}
