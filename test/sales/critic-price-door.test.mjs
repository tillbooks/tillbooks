// @ts-nocheck
/**
 * CRITIC of D04.4b piece A (non-author): the one door, and the stored form of a rule that acts. F1 to F3 at the end
 * were open findings and are repaired. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { chargedPrice, chargedPriceAnswer } from '../../dist/core/sales/chargedPrice.js';
import { resolvePrice, resolvePriceDetailed } from '../../dist/core/sales/priceLists.js';
import { landscape } from '../landscape/d253-book.mjs';
import { freshDeps } from '../api/support.mjs';
import { book } from './so-w0-support.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RULE_TABLES = ['price_rule', 'price_rule_axis', 'price_rule_scale', 'price_rule_edit'];
const WAY = { draft: [], waiting: ['waiting'], live: ['live'], rejected: ['waiting', 'rejected'], withdrawn: ['live', 'withdrawn'] };
const move = (db, id, state) => WAY[state].forEach((s) => db.prepare("UPDATE price_rule SET state = ?, started_by = 'user_1', started_at = '2026-07-16' WHERE id = ?").run(s, id));

/** A shop with units, lists, a set, an archived item, and one rule in every state that would move every price. */
function shop({ rules = true, ...shared } = {}) {
  const w = book({ name: 'Probe Nord GmbH', ...shared });
  const db = w.store.db;
  const act = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('c') });
  if (rules) act('settings_set', { key: 'items.price.rules', value: 'on' });
  act('settings_set', { key: 'items.units', value: 'on' });
  const item = (name, minor, more = {}) => act('create_item', { name, sku: `${name}-${w.workspaceId}`, unit: 'm', kind: 'product', defaultUnitPriceMinor: minor, defaultTaxCode: 'UST81', ...more }).item.id;
  const [cable, pipe, euro, gone] = [item('Kabel', 148), item('Rohr', 1175), item('Fremd', 900, { currency: 'EUR' }), item('Alt', 500)];
  act('item_unit_set', { itemId: cable, unit: 'Bund', num: 25, den: 1 });
  w.must('update_item', { itemId: cable, patch: { priceGroup: 'PA', creditPriceMinor: 120 } });
  w.must('archive_item', { itemId: gone });
  const who = (name, segments) => act('create_contact', { name, partyRole: 'customer', segments }).contact.id;
  const [craft, plain] = [who('Bau Muster AG', ['Handwerk']), who('Anna Beispiel', [])];
  const own = act('price_lists_upsert', { name: 'Eigene', contactId: plain }).priceList.id;
  const group = act('price_lists_upsert', { name: 'Handwerk', segment: 'Handwerk' }).priceList.id;
  act('price_lists_set_price', { priceListId: own, itemId: pipe, priceMinor: 1000, validFrom: '2026-07-01' });
  act('price_lists_set_price', { priceListId: own, itemId: pipe, priceMinor: 925, validFrom: '2026-07-01', minQtyMilli: 10000 });
  act('price_lists_set_group_price', { priceListId: group, priceGroup: 'PA', adjustBp: -500, validFrom: '2026-08-01' });
  const rule = (state, more = {}) => {
    const id = act('price_rules_draft', { name: `Regel ${w.key('r')}`, step: 'discount', kind: 'percent', valueBp: -9000, whoAll: true, whatAll: true, ...more }).rule.id;
    move(db, id, state);
    return id;
  };
  return { w, db, act, rule, cable, pipe, euro, gone, craft, plain };
}

const questions = (s) => {
  const out = [];
  for (const itemId of [s.cable, s.pipe, s.euro, s.gone, 'nix']) {
    for (const contactId of [undefined, s.craft, s.plain, 'niemand']) {
      for (const more of [{}, { at: '2026-08-02' }, { at: '16.07.2026' }, { at: '2026-07-31T23:30:00Z' }, { at: '2026-07-31T23:30:00' }, { quantityMilli: 10000 }, { quantityMilli: 0 }, { unit: 'Bund' }, { unit: 'Fass' }, { forCredit: true }, { warehouseId: 'keins' }]) {
        out.push({ itemId, ...(contactId === undefined ? {} : { contactId }), ...more });
      }
    }
  }
  return out;
};

test('the door hands every question on, refusals included, and no rule in any state moves one of them', () => {
  const s = shop();
  const answers = () => questions(s).map((q) => [chargedPriceAnswer(s.w.ctx, q), s.w.run('price_resolve', q), s.w.run('price_explain', q)]);
  const before = answers();
  assert.ok(new Set(before.filter(([r]) => !r.ok).map(([r]) => r.error)).size >= 4, 'the refusals are asked too');
  for (const q of questions(s)) {
    assert.deepEqual(chargedPrice(s.w.ctx, q, { trail: true }), resolvePriceDetailed(s.w.ctx, q, { trail: true }));
    assert.deepEqual(chargedPriceAnswer(s.w.ctx, q), resolvePrice(s.w.ctx, q));
  }
  for (const state of Object.keys(WAY)) s.rule(state);
  assert.deepEqual(answers(), before);
});

test('quote, order, invoice, deal, Serie and its run bill the same beside rules in every state', () => {
  const written = (withRules) => {
    const s = shop({ rules: withRules });
    if (withRules) for (const state of Object.keys(WAY)) s.rule(state);
    const lines = [{ itemId: s.cable, quantityMilli: 2000, unit: 'Bund', fillFromItem: true }, { itemId: s.pipe, quantityMilli: 10000, fillFromItem: true }];
    for (const contactId of [s.craft, s.plain]) {
      s.act('create_document', { type: 'invoice', contactId, supplyDate: '2026-08-02', lines });
      s.act('quotes_create', { contactId, lines });
      s.act('sales_order_create', { contactId, lines });
      s.act('deals_to_quote', { dealId: s.act('deals_create', { contactId, title: 'Chance', lines: [{ itemId: s.pipe, quantityMilli: 10000 }] }).dealId });
      s.act('create_recurring_schedule', { contactId, interval: 'monthly', anchorDate: '2026-07-01', lines: [lines[1]] });
    }
    getAction('run_due_recurring').run({ ...s.w.ctx, clock: fixedClock('2026-09-02T08:00:00.000Z'), origin: undefined }, { workspaceId: s.w.workspaceId });
    const read = (sql) => s.db.prepare(sql).all().map((r) => ({ ...r }));
    return [
      read('SELECT unit_price_minor, quantity_milli, unit, price_trace_id IS NULL AS bare FROM document_line ORDER BY rowid'),
      read('SELECT unit_price_rappen, qty FROM so_line ORDER BY rowid'),
      read('SELECT unit_price_minor FROM deal_line ORDER BY rowid'),
      read('SELECT steps_json, not_used_json FROM price_trace ORDER BY rowid').length,
      read('SELECT * FROM price_trace_rule'),
    ];
  };
  const [without, beside] = [written(false), written(true)];
  assert.deepEqual(beside, without);
  assert.ok(without[0].length > 10 && without[4].length === 0);
});

test('no way round a started rule by REPLACE, by an upsert, or by a draft that takes its id', () => {
  const s = shop();
  const scale = { valueBp: undefined, scale: { rows: [{ from: 1000, valueBp: -100 }] } };
  const [live, draft] = [s.rule('live', scale), s.rule('draft', scale)];
  const refused = (sql, ...args) => assert.throws(() => s.db.prepare(sql).run(...args), /price_rule_started/, sql);
  refused('INSERT OR REPLACE INTO price_rule (id, workspace_id, seq, rev, state, value_bp, created_at) SELECT id, workspace_id, seq, rev, state, -1, created_at FROM price_rule WHERE id = ?', live);
  refused("INSERT INTO price_rule (id, workspace_id, seq, rev, state, created_at) VALUES (?, ?, 1, 1, 'draft', 't') ON CONFLICT(id) DO UPDATE SET state = 'draft'", live, s.w.workspaceId);
  refused('INSERT OR REPLACE INTO price_rule_scale SELECT id, workspace_id, rule_id, of, scope, from_value, value_minor, -9999 FROM price_rule_scale WHERE rule_id = ?', live);
  refused('UPDATE OR REPLACE price_rule SET id = ? WHERE id = ?', live, draft);
  refused('UPDATE OR IGNORE price_rule SET value_bp = -1 WHERE id = ?', live);
});

test('a book of the build before gets the form once, twice without harm, and equals a new book', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-door-'));
  const location = join(dir, 'alt.sqlite');
  const shape = (db) => [
    db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name LIKE 'price_%' ORDER BY type, name").all().map((r) => ({ ...r })),
    [...RULE_TABLES, 'price_trace_rule'].map((t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => `${c.name} ${c.type} ${c.notnull}`)),
  ];
  try {
    let store = new SqliteStore({ location });
    const s = shop({ store });
    const [kept, dropped] = [s.rule('draft', { name: 'Alt' }), s.rule('draft')];
    const fresh = shape(store.db);
    // Back to the build before: its triggers, table, indexes and columns go.
    for (const { name } of store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'price_rule_%'").all()) store.db.exec(`DROP TRIGGER ${name}`);
    store.db.exec('DROP TABLE price_trace_rule; DROP INDEX price_rule_state; DROP INDEX price_rule_axis_value');
    for (const c of ['started_by', 'started_at', 'close_last_day', 'close_withdraw', 'stop_reason']) store.db.exec(`ALTER TABLE price_rule DROP COLUMN ${c}`);
    const row = { ...store.db.prepare('SELECT * FROM price_rule WHERE id = ?').get(kept) };
    store.close();
    for (let opened = 0; opened < 2; opened += 1) {
      store = new SqliteStore({ location });
      assert.deepEqual(shape(store.db), fresh, `opened ${opened + 1}`);
      assert.deepEqual({ ...store.db.prepare('SELECT * FROM price_rule WHERE id = ?').get(kept) }, { ...row, started_by: null, started_at: null, close_last_day: null, close_withdraw: null, stop_reason: null });
      if (opened === 0) store.close();
    }
    const run = (verb, input) => getAction(verb).run({ ...makeContext(store, { workspaceId: s.w.workspaceId, actor: 'user_1', clock: s.w.ctx.clock, ids: s.w.ids }), origin: undefined }, { workspaceId: s.w.workspaceId, ...input });
    assert.equal(run('price_rules_drop', { id: dropped, rev: 1, idempotencyKey: 'weg' }).ok, true);
    move(store.db, kept, 'live');
    assert.throws(() => store.db.prepare('DELETE FROM price_rule WHERE id = ?').run(kept), /price_rule_started/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a demo company with started rules can still be discarded, and the triggers stand again', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const db = deps.store.db;
  const made = getAction('create_demo_workspace').run(deps, { idempotencyKey: 'demo', name: 'Demo' });
  const workspaceId = made.workspaceId ?? made.workspace.id;
  const run = (verb, input) => { const r = getAction(verb).run(deps, { workspaceId, ...input }); assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`); return r; };
  const triggers = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'price_%' ORDER BY name").all().map((r) => ({ ...r }));
  const before = triggers();
  run('settings_set', { key: 'items.price.rules', value: 'on', idempotencyKey: 'an' });
  for (const state of Object.keys(WAY)) {
    const { rule } = run('price_rules_draft', { name: state, step: 'customer', kind: 'percent', who: [{ axis: 'contact', value: db.prepare('SELECT id FROM contact WHERE workspace_id = ? LIMIT 1').get(workspaceId).id }], whatAll: true, scale: { rows: [{ from: 1000, valueBp: -100 }] }, idempotencyKey: state });
    move(db, rule.id, state);
    db.prepare('INSERT INTO price_trace_rule (workspace_id, trace_id, rule_id) VALUES (?, ?, ?)').run(workspaceId, 'spur', rule.id);
  }
  run('discard_demo_workspace', { confirmed: true, idempotencyKey: 'weg' });
  for (const t of [...RULE_TABLES, 'price_trace_rule']) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
  assert.deepEqual(triggers(), before);
});

/** A book with rules, copied once per call; `read` sees the copy. */
function copies(states) {
  const l = landscape();
  const open = (location) => {
    const store = new SqliteStore({ location });
    const workspaceId = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
    const ctx = { ...makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock('2026-06-15T08:00:00.000Z'), ids: systemIdGen }), origin: undefined };
    return { store, db: store.db, workspaceId, run: (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input }) };
  };
  const src = open(l.srcPath);
  const act = (verb, input) => { const r = src.run(verb, { ...input, idempotencyKey: `${verb}-${JSON.stringify(input).length}-${Math.random()}` }); assert.ok(r.ok, JSON.stringify(r)); return r; };
  act('settings_set', { key: 'items.price.rules', value: 'on' });
  const itemId = act('create_item', { name: 'Kabel', unit: 'piece', defaultUnitPriceMinor: 3700, defaultTaxCode: 'UST81' }).item.id;
  const contactId = act('create_contact', { name: 'Anna Beispiel', partyRole: 'customer', segments: ['Handwerk'] }).contact.id;
  for (const state of states) {
    const { rule } = act('price_rules_draft', { name: state, step: 'customer', kind: 'percent', who: [{ axis: 'contact', value: contactId }], what: [{ axis: 'item', value: itemId }], scale: { rows: [{ from: 1000, valueBp: -100 }] } });
    move(src.db, rule.id, state);
    if (state === 'live') src.db.prepare("UPDATE price_rule SET close_requested_by = 'user_1', close_last_day = '2026-06-20' WHERE id = ?").run(rule.id);
    src.db.prepare("INSERT INTO price_trace_rule (workspace_id, trace_id, rule_id) VALUES (?, 'spur', ?)").run(src.workspaceId, rule.id);
  }
  src.store.checkpoint();
  src.store.close();
  return {
    copy: (more, read) => {
      const r = envCopy(l.deps, { source: 'src', target: 'dst', confirmed: true, ...more });
      assert.ok(r.ok, JSON.stringify(r));
      const dst = open(l.dstPath);
      try { return read(dst); } finally { dst.store.close(); }
    },
    workspaceId: src.workspaceId,
    end: () => rmSync(l.dir, { recursive: true, force: true }),
  };
}

test('a copy with rules in every state is made, and made again over itself, raw and of one company', () => {
  const c = copies(Object.keys(WAY));
  try {
    for (const more of [{ sanitize: 'raw' }, { sanitize: 'raw', scope: `mandate:${c.workspaceId}` }, { sanitize: 'raw', scope: `mandate:${c.workspaceId}` }]) {
      c.copy(more, ({ db, workspaceId, run }) => {
        const states = db.prepare('SELECT state FROM price_rule WHERE workspace_id = ? ORDER BY seq').all(workspaceId).map((r) => r.state);
        assert.deepEqual(states, Object.keys(WAY));
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM price_trace_rule t JOIN price_rule r ON r.id = t.rule_id AND r.workspace_id = t.workspace_id WHERE t.workspace_id = ?').get(workspaceId).n, states.length);
        const list = run('price_rules_list', { limit: 1000 });
        assert.deepEqual(list.rules.filter((r) => r.origin === 'rule').map((r) => [r.state, r.gone]), ['waiting', 'live', 'rejected', 'withdrawn'].map((s) => [s, undefined]));
        assert.throws(() => db.prepare("DELETE FROM price_rule WHERE state <> 'draft'").run(), /price_rule_started/);
      });
    }
  } finally {
    c.end();
  }
});

test('another company neither lists nor reads a started rule, and its own list of a customer names none', () => {
  const s = shop();
  const theirs = shop({ store: s.w.store, ids: s.w.ids });
  const id = s.rule('live');
  for (const input of [{}, { state: 'live' }, { itemId: theirs.cable, contactId: theirs.craft }, { at: '2026-07-16' }]) assert.ok(theirs.w.must('price_rules_list', { limit: 1000, ...input }).rules.every((r) => r.origin !== 'rule'));
  assert.equal(theirs.w.run('price_explain', { itemId: theirs.cable, rules: [id] }).error, 'not_found');
});

// --- The walk, seen from the tables ---------------------------------------------------------------------

test('the price rows are read by SQL in these files and in no other', () => {
  const walk = (dir) => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const reads = walk(join(ROOT, 'src')).filter((p) => /\b(FROM|JOIN)\s+"?price_list_(item|group_price)\b/i.test(readFileSync(p, 'utf8'))).map((p) => relative(ROOT, p));
  assert.deepEqual(reads.sort(), [
    'src/core/agent/vorschlagPin.ts', 'src/core/sales/customerPriceGuard.ts', 'src/core/sales/itemUnits.ts', 'src/core/sales/priceGuard.ts',
    'src/core/sales/priceLists.ts', 'src/core/sales/segmentEffects.ts',
  ]);
});

test('nobody hands the resolver on under another name', () => {
  const names = 'resolvePriceDetailed|resolvePrice|itemPriceOn|priceListPriceAt|ownPricePerStockUnit|chargedPrice';
  const walk = (dir) => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  for (const p of walk(join(ROOT, 'src'))) {
    const renamed = readFileSync(p, 'utf8').match(new RegExp(`\\b(${names})\\s+as\\s+\\w+|=\\s*(${names})\\s*;`));
    assert.equal(renamed, null, `${relative(ROOT, p)}: ${renamed?.[0]}`);
  }
});

// --- The three findings, repaired --------------------------------------------------------------------------------------

test('F1: a planned rule that was stopped reads as over, never as planned (§4.11 rule 6)', () => {
  const s = shop();
  const id = s.rule('live', { validFrom: '2026-08-01' });
  s.db.prepare("UPDATE price_rule SET valid_to = '2026-07-15', stopped_by = 'user_1', stopped_at = '2026-07-16' WHERE id = ?").run(id);
  assert.equal(s.w.must('price_rules_get', { id }).rule.state, 'over');
});

test('F2: a masked copy still reads its rules, and the day of a waiting stop stays a day', () => {
  const c = copies(['live']);
  try {
    c.copy({ sanitize: 'pseudonymize' }, ({ db, run }) => {
      const list = run('price_rules_list', { limit: 1000 });
      const day = db.prepare('SELECT close_last_day AS d FROM price_rule').get().d;
      const axes = db.prepare('SELECT side, axis FROM price_rule_axis ORDER BY rowid').all().map((r) => `${r.side} ${r.axis}`);
      assert.deepEqual([list.ok, list.message, day, axes], [true, undefined, '2026-06-20', ['who contact', 'what item']]);
    });
  } finally {
    c.end();
  }
});

test('F3: a row of a draft cannot be moved onto a started rule', () => {
  const s = shop();
  const scale = { valueBp: undefined, scale: { rows: [{ from: 1000, valueBp: -100 }] } };
  const [live, draft] = [s.rule('live', scale), s.rule('draft', scale)];
  s.act('price_rules_draft', { id: draft, rev: 1, whoAll: false, who: [{ axis: 'contact', value: s.craft }] });
  for (const table of ['price_rule_scale', 'price_rule_axis', 'price_rule_edit']) {
    assert.ok(s.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE rule_id = ?`).get(draft).n > 0, table);
    assert.throws(() => s.db.prepare(`UPDATE ${table} SET rule_id = ? WHERE rule_id = ?`).run(live, draft), /price_rule_started/, table);
  }
  // Between two drafts a row stays free.
  const other = s.rule('draft', scale);
  assert.ok(s.db.prepare('UPDATE price_rule_scale SET rule_id = ? WHERE rule_id = ?').run(other, draft).changes > 0);
});

test('F2: in a masked copy a rule still names the same customers and articles, at both levels', () => {
  const s = landscape();
  const store = new SqliteStore({ location: s.srcPath });
  const workspaceId = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
  const ctx = { ...makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock('2026-06-15T08:00:00.000Z'), ids: systemIdGen }), origin: undefined };
  const act = (verb, input) => { const r = getAction(verb).run(ctx, { workspaceId, ...input, idempotencyKey: `${verb}-${Math.random()}` }); assert.ok(r.ok, JSON.stringify(r)); return r; };
  act('settings_set', { key: 'items.price.rules', value: 'on' });
  const itemId = act('create_item', { name: 'Kabel', unit: 'piece', defaultUnitPriceMinor: 3700, defaultTaxCode: 'UST81' }).item.id;
  getAction('update_item').run(ctx, { workspaceId, itemId, patch: { priceGroup: 'Leitungen', discountGroup: 'Elektro' } });
  const contactId = act('create_contact', { name: 'Anna Beispiel', partyRole: 'customer', segments: ['Handwerk'] }).contact.id;
  const by = (axis, value) => [{ axis, value }];
  const rules = [[by('contact', contactId), by('item', itemId)], [by('segment', 'Handwerk'), by('price_group', 'Leitungen')], [by('contact', contactId), by('discount_group', 'Elektro')]]
    .map(([who, what]) => act('price_rules_draft', { name: 'Anna Beispiel Rabatt', step: 'customer', kind: 'percent', who, what, scale: { rows: [{ from: 1000, valueBp: -100 }] } }).rule);
  store.checkpoint();
  store.close();
  try {
    for (const sanitize of ['pseudonymize', 'structure_synthetic']) {
      const r = envCopy(s.deps, { source: 'src', target: 'dst', confirmed: true, sanitize });
      assert.ok(r.ok, JSON.stringify(r));
      const dst = new SqliteStore({ location: s.dstPath });
      try {
        const there = dst.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
        const copied = { ...makeContext(dst, { workspaceId: there, actor: 'user_1', clock: ctx.clock, ids: systemIdGen }), origin: undefined };
        for (const rule of rules) {
          const seen = getAction('price_rules_get').run(copied, { workspaceId: there, id: dst.db.prepare('SELECT id FROM price_rule WHERE seq = ?').get(rule.seq).id }); // a copy gives every record a new id
          assert.ok(seen.ok, JSON.stringify(seen));
          // `gone` and `empty` name a value nothing in the copy answers to.
          assert.deepEqual([seen.rule.gone, seen.rule.empty], [undefined, undefined], `${sanitize} ${rule.who[0].axis}`);
          assert.deepEqual([...seen.rule.who, ...seen.rule.what].map((v) => v.axis), [...rule.who, ...rule.what].map((v) => v.axis), sanitize);
          assert.doesNotMatch(JSON.stringify(seen), /Handwerk|Leitungen|Elektro|Anna Beispiel/, sanitize);
        }
        assert.deepEqual(dst.db.prepare('SELECT DISTINCT of FROM price_rule_scale').all().map((r) => r.of), ['qty'], sanitize);
      } finally {
        dst.close();
      }
    }
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
