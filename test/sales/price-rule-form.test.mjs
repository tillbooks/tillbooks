// @ts-nocheck
/**
 * D04.4b piece A (spec D04 §4.11 rule 3): THE STORED FORM OF A RULE THAT IS NO DRAFT. No verb starts one yet, so each is a
 * draft of the verb moved on by SQL. Every row of the paper's trigger table, one by one; what a list and a read answer;
 * and that another book, a backup and a scaled copy treat it right. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { book } from './so-w0-support.mjs';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';

const DAY = '2026-07-16';
const STATES = ['waiting', 'live', 'rejected', 'withdrawn'];

function shop(shared = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...shared });
  const db = w.store.db;
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  must('settings_set', { key: 'items.price.rules', value: 'on' });
  const itemId = must('create_item', { name: 'Kabel', sku: `K-${w.workspaceId}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 3700, defaultTaxCode: 'UST81' }).item.id;
  const contact = (name, segments = []) => must('create_contact', { name, partyRole: 'customer', segments }).contact.id;
  const anna = contact('Anna Muster', ['Handwerk']);
  const other = contact('Beispiel AG');
  /** A rule of the verb, moved to `state` the only way it goes. */
  const rule = (state = 'draft', input = {}) => {
    const { rule: r } = must('price_rules_draft', { name: `Regel ${w.key('n')}`, step: 'discount', kind: 'percent', valueBp: -800, whoAll: true, whatAll: true, ...input });
    const to = (s) => db.prepare('UPDATE price_rule SET state = ?, started_by = ?, started_at = ? WHERE id = ?').run(s, 'user_1', w.ctx.clock.now(), r.id);
    if (state === 'rejected') to('waiting');
    if (state === 'withdrawn') to('live');
    if (state !== 'draft') to(state);
    return r.id;
  };
  const list = (input = {}) => w.must('price_rules_list', { limit: 1000, ...input }).rules;
  const set = (id, sql, ...args) => db.prepare(`UPDATE price_rule SET ${sql} WHERE id = ?`).run(...args, id);
  return { w, db, must, itemId, anna, other, rule, list, set };
}
const refused = (what, act) => assert.throws(act, /price_rule_started/, what);

test('a started rule keeps every term, and a draft loses none of its freedom', () => {
  const s = shop();
  const terms = {
    id: 'x', workspace_id: s.w.workspaceId + 'x', seq: 99, version_of: 'x', step: 'customer', kind: 'amount', value_minor: -1, value_bp: -900, currency: 'EUR', unit: 'Bund',
    who_all: 0, what_all: 0, scale_unit: 'Bund', net: 1, also_on_net: 1, created_by: 'jemand', created_at: '2020-01-01',
  };
  // Nothing of the table is left out: what is no term is a mark, a day, the name, the state or the count.
  const free = ['rev', 'name', 'state', 'valid_from', 'valid_to', 'started_by', 'started_at', 'decided_by', 'decided_at', 'close_requested_by', 'close_requested_at', 'close_last_day', 'close_withdraw', 'stop_reason', 'stopped_by', 'stopped_at'];
  assert.deepEqual(s.db.prepare('PRAGMA table_info(price_rule)').all().map((c) => c.name).sort(), [...Object.keys(terms), ...free].sort());
  for (const state of STATES) {
    const id = s.rule(state);
    for (const [column, value] of Object.entries(terms)) refused(`${state} ${column}`, () => s.set(id, `${column} = ?`, value));
    refused(`${state} other name`, () => s.set(id, 'name = ?', 'Anders'));
    refused(`${state} delete`, () => s.db.prepare('DELETE FROM price_rule WHERE id = ?').run(id));
    for (const mark of free.filter((c) => !['name', 'state', 'valid_from', 'valid_to'].includes(c))) s.set(id, `${mark} = ?`, 7);
    s.set(id, 'name = NULL');
    refused(`${state} a name again`, () => s.set(id, 'name = ?', 'Regel'));
  }
  const draft = s.rule();
  for (const [column, value] of Object.entries(terms).filter(([c]) => !['id', 'workspace_id'].includes(c))) s.set(draft, `${column} = ?`, value);
  s.set(draft, 'name = ?, valid_to = NULL, valid_from = NULL', 'Anders');
});

test('the state moves along three ways and no other', () => {
  const s = shop();
  const allowed = new Set(['waiting>live', 'waiting>rejected', 'live>withdrawn']);
  for (const from of STATES) {
    for (const to of ['draft', ...STATES]) {
      if (from === to) continue;
      const id = s.rule(from);
      const act = () => s.set(id, 'state = ?', to);
      if (allowed.has(`${from}>${to}`)) act();
      else refused(`${from} to ${to}`, act);
    }
  }
});

test('a last day only gets earlier, a first day only later and only on the way from waiting to live', () => {
  const s = shop();
  for (const state of STATES) {
    const open = s.rule(state);
    s.set(open, 'valid_to = ?', '2026-12-31');
    s.set(open, 'valid_to = ?', '2026-12-30');
    refused('later', () => s.set(open, 'valid_to = ?', '2026-12-31'));
    refused('none', () => s.set(open, 'valid_to = NULL'));
    const id = s.rule(state, { validFrom: '2026-08-01' });
    for (const day of ['2026-07-31', '2026-08-02', null]) refused(`${state} first day ${day}`, () => s.set(id, 'valid_from = ?', day));
  }
  const waits = (validFrom) => s.rule('waiting', validFrom ? { validFrom } : {});
  s.set(waits('2026-08-01'), "state = 'live', valid_from = ?", '2026-08-02');
  s.set(waits(), "state = 'live', valid_from = ?", DAY);
  refused('earlier', () => s.set(waits('2026-08-01'), "state = 'live', valid_from = ?", '2026-07-31'));
  refused('to none', () => s.set(waits('2026-08-01'), "state = 'live', valid_from = NULL"));
  refused('on the way to rejected', () => s.set(waits('2026-08-01'), "state = 'rejected', valid_from = ?", '2026-08-02'));
});

test('its axes, its scale and its edits stand; the edit loses its words alone', () => {
  const s = shop();
  const input = { valueBp: undefined, whoAll: undefined, who: [{ axis: 'segment', value: 'Handwerk' }], step: 'customer', scale: { rows: [{ from: 1000, valueBp: -500 }] } };
  const child = (id, act) => ['price_rule_axis', 'price_rule_scale', 'price_rule_edit'].forEach((t) => act(t, id));
  for (const state of STATES) {
    child(s.rule(state, input), (t, id) => {
      assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE rule_id = ?`).get(id).n, 1, t);
      refused(`${state} ${t}`, () => s.db.prepare(`DELETE FROM ${t} WHERE rule_id = ?`).run(id));
      for (const { name } of s.db.prepare(`PRAGMA table_info(${t})`).all()) {
        const act = () => s.db.prepare(`UPDATE ${t} SET ${name} = ? WHERE rule_id = ?`).run('9', id);
        if (name === 'change_json') act();
        else refused(`${state} ${t}.${name}`, act);
      }
    });
  }
  const draft = s.rule('draft', input);
  child(draft, (t, id) => s.db.prepare(`UPDATE ${t} SET workspace_id = workspace_id WHERE rule_id = ?`).run(id));
  s.w.must('price_rules_draft', { id: draft, rev: 1, name: 'Anders', idempotencyKey: 'again' });
  s.w.must('price_rules_drop', { id: draft, rev: 2, idempotencyKey: 'drop' });
  child(draft, (t, id) => assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE rule_id = ?`).get(id).n, 0));
});

test('no verb changes, drops or tries a rule that is no draft, and nothing it does not own is written', () => {
  const s = shop();
  for (const state of STATES) {
    const id = s.rule(state);
    const before = s.db.prepare('SELECT * FROM price_rule WHERE id = ?').get(id);
    const answers = [
      s.w.run('price_rules_draft', { id, rev: 1, valueBp: -100, who: [{ axis: 'contact', value: s.anna }], whoAll: false, scale: null, idempotencyKey: s.w.key('d') }),
      s.w.run('price_rules_drop', { id, rev: 1, idempotencyKey: s.w.key('d') }),
      s.w.run('price_explain', { itemId: s.itemId, rules: [id] }),
    ];
    for (const r of answers) assert.deepEqual([r.ok, r.error, r.state], [false, 'price_rule_not_a_draft', state]);
    assert.deepEqual(s.db.prepare('SELECT * FROM price_rule WHERE id = ?').get(id), before);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM price_rule_axis WHERE rule_id = ?').get(id).n, 0);
  }
});

test('the list and the read answer the state as it is today, and who did what', () => {
  const s = shop();
  const ids = {
    draft: s.rule(), waiting: s.rule('waiting'), planned: s.rule('live', { validFrom: '2026-07-17' }), live: s.rule('live', { validFrom: DAY, validTo: DAY }),
    over: s.rule('live', { validTo: '2026-07-15' }), rejected: s.rule('rejected'), withdrawn: s.rule('withdrawn'),
  };
  for (const [state, id] of Object.entries(ids)) {
    const found = s.list({ state }).filter((r) => r.origin === 'rule');
    assert.deepEqual(found.map((r) => [r.id, r.state]), [[id, state]], state);
    const { rule: one } = s.w.must('price_rules_get', { id });
    assert.deepEqual([one.state, one.startedBy, 'startedAt' in one], state === 'draft' ? ['draft', undefined, false] : [state, 'user_1', true]);
    assert.deepEqual({ ...one, origin: 'rule' }, found[0], 'the list and the read say the same');
  }
  // Unasked they stand after the base prices, never a draft; the pages add up.
  const all = s.w.must('price_rules_list', { limit: 1000 });
  assert.deepEqual([all.total, all.rules.length, all.nextOffset], [7, 7, null]);
  assert.deepEqual(all.rules.map((r) => r.origin), ['item', ...Array(6).fill('rule')]);
  const paged = [];
  for (let offset = 0; offset !== null;) {
    const p = s.w.must('price_rules_list', { limit: 2, offset });
    assert.equal(p.total, 7);
    paged.push(...p.rules);
    offset = p.nextOffset;
  }
  assert.deepEqual(paged, all.rules);
  // On a day only what counts that day.
  const on = (at) => s.list({ at }).filter((r) => r.origin === 'rule').map((r) => r.id);
  assert.deepEqual([on('2026-07-15'), on(DAY), on('2026-07-17')], [[ids.over], [ids.live], [ids.planned]]);
  s.set(ids.live, "stopped_by = 'user_2', stopped_at = 't', stop_reason = 'falsch', decided_by = 'user_3', decided_at = 't', close_requested_by = 'user_4', close_requested_at = 't', close_last_day = ?, close_withdraw = 1", DAY);
  const { rule: marked } = s.w.must('price_rules_get', { id: ids.live });
  assert.deepEqual([marked.stoppedBy, marked.stopReason, marked.decidedBy, marked.closeRequestedBy, marked.closeLastDay, marked.closeWithdraw], ['user_2', 'falsch', 'user_3', 'user_4', DAY, true]);
  assert.equal(s.w.run('price_rules_list', { state: 'immer' }).error, 'invalid_input');
  s.must('settings_set', { key: 'items.price.rules', value: 'off' });
  assert.deepEqual(s.list().map((r) => r.origin), ['item']);
  assert.equal(s.w.run('price_rules_list', { state: 'withdrawn' }).error, 'invalid_input');
});

test('asked for a customer, an item or a list, only the rules that reach them', () => {
  const s = shop();
  const second = s.must('create_item', { name: 'Rohr', sku: 'R', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 3700, defaultTaxCode: 'UST81' }).item.id;
  const all = s.rule('live');
  const craft = s.rule('live', { step: 'customer', whoAll: undefined, who: [{ axis: 'segment', value: 'Handwerk' }] });
  const mine = s.rule('live', { whoAll: undefined, who: [{ axis: 'contact', value: s.anna }], whatAll: undefined, what: [{ axis: 'item', value: second }] });
  const but = s.rule('live', { except: [{ axis: 'item', value: s.itemId }] });
  const ask = (input) => s.list(input).filter((r) => r.origin === 'rule').map((r) => r.id);
  assert.deepEqual(ask({ contactId: s.anna }), [all, craft, mine, but]);
  assert.deepEqual(ask({ contactId: s.other }), [all, but]);
  assert.deepEqual(ask({ itemId: s.itemId }), [all, craft]);
  assert.deepEqual(ask({ itemId: second, contactId: s.anna }), [all, craft, mine, but]);
  const priceListId = s.must('price_lists_upsert', { name: 'Handwerk', segment: 'Handwerk' }).priceList.id;
  assert.deepEqual(ask({ priceListId }), []);
});

test('a rule on somebody or something that is gone stays as it was started', () => {
  const s = shop();
  const id = s.rule('live', { whoAll: undefined, who: [{ axis: 'contact', value: s.anna }] });
  s.db.pragma('foreign_keys = OFF');
  s.db.prepare('DELETE FROM contact WHERE id = ?').run(s.anna);
  const { rule } = s.w.must('price_rules_get', { id });
  assert.deepEqual([rule.open, rule.who, rule.gone.length], [[], [{ axis: 'contact', value: s.anna }], 1]);
});

test('no rule that is stored moves a price: not live, not waiting, not in another book', () => {
  const s = shop();
  const q = { itemId: s.itemId, contactId: s.anna, at: DAY };
  const before = [s.w.must('price_resolve', q), s.w.must('price_explain', q)];
  for (const state of STATES) s.rule(state);
  assert.deepEqual([s.w.must('price_resolve', q), s.w.must('price_explain', q)], before);
  const theirs = shop({ store: s.w.store, ids: s.w.ids });
  assert.deepEqual(theirs.list().map((r) => r.origin), ['item']);
  const id = s.rule('live');
  assert.equal(theirs.w.run('price_rules_get', { id }).error, 'not_found');
  assert.equal(theirs.w.run('price_rules_drop', { id, rev: 1, idempotencyKey: 'x' }).error, 'not_found');
});

test('a backup and its restore keep the rule, its rows and its state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-rule-'));
  try {
    const s = shop();
    s.rule('live', { step: 'customer', whoAll: undefined, who: [{ axis: 'segment', value: 'Handwerk' }], valueBp: undefined, scale: { rows: [{ from: 1000, valueBp: -500 }] }, validTo: '2026-12-31' });
    s.db.prepare('INSERT INTO price_trace_rule (workspace_id, trace_id, rule_id) VALUES (?, ?, ?)').run(s.w.workspaceId, 'spur', s.rule('withdrawn'));
    const deps = { store: s.w.store, clock: s.w.ctx.clock, ids: s.w.ids, actor: 'user_1', backupDir: dir };
    const made = createBackup(deps, { workspaceId: s.w.workspaceId, idempotencyKey: 'bk' });
    assert.ok(made.ok, JSON.stringify(made));
    const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: made.artifactRef, newWorkspaceName: 'Kopie GmbH', confirmed: true });
    assert.ok(copy.ok, JSON.stringify(copy));
    const rows = (t, ws) => s.db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ? ORDER BY rowid`).all(ws).map(({ id: _i, rule_id: _r, workspace_id: _w, ...r }) => r);
    for (const t of ['price_rule', 'price_rule_axis', 'price_rule_scale', 'price_rule_edit']) {
      assert.ok(rows(t, s.w.workspaceId).length > 0, t);
      assert.deepEqual(rows(t, copy.workspaceId), rows(t, s.w.workspaceId), t);
    }
    const used = s.db.prepare("SELECT r.state, r.workspace_id AS ws FROM price_trace_rule t JOIN price_rule r ON r.id = t.rule_id WHERE t.workspace_id = ? AND t.trace_id = 'spur'").get(copy.workspaceId);
    assert.deepEqual({ ...used }, { state: 'withdrawn', ws: copy.workspaceId }, 'the copy names its own rule');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the rules a kept price used are written once and stand', () => {
  const s = shop();
  s.db.prepare('INSERT INTO price_trace_rule (workspace_id, trace_id, rule_id) VALUES (?, ?, ?)').run(s.w.workspaceId, 'spur', s.rule('live'));
  assert.throws(() => s.db.prepare("UPDATE price_trace_rule SET rule_id = 'x'").run(), /price_trace_immutable/);
  assert.throws(() => s.db.prepare('DELETE FROM price_trace_rule').run(), /price_trace_immutable/);
});
