// @ts-nocheck
/**
 * SECOND CRITIC of D04.4b piece A (non-author): started rules beside every act that rewrites whole books (each kind of
 * masked copy, a backup of a masked copy, merge and erasure of a contact), `item_answer` through the door, and the tenant.
 * Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { chargedPrice } from '../../dist/core/sales/chargedPrice.js';
import { landscape, scan } from '../landscape/d253-book.mjs';
import { book } from './so-w0-support.mjs';

const PLANTED = ['Quarzbeck', 'Zirbelmoos'];
const start = (db, id, ...states) => states.forEach((s) => db.prepare("UPDATE price_rule SET state = ?, started_by = 'user_1', started_at = '2026-06-15T08:00:00.000Z' WHERE id = ?").run(s, id));
const rows = (db, sql, ...args) => db.prepare(sql).all(...args).map((r) => ({ ...r }));

test('every kind of masked copy of started rules: made, readable, sealed again, no typed word left, amounts scaled as the articles are', () => {
  const l = landscape();
  const open = (location) => {
    const store = new SqliteStore({ location });
    const { id: workspaceId } = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get();
    const ctx = { ...makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock('2026-06-15T08:00:00.000Z'), ids: systemIdGen }), origin: undefined };
    const run = (verb, input = {}) => getAction(verb).run(ctx, { workspaceId, ...input });
    const act = (verb, input) => { const r = run(verb, { ...input, idempotencyKey: `${verb}-${Math.random()}` }); assert.ok(r.ok, `${verb} ${JSON.stringify(r)}`); return r; };
    return { store, db: store.db, workspaceId, run, act };
  };
  try {
    const src = open(l.srcPath);
    src.act('settings_set', { key: 'items.price.rules', value: 'on' });
    const itemId = src.act('create_item', { name: 'Kabel', unit: 'piece', defaultUnitPriceMinor: 3700, defaultTaxCode: 'UST81' }).item.id;
    const contactId = src.act('create_contact', { name: 'Zirbelmoos AG', partyRole: 'customer', segments: ['Quarzbeck'] }).contact.id;
    const draft = (more) => src.act('price_rules_draft', { name: 'Rabatt Zirbelmoos', step: 'customer', kind: 'amount', currency: 'CHF', who: [{ axis: 'segment', value: 'Quarzbeck' }], what: [{ axis: 'item', value: itemId }], validFrom: '2026-06-01', validTo: '2026-06-30', ...more }).rule.id;
    const [live, gone] = [draft({ valueMinor: -300 }), draft({ who: [{ axis: 'contact', value: contactId }], scale: { rows: [{ from: 1000, valueMinor: -100 }] } })];
    start(src.db, live, 'live');
    start(src.db, gone, 'live', 'withdrawn');
    src.db.prepare("UPDATE price_rule SET stop_reason = 'Zirbelmoos wollte das nicht', stopped_by = 'user_1', stopped_at = '2026-06-15T08:00:00.000Z', close_withdraw = 1, close_last_day = '2026-06-20'").run();
    const shape = rows(src.db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'price_%' ORDER BY name");
    src.store.checkpoint();
    src.store.close();
    for (const [more, factor, all] of [
      [{ sanitize: 'pseudonymize' }, 1, true], [{ sanitize: 'pseudonymize', scaleFactor: 3 }, 3, true], [{ sanitize: 'structure_synthetic' }, 7, true],
      [{ sanitize: 'pseudonymize', pseudonymKey: 'row', maskingReason: 'Probe' }, 1, true],
      [{ sanitize: 'structure_synthetic', maskScope: 'name_patterns', maskingReason: 'Probe' }, 7, false],
    ]) {
      const what = JSON.stringify(more);
      const made = envCopy(l.deps, { source: 'src', target: 'dst', confirmed: true, ...more });
      assert.ok(made.ok, `${what} ${JSON.stringify(made)}`);
      const dst = open(l.dstPath);
      try {
        const list = dst.run('price_rules_list', { limit: 1000 });
        assert.ok(list.ok, what);
        const rules = list.rules.filter((r) => r.origin === 'rule');
        assert.deepEqual(rules.map((r) => [r.state, r.kind, r.validFrom, r.validTo, r.closeLastDay, r.closeWithdraw]), ['live', 'withdrawn'].map((s) => [s, 'amount', '2026-06-01', '2026-06-30', '2026-06-20', true]), what);
        assert.deepEqual([rules[0].valueMinor, rules[1].scale.rows[0].valueMinor], [-300 * factor, -100 * factor], what);
        const [item] = rules[0].what;
        assert.equal(dst.db.prepare('SELECT default_unit_price_minor AS p FROM item WHERE id = ?').get(item.value).p, 3700 * factor, what);
        for (const r of rules) assert.ok(dst.run('price_rules_get', { id: r.id }).ok, what);
        if (all) assert.deepEqual(scan(dst.db, PLANTED), [], what);
        assert.deepEqual(rows(dst.db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'price_%' ORDER BY name"), shape, what);
        assert.throws(() => dst.db.prepare('UPDATE price_rule SET value_minor = 1').run(), /price_rule_started/);
      } finally {
        dst.store.close();
      }
    }
  } finally {
    rmSync(l.dir, { recursive: true, force: true });
  }
});

/** A book with a customer price, a unit and rules in every state that would all move the price. */
function shop(shared = {}) {
  const w = book({ name: 'Probe Süd GmbH', ...shared });
  const act = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('c2') });
  act('settings_set', { key: 'items.price.rules', value: 'on' });
  act('settings_set', { key: 'items.units', value: 'on' });
  const itemId = act('create_item', { name: 'Kabel', sku: `K-${w.workspaceId}`, unit: 'm', kind: 'product', defaultUnitPriceMinor: 148, defaultTaxCode: 'UST81' }).item.id;
  act('item_unit_set', { itemId, unit: 'Bund', num: 25, den: 1 });
  const who = (name) => act('create_contact', { name, partyRole: 'customer', segments: ['Handwerk'] }).contact.id;
  const [anna, bruno] = [who('Anna Beispiel'), who('Bruno Muster')];
  const priceListId = act('price_lists_upsert', { name: 'Eigene', contactId: anna }).priceList.id;
  act('price_lists_set_price', { priceListId, itemId, priceMinor: 120, validFrom: '2026-07-01', minQtyMilli: 10000 });
  const rules = () => [['live'], ['waiting'], ['live', 'withdrawn'], ['waiting', 'rejected']].map((way) => {
    const { id } = act('price_rules_draft', { name: 'Regel', step: 'customer', kind: 'percent', valueBp: -9000, who: [{ axis: 'contact', value: bruno }, { axis: 'contact', value: anna }], whatAll: true }).rule;
    start(w.store.db, id, ...way);
    return id;
  });
  return { w, act, itemId, anna, bruno, rules };
}

test('item_answer says the price the door says, and no started rule moves it', () => {
  const s = shop();
  const asks = [{ question: 'sales_price' }, ...[s.anna, s.bruno, 'niemand'].flatMap((contactId) => [{}, { quantityMilli: 10000 }, { quantityMilli: 1000, unit: 'Bund' }, { unit: 'Fass' }, { on: '2026-06-30', quantityMilli: 10000 }].map((more) => ({ question: 'customer_price', contactId, ...more })))];
  const answers = () => asks.map((a) => s.w.run('item_answer', { itemId: s.itemId, ...a }));
  const before = answers();
  let priced = 0;
  before.forEach((r, i) => {
    const { question, on, ...q } = asks[i];
    const said = s.w.run('price_resolve', { itemId: s.itemId, ...q, ...(on ? { at: on } : {}) });
    if (r.ok) { priced += 1; assert.deepEqual([r.answer.facts?.priceMinor ?? r.answer.priceMinor, r.ok], [said.priceMinor, said.ok], JSON.stringify(asks[i])); }
  });
  assert.ok(priced >= 9, `${priced} answered`);
  s.rules();
  assert.deepEqual(answers(), before);
});

test('a merge and an erasure of a contact a started rule names go through, and the rule keeps its terms', () => {
  const s = shop();
  const [live] = s.rules();
  const terms = () => rows(s.w.store.db, 'SELECT * FROM price_rule_axis ORDER BY rowid');
  const before = terms();
  const merged = s.w.run('contacts_merge', { sourceId: s.bruno, targetId: s.anna, idempotencyKey: 'm' });
  assert.ok(merged.ok, JSON.stringify(merged));
  assert.deepEqual(terms(), before);
  const reach = s.w.must('price_rules_list', { contactId: s.anna, limit: 1000 }).rules.filter((r) => r.origin === 'rule');
  assert.deepEqual(reach.map((r) => r.state), ['live', 'waiting', 'withdrawn', 'rejected']);
  const erased = s.w.run('contacts_anonymise', { contactId: s.anna, idempotencyKey: 'e' });
  assert.ok(erased.ok, JSON.stringify(erased));
  assert.deepEqual(terms(), before);
  assert.ok(s.w.must('price_rules_get', { id: live }).rule.state === 'live');
});

test('another book: the same words and even the ids of the first one read and reach nothing', () => {
  const s = shop();
  const ids = s.rules();
  const t = shop({ store: s.w.store, ids: s.w.ids });
  for (const input of [{}, { contactId: s.bruno }, { itemId: s.itemId }, { itemId: s.itemId, contactId: s.anna }, { state: 'withdrawn' }, { state: 'draft' }]) {
    const r = t.w.run('price_rules_list', { limit: 1000, ...input });
    assert.ok(!r.ok || r.rules.every((x) => x.origin !== 'rule'), JSON.stringify(input));
  }
  for (const id of ids) {
    assert.equal(t.w.run('price_rules_get', { id }).error, 'not_found');
    assert.equal(t.w.run('price_rules_draft', { id, rev: 1, name: 'x', idempotencyKey: id }).error, 'not_found');
    assert.equal(t.w.run('price_explain', { itemId: t.itemId, rules: [id] }).error, 'not_found');
  }
});

test('each option of the resolver reaches it through the door, an archived item included', () => {
  const s = shop();
  const priceListId = s.act('price_lists_upsert', { name: 'Handwerk', segment: 'Handwerk' }).priceList.id;
  s.act('price_lists_set_price', { priceListId, itemId: s.itemId, priceMinor: 99, validFrom: '2026-07-01' });
  const own = s.act('price_lists_upsert', { name: 'Bruno', contactId: s.bruno }).priceList.id;
  s.act('price_lists_set_price', { priceListId: own, itemId: s.itemId, priceMinor: 77, validFrom: '2026-07-01' });
  const q = { itemId: s.itemId, contactId: s.bruno, at: '2026-07-16', quantityMilli: 1000 };
  const said = (opts) => { const r = chargedPrice(s.w.ctx, q, opts); return r.ok ? r.priceMinor : r.error; };
  assert.deepEqual([said(), said({ ignoreContactLists: true }), said({ ignoreContactLists: true, ignoreSegments: true }), said({ ignoreContactLists: true, segments: [] }), said({ onlyList: { id: priceListId, level: 'segment' } })], [77, 99, 148, 148, 99]);
  s.w.must('archive_item', { itemId: s.itemId });
  assert.deepEqual([said(), said({ ignoreArchived: true })], ['item_archived', 77]);
});

test('a planned rule stopped to a day that is still to come, but before its first, is over today', () => {
  const s = shop();
  const { id } = s.act('price_rules_draft', { name: 'Regel', step: 'discount', kind: 'percent', valueBp: -800, whoAll: true, whatAll: true, validFrom: '2026-08-01' }).rule;
  start(s.w.store.db, id, 'live');
  const state = () => s.w.must('price_rules_get', { id }).rule.state;
  assert.equal(state(), 'planned');
  s.w.store.db.prepare("UPDATE price_rule SET valid_to = '2026-08-01' WHERE id = ?").run(id);
  assert.equal(state(), 'planned', 'one day long is still to come');
  s.w.store.db.prepare("UPDATE price_rule SET valid_to = '2026-07-20' WHERE id = ?").run(id);
  assert.equal(state(), 'over');
  assert.deepEqual(['2026-07-20', '2026-08-01'].map((at) => s.w.must('price_rules_list', { at }).rules.filter((r) => r.origin === 'rule').length), [0, 0]);
});
