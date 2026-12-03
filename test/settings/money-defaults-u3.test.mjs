// @ts-check
// G23 (D230), U3 and U2: MONEY DEFAULTS NEVER MOVE UNDER A RUNNING BOOK, and a retired key keeps its meaning.
//
// THE GUARD. `fixtures/money-defaults.json` records the FIRST default of every money-path setting and is never
// edited for a key already in it. For every snapshot key still live, walking ALL its SETTING_DEFAULT_CHANGES
// entries from the snapshot value must end at the current default; each entry of a non-ask-first key needs its
// `u3-default-pin-<key>` data migration at its generation. A retired snapshot key must be in RETIRED_SETTINGS, and
// a successor's snapshot value equals the retired key's last default or starts a chain from it. A money-path key
// missing from the snapshot reds until it is added. The helpers `pinPreviousDefault` and `renameSetting` are
// proven on a real book below.
//
// SYNTHETIC BY CONSTRUCTION: the fixture workspaces and values are invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SETTINGS,
  RETIRED_SETTINGS,
  SETTING_DEFAULT_CHANGES,
  assertRetirementLedgers,
  isMoneyPathSetting,
  pinPreviousDefault,
  renameSetting,
  settingDef,
} from '../../dist/core/settings/index.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

const SNAPSHOT = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(new URL('./fixtures/money-defaults.json', import.meta.url), 'utf8')));
delete SNAPSHOT._note;

test('U3: every money-path key is in the snapshot of first defaults', () => {
  const missing = SETTINGS.filter((s) => isMoneyPathSetting(s) && !(s.key in SNAPSHOT)).map((s) => s.key);
  assert.deepEqual(missing, [], 'add each new money-path key to test/settings/fixtures/money-defaults.json at its CURRENT default');
});

test('U3: a moved money default is a recorded chain, each step with its pin migration', () => {
  const migrationNames = new Map(DATA_MIGRATIONS.map((m) => [m.generation, m.name]));
  for (const [key, first] of Object.entries(SNAPSHOT)) {
    const def = settingDef(key);
    if (def === undefined) {
      const retired = RETIRED_SETTINGS.find((r) => r.key === key);
      assert.ok(retired !== undefined, `the money-path key ${key} left the registry without a RETIRED_SETTINGS entry`);
      if (retired.successor !== null) {
        const chainLast = SETTING_DEFAULT_CHANGES.filter((c) => c.key === key).reduce((_v, c) => c.to, first);
        const succFirst = SNAPSHOT[retired.successor];
        const succChain = SETTING_DEFAULT_CHANGES.filter((c) => c.key === retired.successor);
        assert.ok(
          succFirst === chainLast || succChain[0]?.from === chainLast,
          `${key} retired to ${retired.successor}: the successor's default must equal ${JSON.stringify(chainLast)} or start a chain from it`,
        );
      }
      continue;
    }
    let value = first;
    for (const change of SETTING_DEFAULT_CHANGES.filter((c) => c.key === key)) {
      assert.equal(change.from, value, `${key}: a default change must start where the previous one ended`);
      value = change.to;
      if (def.askFirst !== true) {
        const name = migrationNames.get(change.generation) ?? '';
        assert.ok(name.startsWith(`u3-default-pin-${key}`), `${key}: the change to ${JSON.stringify(change.to)} needs the data migration u3-default-pin-${key} at generation ${change.generation}`);
      }
    }
    assert.equal(def.default, value, `${key}: its default moved from ${JSON.stringify(first)} without a SETTING_DEFAULT_CHANGES entry (U3)`);
  }
});

test('U2: a retirement with a successor names its rename migration', () => {
  const migrationNames = new Map(DATA_MIGRATIONS.map((m) => [m.generation, m.name]));
  for (const r of RETIRED_SETTINGS) {
    if (r.successor === null) continue;
    assert.ok((migrationNames.get(/** @type {number} */ (r.renameGeneration)) ?? '').startsWith(`u2-rename-${r.key}`), `${r.key} needs u2-rename-${r.key}`);
  }
  // The load-time assertion bites: a retired key that is live again, a successor that is not live.
  const live = settingDef('checklists.attention_window_days');
  assert.ok(live !== undefined);
  assert.throws(() => assertRetirementLedgers(SETTINGS, [{ key: live.key, successor: null, decision: 'x' }], [], []), /live again/);
  assert.throws(() => assertRetirementLedgers(SETTINGS, [{ key: 'old.key', successor: 'no.such_key', decision: 'x', renameGeneration: 1 }], [], []), /not live/);
  assert.throws(() => assertRetirementLedgers(SETTINGS, [{ key: 'old.key', successor: live.key, decision: 'x' }], [], []), /renameGeneration/);
});

/** A raw read of one row (the suites' sqlite rows are untyped). */
const one = (/** @type {any} */ db, /** @type {string} */ sql, /** @type {unknown[]} */ ...args) => /** @type {any} */ (db.prepare(sql).get(...args));

test('U3 helper: pinPreviousDefault pins the followers, overwrites a stale row, leaves an override, skips ask-first', () => {
  const fx = fixture();
  const db = fx.deps.store.db;
  const key = 'payroll.month_guard'; // post family, money path, default refuse
  // Workspace A overrides it; B holds a stale row; C follows the default.
  fx.call('settings_set', { key, value: 'warn', idempotencyKey: 'u3-b' });
  const overridden = /** @type {string} */ (fx.workspaceId);
  const stale = /** @type {string} */ (mintWorkspace(fx.deps, 'Stale GmbH', 'u3-ws-stale').workspaceId);
  const follow = /** @type {string} */ (mintWorkspace(fx.deps, 'Follow GmbH', 'u3-ws-follow').workspaceId);
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, '\"gone\"', 'x', 'x')").run(stale, key);
  const pinned = pinPreviousDefault(db, { key, from: 'refuse', to: 'warn', decision: 'D999', generation: 999 }, '2026-11-22T00:00:00.000Z');
  const value = (/** @type {string} */ ws) => /** @type {{value_json: string} | undefined} */ (db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, key))?.value_json;
  assert.equal(value(overridden), '"warn"', 'an override stays');
  assert.equal(value(stale), '"refuse"', 'a stale row read as the old default, so it is pinned');
  assert.equal(value(follow), '"refuse"', 'a follower keeps the old default');
  assert.equal(pinned, 2);
  const history = /** @type {{seat: string, reason: string}[]} */ (db.prepare('SELECT seat, reason FROM workspace_setting_change WHERE workspace_id = ?').all(follow));
  assert.deepEqual(history, [{ seat: 'system', reason: 'U3: the default moved (D999)' }]);
  // An ask-first key is never pinned: a row would answer the question.
  assert.equal(pinPreviousDefault(db, { key: 'bank.bulk_learned_min', from: 5, to: 3, decision: 'D999', generation: 999 }), 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM workspace_setting WHERE key = 'bank.bulk_learned_min'").n, 0);
});

test('U2 helper: renameSetting moves rows with new history rows, the successor wins, history is never updated', () => {
  const fx = fixture();
  const db = fx.deps.store.db;
  const ws = fx.workspaceId;
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.old_guard', '\"hold\"', 'x', 'x')").run(ws);
  const before = one(db, 'SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?', ws).n;
  const moved = renameSetting(db, { key: 'payroll.old_guard', successor: 'payroll.month_guard', mapValue: { hold: 'warn' }, decision: 'D999', renameGeneration: 999 });
  assert.equal(moved, 1);
  assert.equal(one(db, "SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.month_guard'", ws).value_json, '"warn"');
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.old_guard'", ws).n, 0);
  assert.equal(one(db, 'SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?', ws).n, before + 2, 'one new row per moved row and one for the removed one');
  // Both present: the successor's row wins.
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.old_guard', '\"hold\"', 'x', 'x')").run(ws);
  assert.equal(renameSetting(db, { key: 'payroll.old_guard', successor: 'payroll.month_guard', decision: 'D999', renameGeneration: 999 }), 0);
  assert.equal(one(db, "SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.month_guard'", ws).value_json, '"warn"');
});
