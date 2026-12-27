// @ts-nocheck
/**
 * D04.4a (spec D04 §4.9): price rules as drafts, and prices tried with them. Case by case; the arithmetic over random
 * rules is `price-rule-arithmetic.test.mjs`, written by somebody else from the paper. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { book } from './so-w0-support.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DAY = '2026-07-16';

function shop({ on = true, ...shared } = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...shared });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('s') });
  if (on) set('items.price.rules', 'on');
  const item = (name, defaultUnitPriceMinor, patch) => {
    const id = w.must('create_item', { name, sku: `${name}-${w.workspaceId}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }).item.id;
    if (patch) w.must('update_item', { itemId: id, patch });
    return id;
  };
  const contact = (name, segments = [], partyRole = 'customer') => w.must('create_contact', { name, partyRole, segments, idempotencyKey: w.key('c') }).contact.id;
  const draft = (input) => w.run('price_rules_draft', { idempotencyKey: w.key('r'), ...input });
  /** A complete rule: for everybody on everything unless it says otherwise. */
  const rule = (name, input) => {
    const res = draft({ name, step: 'discount', kind: 'percent', ...(input.who ? {} : { whoAll: true }), ...(input.what ? {} : { whatAll: true }), ...input });
    assert.ok(res.ok, JSON.stringify(res));
    assert.deepEqual(res.rule.open, []);
    return res.rule;
  };
  const ask = (itemId, rules, q = {}) => w.run('price_explain', { itemId, at: DAY, ...q, ...(rules ? { rules: rules.map((r) => r.id ?? r) } : {}) });
  const price = (...a) => { const r = ask(...a); assert.ok(r.ok, JSON.stringify(r)); return r.priceMinor; };
  const why = (...a) => Object.fromEntries(ask(...a).notUsed.filter((n) => n.source === 'rule').map((n) => [n.name.de, n.reason]));
  return { w, set, item, contact, draft, rule, ask, price, why };
}

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('further units switched off: a rule in one counts no more than a price row in one', () => {
  const { w, set, item, rule, ask, price, why } = shop();
  const cable = item('Kabel', 1000);
  set('items.units', 'on');
  w.must('item_unit_set', { itemId: cable, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const less = rule('Karton', { kind: 'amount', valueMinor: -1200, currency: 'CHF', unit: 'Karton' });
  const from = rule('Menge', { valueBp: undefined, scale: { unit: 'Karton', rows: [{ from: 1000, valueBp: -500 }] } });
  const own = rule('Stück', { kind: 'amount', valueMinor: -50, currency: 'CHF', unit: 'piece' });
  assert.deepEqual([price(cable, [less]), price(cable, [from], { quantityMilli: 12000 }), price(cable, [own])], [900, 950, 950]);
  set('items.units', 'off');
  assert.deepEqual([price(cable, [less]), price(cable, [from], { quantityMilli: 12000 }), price(cable, [own])], [1000, 1000, 950]);
  assert.deepEqual(why(cable, [less, from], { quantityMilli: 12000 }), { Karton: 'other_unit', Menge: 'other_unit' });
  assert.equal(ask(cable, [less]).notUsed.find((n) => n.source === 'rule').words.de, 'Karton: weitere Einheiten sind ausgeschaltet');
});

test('a price beyond the whole numbers is refused, not shown', () => {
  const { item, rule, ask } = shop();
  const huge = item('Riese', 900_000_000_000_000);
  const more = rule('Zuschlag', { step: 'surcharge', valueBp: 100_000 });
  assert.deepEqual([ask(huge).priceMinor, ask(huge, [more]).error], [900_000_000_000_000, 'invalid_price']);
});

/** Who touches a rule, whatever the path or the SQL looks like: a table by its name, a module by its import, a function by its name. */
function touchesRules(text) {
  const c = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
  return {
    table: /\bprice_rule(_axis|_scale|_edit)?\b/i.test(c),
    code: /priceRule(Store|Try|Math)(\.[jt]s)?['"]/.test(c) || /\b(readPriceRule|listPriceRuleDrafts|getPriceRule|draftPriceRule|dropPriceRule|applyDrafts|namedDrafts|applyPriceRules)\b/.test(c),
  };
}

test('the walk: one writer, and nobody but price_explain and the list reads a rule', () => {
  const tables = [];
  const code = [];
  for (const file of sources(join(ROOT, 'src'))) {
    const t = touchesRules(readFileSync(file, 'utf8'));
    if (t.table) tables.push(relative(ROOT, file));
    if (t.code) code.push(relative(ROOT, file));
  }
  const sales = (names) => names.map((f) => `src/core/sales/${f}`);
  // The register of units, the one of restores and the year's list of what never waits (D334) name the table and read nothing of it.
  // The comparison with a backup names `price_rule_edit` to leave its rows out of the count, the rule itself is counted. It prices nothing.
  // The masked copy (`maskShape.ts`) names the columns whose value is not a name of a person. It prices nothing either.
  assert.deepEqual(tables.sort(), ['src/core/access/accessState.ts', 'src/core/checklists/yearDrafts.ts', 'src/core/data/backupChanges.ts', 'src/core/landscape/maskShape.ts', ...sales(['itemUnits.ts', 'priceRuleStore.ts', 'schema.ts'])]);
  assert.deepEqual(code.sort(), ['src/api/item-actions.ts', ...sales(['index.ts', 'priceExplain.ts', 'priceRuleMath.ts', 'priceRuleStore.ts', 'priceRuleTry.ts', 'priceRules.ts'])].sort());
  // It bites.
  for (const line of ["db.prepare('SELECT value_bp FROM price_rule WHERE id = ?')", 'INSERT OR REPLACE INTO price_rule (id)', 'delete from "price_rule_axis"', 'select * from PRICE_RULE']) assert.equal(touchesRules(line).table, true, line);
  for (const line of ["import { readPriceRule } from '../sales/priceRuleStore.js';", "import * as x from '../sales/priceRuleTry.js';", "import { getPriceRule } from '../sales/index.js';", "await import('./priceRuleMath')"]) assert.equal(touchesRules(line).code, true, line);
  assert.deepEqual(touchesRules("err('price_rule_open'); // readPriceRule and price_rule"), { table: false, code: false });
});

test('the figures of the module on paper', () => {
  const { set, item, rule, price } = shop();
  const cable = item('Kabel', 3700);
  const [five, eight] = [rule('A', { valueBp: -500 }), rule('B', { valueBp: -800 })];
  assert.equal(price(cable, [five, eight]), 3404);
  set('items.price.combine_discount', 'chain');
  assert.equal(price(cable, [five, eight]), 3234);
  set('items.price.combine_discount', 'sum');
  assert.equal(price(cable, [five, eight]), 3219);
  set('items.price.combine_discount', 'best');
  const colour = rule('Farbe', { step: 'surcharge', kind: 'amount', valueMinor: 200, currency: 'CHF' });
  assert.equal(price(cable, [five, eight, colour]), 3604);
  // Half a metre is asked at the price of a metre: 1.50 less 8 %.
  assert.equal(price(item('Schraube', 150), [eight]), 138);
});

test('off is today: no verb, no table, no key', () => {
  const { w, set, item, ask, draft, rule } = shop();
  const cable = item('Kabel', 3750);
  const before = ask(cable);
  const r = rule('Aktion', { valueBp: -1000 });
  assert.deepEqual(ask(cable), before);
  assert.deepEqual(ask(cable, []), before);
  assert.equal(w.must('price_resolve', { itemId: cable, at: DAY }).priceMinor, 3750);
  set('items.price.rules', 'off');
  assert.deepEqual(ask(cable), before);
  for (const res of [ask(cable, [r]), draft({ name: 'X' }), w.run('price_rules_get', { id: r.id }), w.run('price_rules_list', { state: 'draft' }), w.run('price_rules_drop', { id: r.id, rev: 1, idempotencyKey: 'd' })]) {
    assert.deepEqual([res.error, res.setting], ['setting_off', 'items.price.rules']);
  }
});

test('no document takes a draft', () => {
  const { w, item, contact, rule, price } = shop();
  const cable = item('Kabel', 3750);
  const anna = contact('Anna Muster');
  const r = rule('Aktion', { valueBp: -1000 });
  assert.equal(price(cable, [r]), 3375);
  const line = { itemId: cable, quantityMilli: 1000 };
  w.must('quotes_create', { contactId: anna, lines: [{ ...line, fillFromItem: true }], idempotencyKey: 'q' });
  w.must('sales_order_create', { contactId: anna, lines: [line], idempotencyKey: 'o' });
  assert.equal(w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line').get().p, 3750);
  assert.equal(w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line').get().p, 3750);
});

test('an unfinished draft is kept and says what it needs; nothing left out reads as everybody', () => {
  const { item, draft, ask } = shop();
  const cable = item('Kabel', 3750);
  let r = draft({ name: 'Frühling' }).rule;
  assert.deepEqual(r.open, ['step', 'kind', 'value', 'who', 'what']);
  assert.deepEqual([ask(cable, [r]).error, ask(cable, [r]).open], ['price_rule_open', r.open]);
  r = draft({ id: r.id, rev: r.rev, step: 'discount', kind: 'amount', valueMinor: -100, whatAll: true }).rule;
  assert.deepEqual([r.open, r.rev], [['currency', 'who'], 2]);
  r = draft({ id: r.id, rev: 2, currency: 'CHF', whoAll: true }).rule;
  assert.deepEqual([r.open, ask(cable, [r]).priceMinor], [[], 3650]);
  const stale = draft({ id: r.id, rev: 2, name: 'Sommer' });
  assert.deepEqual([stale.error, stale.rev], ['price_rule_changed', 3]);
});

test('a value that is gone opens the rule, a group nobody carries is said', () => {
  const { w, item, contact, rule, draft, ask } = shop();
  const cable = item('Kabel', 3750, { priceGroup: 'G1' });
  const category = w.must('item_categories_upsert', { name: 'Kabel', idempotencyKey: 'cat' });
  const categoryId = category.category.id;
  const r = rule('Aktion', { valueBp: -1000, except: [{ axis: 'category', value: categoryId }, { axis: 'price_group', value: 'G1' }], what: [{ axis: 'item', value: cable }] });
  assert.equal(ask(cable, [r]).notUsed.at(-1).reason, 'excluded');
  w.must('update_item', { itemId: cable, patch: { priceGroup: null } });
  assert.deepEqual(ask(cable, [r]).rules, [{ id: r.id, used: true, empty: [{ side: 'except', axis: 'price_group', value: 'G1' }] }]);
  w.store.db.prepare('DELETE FROM item_category WHERE id = ?').run(categoryId);
  assert.deepEqual([ask(cable, [r]).error, ask(cable, [r]).open], ['price_rule_open', ['value_gone']]);
  // It may be changed with the gone value still in it, or freed of it.
  const kept = draft({ id: r.id, rev: 1, name: 'Aktion 2' }).rule;
  assert.deepEqual(kept.gone, [{ side: 'except', axis: 'category', value: categoryId }]);
  const again = draft({ id: r.id, rev: 2, except: [{ axis: 'category', value: categoryId }] });
  assert.deepEqual([again.ok, again.rule?.gone], [true, kept.gone]);
  assert.deepEqual(draft({ id: r.id, rev: 3, except: null }).rule.open, []);
  // A segment only a merged contact still carries is one nobody carries.
  const [old, left] = [contact('Muster alt', ['Gastro']), contact('Muster neu')];
  const gastro = rule('Gastro', { valueBp: -1000, who: [{ axis: 'segment', value: 'Gastro' }] });
  assert.equal(gastro.empty, undefined);
  w.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(left, old);
  assert.deepEqual(ask(cable, [gastro]).rules[0].empty, [{ side: 'who', axis: 'segment', value: 'Gastro' }]);
});

test('whom and what: customers, segments, categories with those below, groups, the first supplier, exceptions', () => {
  const { w, item, contact, rule, why, price } = shop();
  const top = w.must('item_categories_upsert', { name: 'Elektro', idempotencyKey: 'k1' });
  const topId = top.category.id;
  const sub = w.must('item_categories_upsert', { name: 'Leitungen', parentId: topId, idempotencyKey: 'k2' });
  const subId = sub.category.id;
  const cable = item('Kabel', 1000, { categoryId: subId, priceGroup: 'G1', discountGroup: 'R1' });
  const other = item('Anderes', 1000, { priceGroup: 'g1', discountGroup: 'R2' });
  const [s1, s2] = [contact('Lieferant Eins', [], 'vendor'), contact('Lieferant Zwei', [], 'vendor')];
  w.store.db.prepare('INSERT INTO supplier_item_preference (workspace_id, item_id, supplier_contact_id, rank, updated_at) VALUES (?, ?, ?, ?, ?)').run(w.workspaceId, cable, s1, 1, DAY);
  w.store.db.prepare('INSERT INTO supplier_item_preference (workspace_id, item_id, supplier_contact_id, rank, updated_at) VALUES (?, ?, ?, ?, ?)').run(w.workspaceId, cable, s2, 2, DAY);
  const on = (axis, value) => rule(`${axis} ${value}`, { valueBp: -1000, what: [{ axis, value }] });
  const list = [on('item', cable), on('category', topId), on('category', subId), on('price_group', 'G1'), on('discount_group', 'R1'), on('supplier', s1)];
  for (const r of list) assert.deepEqual([price(cable, [r]), price(other, [r])], [900, 1000], r.name);
  assert.equal(price(cable, [on('supplier', s2)]), 1000);
  const both = rule('beides', { valueBp: -1000, what: [{ axis: 'price_group', value: 'G1' }, { axis: 'discount_group', value: 'R2' }] });
  assert.equal(price(cable, [both]), 1000);
  const either = rule('eines', { valueBp: -1000, what: [{ axis: 'discount_group', value: 'R1' }, { axis: 'discount_group', value: 'R2' }] });
  assert.deepEqual([price(cable, [either]), price(other, [either])], [900, 900]);
  const but = rule('ohne', { valueBp: -1000, except: [{ axis: 'supplier', value: s1 }] });
  assert.deepEqual([why(cable, [but]).ohne, price(other, [but])], ['excluded', 900]);

  const anna = contact('Anna Muster', [' Gastro ']);
  const beat = contact('Beat Beispiel', []);
  const named = rule('Anna', { step: 'customer', valueBp: -1000, who: [{ axis: 'contact', value: anna }] });
  const segment = rule('Gastro', { step: 'customer', valueBp: -500, who: [{ axis: 'segment', value: 'gastro' }] });
  assert.deepEqual([price(cable, [named, segment], { contactId: anna }), price(cable, [named, segment], { contactId: beat }), price(cable, [named, segment])], [900, 1000, 1000]);
  assert.deepEqual(why(cable, [named, segment]), { Anna: 'not_this_customer', Gastro: 'not_this_customer' });
});

test('a merged customer: base price and rules read the one contact that is left', () => {
  const { w, item, contact, rule, ask } = shop();
  const cable = item('Kabel', 1000);
  const [old, kept] = [contact('Muster alt'), contact('Muster neu')];
  const l = w.must('price_lists_upsert', { name: 'Neu', contactId: kept, idempotencyKey: 'l' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: l, itemId: cable, priceMinor: 900, validFrom: '2026-01-01', idempotencyKey: 'p' });
  w.store.db.prepare('UPDATE contact SET merged_into_id = ? WHERE id = ?').run(kept, old);
  const r = rule('Aktion', { valueBp: -1000, who: [{ axis: 'contact', value: old }] });
  for (const contactId of [old, kept]) {
    const res = ask(cable, [r], { contactId });
    assert.deepEqual([res.contactId, res.basePriceMinor, res.priceMinor, res.rules[0].actsOnOwnPrice], [kept, 900, 810, true]);
  }
});

test('the own price of a customer, net prices, returns, other currency, dates', () => {
  const { w, set, item, contact, rule, why, price } = shop();
  const cable = item('Kabel', 1000, { creditPriceMinor: 700 });
  const anna = contact('Anna Muster');
  const l = w.must('price_lists_upsert', { name: 'Anna', contactId: anna, idempotencyKey: 'l' }).priceList.id;
  const discount = rule('Kunde', { step: 'customer', valueBp: -1000, who: [{ axis: 'contact', value: anna }] });
  const promo = rule('Aktion', { valueBp: -2000 });
  const q = { contactId: anna };
  assert.equal(price(cable, [discount, promo], q), 720);
  const net = rule('Netto', { step: 'customer', kind: 'price', valueMinor: 1000, currency: 'CHF', net: true, who: [{ axis: 'contact', value: anna }] });
  assert.deepEqual([price(cable, [net, promo], q), why(cable, [net, promo], q)], [1000, { Aktion: 'net_price' }]);
  const always = rule('Trotzdem', { valueBp: -1000, alsoOnNet: true });
  assert.equal(price(cable, [net, promo, always], q), 900);
  assert.equal(why(cable, [rule('Euro', { kind: 'amount', valueMinor: -100, currency: 'EUR' })]).Euro, 'other_currency');
  assert.equal(why(cable, [rule('Teurer', { kind: 'price', valueMinor: 1100, currency: 'CHF' })]).Teurer, 'would_cost_more');
  assert.equal(why(cable, [rule('Gleich', { kind: 'price', valueMinor: 1000, currency: 'CHF' })]).Gleich, 'changes_nothing');
  const dated = rule('Juli', { valueBp: -1000, validFrom: '2026-07-01', validTo: '2026-07-31' });
  assert.deepEqual(['2026-06-30', '2026-07-01', '2026-07-31', '2026-08-01'].map((at) => price(cable, [dated], { at })), [1000, 900, 900, 1000]);
  const oneDay = rule('Ein Tag', { valueBp: -1000, validFrom: '2026-07-16', validTo: '2026-07-16' });
  assert.deepEqual(['2026-07-15', '2026-07-16', '2026-07-17'].map((at) => price(cable, [oneDay], { at })), [1000, 900, 1000]);
  assert.deepEqual([why(cable, [dated], { at: '2026-06-30' }), why(cable, [dated], { at: '2026-08-01' })], [{ Juli: 'not_yet' }, { Juli: 'ended' }]);
  w.must('price_lists_set_price', { priceListId: l, itemId: cable, priceMinor: 950, validFrom: '2026-01-01', idempotencyKey: 'p' });
  assert.deepEqual([price(cable, [discount, promo], q), why(cable, [discount, promo], q)], [760, { Kunde: 'own_price' }]);
  set('items.price.customer_discount_on_own', 'yes');
  assert.equal(price(cable, [discount, promo], q), 684);
  set('items.price.credit', 'own');
  assert.deepEqual([price(cable, [promo], { forCredit: true }), why(cable, [promo], { forCredit: true })], [700, { Aktion: 'return_price' }]);
});

test('scales: the row reached prices the whole quantity, in units of their own', () => {
  const { w, set, item, rule, why, price, ask } = shop();
  set('items.units', 'on');
  const cable = item('Kabel', 3700);
  const dose = item('Dose', 3700);
  w.must('item_unit_set', { itemId: cable, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const boxes = rule('ab 5 Karton', { kind: 'amount', currency: 'CHF', scale: { unit: 'Karton', rows: [{ from: 10000, valueMinor: -200 }, { from: 5000, valueMinor: -100 }] } });
  const at = (quantityMilli, unit) => price(cable, [boxes], { quantityMilli, ...(unit ? { unit } : {}) });
  assert.deepEqual([at(5000), at(59999), at(60000), at(120000)], [3700, 3700, 3600, 3500]);
  // The amount is per piece, the line in boxes: 12 times as much.
  assert.deepEqual([at(4999, 'Karton'), at(5000, 'Karton')], [44400, 43200]);
  assert.deepEqual([why(cable, [boxes]), why(dose, [boxes])], [{ 'ab 5 Karton': 'quantity' }, { 'ab 5 Karton': 'other_unit' }]);
  const step = ask(cable, [boxes], { quantityMilli: 5000, unit: 'Karton' }).steps.at(-1);
  assert.deepEqual([step.words.de, step.minQtyMilli], ['ab 5 Karton, ab 5 Karton: -1.00 pro piece (-12.00) = 432.00 pro Karton', 5000]);
  // Not reached: it says from how much on it begins, the first row of the scale.
  const short = ask(cable, [boxes]).notUsed.at(-1);
  assert.deepEqual([short.minQtyMilli, short.words.de], [5000, 'ab 5 Karton: ab 5 Karton']);
  const fixed = rule('Kartonpreis', { kind: 'price', valueMinor: 40000, currency: 'CHF', unit: 'Karton' });
  assert.equal(ask(cable, [fixed]).steps.at(-1).words.de, 'Kartonpreis: 400.00 pro Karton = 33.33 pro piece');
  // A line keeps the factor it was written with, a rule in its unit too.
  const less = rule('je Karton', { kind: 'amount', valueMinor: -1200, currency: 'CHF', unit: 'Karton' });
  const stamped = ask(cable, [less], { unit: 'Karton', unitNum: 6, unitDen: 1 });
  assert.deepEqual([stamped.basePriceMinor, stamped.priceMinor], [22200, 21000]);
});

test('rounding to five moves only what a rule moved, and never against it', () => {
  const { set, item, contact, rule, price, ask } = shop();
  set('items.price.round', 'five');
  const [odd, small, zero] = [item('Krumm', 3333), item('Klein', 2), item('Gratis', 0)];
  const [tiny, five, up] = [rule('A', { valueBp: -1 }), rule('B', { valueBp: -500 }), rule('C', { step: 'surcharge', valueBp: 1 })];
  assert.equal(price(odd), 3333);
  assert.equal(price(odd, [rule('teurer', { kind: 'price', valueMinor: 9999, currency: 'CHF' })]), 3333);
  assert.deepEqual([price(odd, [tiny]), price(odd, [five]), price(odd, [up])], [3333, 3165, 3335]);
  assert.deepEqual([price(small, [five]), price(zero, [five])], [2, 0]);
  // A net price equal to the price so far counts and moves nothing: no rounding makes it dearer or cheaper.
  const anna = contact('Anna Muster');
  for (const amount of [3703, 3702]) {
    const same = rule(`Netto ${amount}`, { step: 'customer', kind: 'price', valueMinor: amount, currency: 'CHF', net: true, who: [{ axis: 'contact', value: anna }] });
    const res = ask(item(`Artikel ${amount}`, amount), [same], { contactId: anna });
    assert.deepEqual([res.priceMinor, res.rules[0].used], [amount, true]);
  }
  assert.deepEqual(ask(odd, [five]).steps.slice(-2).map((s) => [s.step, s.afterMinor, s.words.de]), [['discount', 3166, 'B: -5 % (-1.67) = 31.66 pro piece'], ['round', 3165, 'Auf 5 Rappen gerundet: 31.65 pro piece']]);
});

test('the steps add up and are numbered on', () => {
  const { item, contact, rule, ask } = shop();
  const cable = item('Kabel', 3700);
  const anna = contact('Anna Muster');
  const list = [rule('Farbe', { step: 'surcharge', kind: 'amount', valueMinor: 200, currency: 'CHF' }), rule('Aktion', { valueBp: -500 }), rule('Anna', { step: 'customer', valueBp: -800, who: [{ axis: 'contact', value: anna }] })];
  const res = ask(cable, list, { contactId: anna });
  assert.deepEqual(res.steps.map((s) => [s.n, s.step, s.effectMinor, s.afterMinor]), [[1, 'base', null, 3700], [2, 'customer', -296, 3404], [3, 'discount', -170, 3234], [4, 'surcharge', 200, 3434]]);
  assert.deepEqual([res.priceMinor, res.basePriceMinor], [3434, 3700]);
  // Only a promotion for named customers says that it also lowers a price of their own.
  assert.deepEqual([...list, rule('Für Anna', { valueBp: -100, who: [{ axis: 'contact', value: anna }] })].map((r) => r.actsOnOwnPrice), [undefined, undefined, undefined, true]);
  const large = rule('Gross', { kind: 'amount', valueMinor: -5000, currency: 'CHF' });
  assert.equal(ask(cable, [large]).steps.at(-1).words.de, 'Gross: -50.00 (-37.00) = 0.00 pro piece');
});

test('a tie goes to the older rule, however the ids fall', () => {
  const { item, rule, why, ask } = shop();
  const cable = item('Kabel', 1000);
  const [first, second] = [rule('Erste', { valueBp: -1000 }), rule('Zweite', { kind: 'amount', valueMinor: -100, currency: 'CHF' })];
  assert.deepEqual([first.seq, second.seq], [1, 2]);
  for (const order of [[first, second], [second, first], [second, first, second]]) assert.deepEqual(why(cable, order), { Zweite: 'same_price' });
  const words = (...rules) => ask(cable, rules).notUsed.filter((n) => n.source === 'rule').map((n) => n.words.de);
  assert.deepEqual(words(first, second), ['Zweite: eine ältere Regel ergibt denselben Preis']);
  // Beaten by a younger one, both of the tie say so.
  assert.deepEqual(words(first, second, rule('Dritte', { valueBp: -1500 })), ['Erste: eine andere Regel ergibt einen tieferen Preis', 'Zweite: eine andere Regel ergibt einen tieferen Preis']);
});

test('what cannot be written is refused by name, and leaves nothing behind', () => {
  const { w, item, contact, draft } = shop();
  const cable = item('Kabel', 1000, { priceGroup: 'Kupfer' });
  const anna = contact('Anna Muster', ['Gastro']);
  const who = [{ axis: 'contact', value: anna }];
  const cases = [
    [{ step: 'base' }, 'price_rule_base_in_list'],
    [{ step: 'order' }, 'price_rule_kind_not_built'],
    [{ step: 'later' }, 'invalid_input'],
    [{ step: 'discount', kind: 'lump' }, 'price_rule_kind_misplaced'],
    [{ step: 'surcharge', kind: 'price' }, 'price_rule_kind_misplaced'],
    [{ step: 'discount', kind: 'free' }, 'price_rule_kind_not_built'],
    [{ step: 'discount', kind: 'percent', valueBp: 500 }, 'invalid_input'],
    [{ step: 'surcharge', kind: 'percent', valueBp: -500 }, 'invalid_input'],
    [{ kind: 'percent', valueBp: 0 }, 'invalid_input'],
    [{ kind: 'percent', valueBp: -10001 }, 'invalid_input'],
    [{ kind: 'percent', valueMinor: -100 }, 'invalid_input'],
    [{ kind: 'percent', valueBp: -100, currency: 'CHF' }, 'invalid_input'],
    [{ kind: 'price', valueMinor: -1 }, 'invalid_input'],
    [{ kind: 'price', valueMinor: 100, currency: 'XXY' }, 'invalid_input'],
    [{ step: 'customer', whoAll: true }, 'price_rule_customer_missing'],
    [{ who: [...who, { axis: 'segment', value: 'Gastro' }] }, 'price_rule_who_mixed'],
    [{ whoAll: true, who }, 'price_rule_all_and_some'],
    [{ whatAll: true, what: [{ axis: 'item', value: cable }] }, 'price_rule_all_and_some'],
    [{ what: [{ axis: 'channel', value: 'pos' }] }, 'price_rule_axis_not_built'],
    [{ except: who }, 'price_rule_axis_not_built'],
    [{ where: [{ axis: 'warehouse', value: 'x' }] }, 'price_rule_axis_not_built'],
    [{ net: true, step: 'discount' }, 'invalid_input'],
    [{ kind: 'percent', valueBp: -100, scale: { rows: [{ from: 1000, valueBp: -200 }] } }, 'price_rule_value_and_scale'],
    [{ kind: 'percent', scale: { rows: [{ from: 1000, valueBp: -200 }, { from: 1000, valueBp: -300 }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: [{ from: 0, valueBp: -200 }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: Array.from({ length: 21 }, (_, i) => ({ from: i + 1, valueBp: -200 })) } }, 'invalid_input'],
    [{ scale: { of: 'amount', rows: [{ from: 1000, valueBp: -200 }] } }, 'price_rule_scale_not_built'],
    [{ validFrom: '2026-02-01', validTo: '2026-01-31' }, 'invalid_input'],
    [{ validFrom: '2026-02-30' }, 'invalid_input'],
    [{ priceMinor: 5 }, 'invalid_input'],
    [{ kind: 'percent', valueBp: 100_001 }, 'invalid_input'],
    [{ scale: { graduated: true, rows: [{ from: 1000, valueBp: -200 }] } }, 'price_rule_scale_not_built'],
    [{ scale: { minAmount: 5, rows: [{ from: 1000, valueBp: -200 }] } }, 'invalid_input'],
    [{ scale: { rows: [{ from: 1000, to: 5000, valueBp: -200 }] } }, 'invalid_input'],
    [{ kind: 'amount', scale: { rows: [{ from: 1000, valueMinor: '-7' }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: [{ from: 1000, valueBp: -200, valueMinor: -5 }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: [{ from: 1000 }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: [{ from: 1000, foo: 5 }] } }, 'invalid_input'],
    [{ kind: 'percent', scale: { rows: [{ from: 1000, valueBp: -200, foo: 5 }] } }, 'invalid_input'],
    [{ scale: { rows: [{ from: 1000, valueBp: -200 }, { from: 2000, valueMinor: -5 }] } }, 'invalid_input'],
    [{ id: 'price_rule_x', rev: 1 }, 'not_found'],
  ];
  for (const [input, error] of cases) assert.equal(draft({ name: 'X', ...input }).error, error, JSON.stringify(input));
  const unknown = draft({ what: [{ axis: 'price_group', value: 'Kupfr' }] });
  assert.deepEqual([unknown.error, unknown.field, unknown.near], ['price_rule_value_unknown', 'what', ['Kupfer']]);
  assert.deepEqual(draft({ who: [{ axis: 'contact', value: 'Anna' }] }).near, [{ id: anna, name: 'Anna Muster' }]);
  for (const table of ['price_rule', 'price_rule_axis', 'price_rule_scale', 'price_rule_edit']) assert.equal(w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
});

test('a question with drafts: what it refuses', () => {
  const { w, item, contact, rule, ask } = shop();
  const cable = item('Kabel', 1000);
  const r = rule('A', { valueBp: -1000 });
  assert.equal(ask(cable, ['price_rule_unknown']).error, 'not_found');
  assert.deepEqual([50, 51].map((length) => ask(cable, Array.from({ length }, (_, i) => `r${i}`)).error), ['not_found', 'price_rule_too_many']);
  assert.equal(w.run('price_explain', { itemId: cable, rules: 'x' }).error, 'invalid_input');
  w.must('sales_order_create', { contactId: contact('Anna Muster'), lines: [{ itemId: cable, quantityMilli: 1000 }], idempotencyKey: 'o' });
  const lineId = w.store.db.prepare('SELECT id FROM so_line').get().id;
  assert.deepEqual([w.run('price_explain', { lineId, rules: [r.id] }).error, w.run('price_explain', { lineId, rules: [r.id] }).field], ['invalid_input', 'rules']);
  assert.deepEqual(ask(cable, [r, r, r]), ask(cable, [r]));
});

test('changing the kind takes what belonged to the other one with it', () => {
  const { draft, rule } = shop();
  const r = rule('A', { kind: 'amount', valueMinor: -100, currency: 'CHF' });
  const next = draft({ id: r.id, rev: 1, kind: 'percent' }).rule;
  assert.deepEqual([next.valueMinor, next.currency, next.unit, next.open], [null, null, null, ['value']]);
  assert.equal(draft({ id: r.id, rev: 2, valueBp: -100 }).rule.valueBp, -100);
  // Net belongs to a price of the step customer, and goes when either changes.
  const net = () => draft({ name: 'N', step: 'customer', kind: 'price', valueMinor: 100, currency: 'CHF', net: true }).rule;
  assert.deepEqual([net().net, draft({ id: net().id, rev: 1, kind: 'amount', valueMinor: -5 }).rule?.net, draft({ id: net().id, rev: 1, step: 'discount' }).rule?.net], [true, false, false]);
  // The unit of a scale is kept as the unit of an amount is: without the blanks around it.
  assert.equal(draft({ kind: 'percent', scale: { unit: ' Karton ', rows: [{ from: 1000, valueBp: -100 }] } }).rule.scale.unit, 'Karton');
});

test('who wrote what is kept; a retry writes once; a dropped draft leaves nothing', () => {
  const { w, draft } = shop();
  const first = draft({ name: 'A', idempotencyKey: 'one' });
  assert.deepEqual(draft({ name: 'A', idempotencyKey: 'one' }), first);
  const id = first.rule.id;
  const beat = (verb, input) => getAction(verb).run({ ...w.ctx, actor: 'user_2', origin: undefined }, { workspaceId: w.workspaceId, ...input });
  assert.ok(beat('price_rules_draft', { id, rev: 1, name: 'B', idempotencyKey: 'two' }).ok);
  const got = w.must('price_rules_get', { id });
  assert.deepEqual(got.edits.map((e) => [e.rev, e.actor, e.change]), [[1, 'user_1', { name: 'A' }], [2, 'user_2', { name: 'B' }]]);
  assert.deepEqual([got.rule.createdBy, got.rule.name], ['user_1', 'B']);
  assert.equal(w.run('price_rules_drop', { id, rev: 1, idempotencyKey: 'd1' }).error, 'price_rule_changed');
  const gone = w.must('price_rules_drop', { id, rev: 2, idempotencyKey: 'd2' });
  assert.deepEqual(w.must('price_rules_drop', { id, rev: 2, idempotencyKey: 'd2' }), gone);
  for (const table of ['price_rule', 'price_rule_axis', 'price_rule_scale', 'price_rule_edit']) assert.equal(w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
});

test('two companies in one database never see each other', () => {
  const a = shop();
  const b = shop({ store: a.w.store, ids: a.w.ids });
  const mine = a.item('Kabel', 1000);
  const theirs = b.item('Fremd', 1000, { priceGroup: 'Geheim' });
  const secret = b.contact('Fremde Kundschaft', ['Geheim']);
  const r = b.rule('Fremd', { valueBp: -1000 });
  assert.equal(a.ask(mine, [r]).error, 'not_found');
  for (const [verb, input] of [['price_rules_get', { id: r.id }], ['price_rules_draft', { id: r.id, rev: 1, name: 'X', idempotencyKey: 'x' }], ['price_rules_drop', { id: r.id, rev: 1, idempotencyKey: 'y' }]]) assert.equal(a.w.run(verb, input).error, 'not_found', verb);
  assert.deepEqual(a.w.must('price_rules_list', { state: 'draft' }).rules, []);
  for (const value of [{ side: 'what', axis: 'item', value: theirs }, { side: 'who', axis: 'contact', value: secret }, { side: 'who', axis: 'segment', value: 'Geheim' }, { side: 'what', axis: 'price_group', value: 'Geheim' }]) {
    const res = a.draft({ [value.side]: [{ axis: value.axis, value: value.value }] });
    assert.deepEqual([res.error, res.near], ['price_rule_value_unknown', []], value.axis);
  }
  // Its age counts by itself.
  assert.equal(a.rule('Eigene', { valueBp: -100 }).seq, 1);
  assert.equal(b.w.must('price_rules_get', { id: r.id }).rule.name, 'Fremd');
});

test('drafts are listed when asked for, oldest first, in pages', () => {
  const { w, rule } = shop();
  ['A', 'B', 'C'].forEach((n) => rule(n, { valueBp: -100 }));
  assert.equal(w.must('price_rules_list', {}).rules.filter((r) => r.origin === undefined).length, 0);
  const page = w.must('price_rules_list', { state: 'draft', limit: 2 });
  assert.deepEqual([page.rules.map((r) => r.name), page.total, page.nextOffset], [['A', 'B'], 3, 2]);
  assert.deepEqual(w.must('price_rules_list', { state: 'draft', limit: 2, offset: 2 }).rules.map((r) => r.name), ['C']);
});
