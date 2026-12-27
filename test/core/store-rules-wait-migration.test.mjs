// M01 US-M01.7, the upgrade (`m01-rules-wait`). Up to beta.11 the rules on a schedule of a shared book stood still. The
// clock may start them now, so the update keeps them still until a person switches them on. Every other book is left alone.
//
// Real files on disk opened by the real store, synthetic by construction. Counted on rows, never on a return value.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { TICK_SOURCES } from '../../dist/core/automation/tick.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { call, defineRule, postTemplate } from '../automation/support.mjs';

const KEY = 'automations.scheduler_role';
const BETA_11 = 33;
const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('m01-rules-wait'));
const onlyRules = { bankAutoSync: false, belegeingang: false, ruleMiner: false, autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, assetAutoRun: false, settlementPull: false, procurement: false };

const valueOf = (db, ws) => {
  const row = db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, KEY);
  return row === undefined ? undefined : JSON.parse(row.v);
};
const history = (db, ws) => db.prepare('SELECT seat, capability, new_value_json AS v FROM workspace_setting_change WHERE workspace_id = ? AND key = ?').all(ws, KEY);
const entries = (db, ws) => db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n;

/** One file with a book per case, written as a build of `generation` left it. */
function world(cases, generation = BETA_11) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rules-wait-'));
  const file = join(dir, 'till.db');
  const base = { ...freshDeps(), actor: 'studio' };
  const open = () => {
    const store = new SqliteStore({ location: file, clock: base.clock });
    return { ...base, store };
  };
  const deps = open();
  const ids = {};
  for (const [name, build] of Object.entries(cases)) {
    const { workspaceId, accId } = mintWorkspace(deps, `Muster ${name}`, `ws-${name}`);
    ids[name] = workspaceId;
    build({ deps, workspaceId, accId, name });
  }
  deps.store.db.pragma(`user_version = ${generation}`);
  deps.store.close();
  return { ids, open, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const rule = (w, event = 'schedule.daily', template = postTemplate(w.accId)) =>
  defineRule(w.deps, w.workspaceId, { name: 'Täglich', event, tool: 'post_entry', template }, `${w.name}-rule`);
const invite = (w) =>
  assert.equal(call(w.deps, 'invite_member', { workspaceId: w.workspaceId, email: `${w.name}@muster.example`, role: 'viewer', idempotencyKey: `${w.name}-invite` }).ok, true);
const choose = (w, value, n) =>
  assert.equal(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: KEY, value, idempotencyKey: `${w.name}-set-${n}` }).ok, true);

test('the step is part of the shipped format', () => {
  assert.ok(step);
  assert.ok(SCHEMA_GENERATION >= step.generation);
});

test('only a shared book with a rule that stood still waits; every other book is left alone', () => {
  const w = world({
    shared: (x) => { rule(x); invite(x); },
    alone: (x) => rule(x),
    sharedNoRule: (x) => invite(x),
    sharedOff: (x) => { const id = rule(x); invite(x); assert.equal(call(x.deps, 'disable_automation_rule', { workspaceId: x.workspaceId, ruleId: id }).ok, true); },
    sharedOnEvent: (x) => { rule(x, 'contact.created'); invite(x); },
    chosen: (x) => { rule(x); invite(x); choose(x, 'none', 1); choose(x, 'tick', 2); },
  });
  try {
    const { store } = w.open();
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    const values = Object.fromEntries(Object.entries(w.ids).map(([name, id]) => [name, valueOf(store.db, id)]));
    assert.deepEqual(values, { shared: 'none', alone: undefined, sharedNoRule: undefined, sharedOff: undefined, sharedOnEvent: undefined, chosen: 'tick' });
    assert.deepEqual(history(store.db, w.ids.shared), [{ seat: 'system', capability: 'migration', v: '"none"' }]);
    step.apply(store.db);
    assert.equal(history(store.db, w.ids.shared).length, 1, 'a second run changes nothing');
    store.close();
  } finally {
    w.done();
  }
});

test('each kind of rule that waits for the clock holds its book; an archived rule does not', () => {
  const events = ['schedule.daily', 'schedule.weekly', 'schedule.monthly', 'task.due', 'project.budget_reached', 'asset.warranty_due'];
  // `recurring.renewal_soon` came after beta.11: no book of that release holds a rule on it.
  assert.deepEqual([...events, 'recurring.renewal_soon'].sort(), TICK_SOURCES.flatMap((x) => [...x.events]).sort(), 'a new timed event did not stand still in beta.11: decide here');
  const w = world({
    ...Object.fromEntries(events.map((event, i) => [`event${i}`, (x) => { rule(x, event); invite(x); }])),
    archived: (x) => {
      const ruleId = rule(x);
      invite(x);
      x.deps.store.db.prepare('UPDATE automation_rule SET archived = 1 WHERE workspace_id = ? AND id = ?').run(x.workspaceId, ruleId);
    },
  });
  try {
    const { store } = w.open();
    for (const [i, event] of events.entries()) assert.equal(valueOf(store.db, w.ids[`event${i}`]), 'none', event);
    assert.equal(valueOf(store.db, w.ids.archived), undefined);
    store.close();
  } finally {
    w.done();
  }
});

test('an answer somebody gave stands: a stored one, and one taken back, whose history row is all that is left', () => {
  const w = world({
    stored: (x) => {
      rule(x);
      invite(x);
      x.deps.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, '\"tick\"', ?, 'studio')").run(x.workspaceId, KEY, x.deps.clock.now());
    },
    takenBack: (x) => {
      rule(x);
      invite(x);
      choose(x, 'none', 1);
      const back = call(x.deps, 'settings_reset', { workspaceId: x.workspaceId, key: KEY, idempotencyKey: `${x.name}-reset` });
      assert.equal(back.ok, true, JSON.stringify(back));
      assert.equal(valueOf(x.deps.store.db, x.workspaceId), undefined);
    },
  });
  try {
    const { store } = w.open();
    assert.equal(valueOf(store.db, w.ids.stored), 'tick');
    assert.equal(valueOf(store.db, w.ids.takenBack), undefined);
    store.close();
  } finally {
    w.done();
  }
});

test('nothing books in the first minute after the update; it does once a person switches the rules on; a book of one person never stopped', () => {
  const w = world({ shared: (x) => { rule(x); invite(x); }, alone: (x) => rule(x) });
  try {
    const deps = w.open();
    const { db } = deps.store;
    const tick = () => createScheduler(deps, { ...onlyRules, now: () => new Date(deps.clock.now()) }).tickOnce();
    tick();
    assert.equal(entries(db, w.ids.shared), 0);
    assert.equal(entries(db, w.ids.alone), 1);
    const state = call(deps, 'list_automation_rules', { workspaceId: w.ids.shared }).timedRules;
    assert.equal(state.state, 'off');
    assert.equal(state.setting, KEY);
    assert.ok(state.rules > 0);
    assert.equal(call(deps, 'settings_set', { workspaceId: w.ids.shared, key: KEY, value: 'tick', idempotencyKey: 'yes' }).ok, true);
    tick();
    tick();
    assert.equal(entries(db, w.ids.shared), 1);
    deps.store.close();
  } finally {
    w.done();
  }
});

test('the last book format without the clock in shared books still waits; the next one already ran its rules', () => {
  for (const [generation, value] of [[45, 'none'], [46, undefined]]) {
    const w = world({ shared: (x) => { rule(x); invite(x); } }, generation);
    try {
      const { store } = w.open();
      assert.equal(valueOf(store.db, w.ids.shared), value, `generation ${generation}`);
      store.close();
    } finally {
      w.done();
    }
  }
});
