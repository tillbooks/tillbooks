// @ts-check
/**
 * O01 small notice (owner, 15.12.2026): `get_update_status` and the once-a-day npm check behind it.
 *
 * The registry is never reached here: every call goes through an injected recorder (`deps.releaseFeed`), and the
 * tests that matter most assert that recorder is NEVER called while the setting is `ask` or `off`. Every support
 * folder is a fresh temp directory; nothing reads or writes a real home. Versions are synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_INTERVALS,
  channelOf,
  hiddenBySkip,
  installKindOf,
  readUpdateCache,
  refreshUpdateCache,
  runningInstallKind,
  updateCommand,
  updateStatus,
  VERSION_LIST_URL,
  versionDocUrl,
} from '../../dist/core/releases/updateCheck.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ROOT = new URL('../../', import.meta.url);
const T0 = '2026-12-15T08:00:00.000Z';

/** A version one patch above the running one, on the same channel (synthetic). */
function bumped(version = TILL_PACKAGE_VERSION, by = 1) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version);
  assert.ok(m, `not a version: ${version}`);
  if (m[4] !== undefined) {
    const parts = m[4].split('.');
    const last = Number(parts[parts.length - 1]);
    parts[parts.length - 1] = Number.isInteger(last) ? String(last + by) : `${parts[parts.length - 1]}.${by}`;
    return `${m[1]}.${m[2]}.${m[3]}-${parts.join('.')}`;
  }
  return `${m[1]}.${m[2]}.${Number(m[3]) + by}`;
}

/**
 * A registry recorder: every URL asked, and the answers it gives.
 * @param {{ latest?: string, generation?: number | null, securityVersion?: unknown, failTags?: boolean, failDoc?: boolean, versions?: unknown }} opts
 */
function recorder(opts = {}) {
  /** @type {string[]} */
  const calls = [];
  const channel = channelOf(TILL_PACKAGE_VERSION);
  return {
    calls,
    /** @param {string} url */
    async getJson(url) {
      calls.push(url);
      if (url === VERSION_LIST_URL) {
        if (opts.failTags) throw new Error('offline');
        return { name: 'tillbooks', 'dist-tags': { [channel]: opts.latest ?? bumped() }, versions: opts.versions ?? { [TILL_PACKAGE_VERSION]: {}, [bumped()]: {} } };
      }
      if (opts.failDoc) throw new Error('offline');
      return opts.generation === null || opts.generation === undefined ? { name: 'tillbooks', version: opts.latest } : { name: 'tillbooks', till: { bookGeneration: opts.generation, securityVersion: opts.securityVersion } };
    },
  };
}

/** @param {ReturnType<typeof recorder>} feed @param {string} [now] */
function fixture(feed, now = T0) {
  const dir = mkdtempSync(join(tmpdir(), 'till-update-check-'));
  const base = freshDeps();
  /** @type {any} */
  const deps = { ...base, supportDir: dir, releaseFeed: feed, clock: { now: () => now } };
  const { workspaceId } = mintWorkspace(deps);
  /** @param {string} value */
  const setCheck = (value) => {
    const r = /** @type {any} */ (getAction('settings_set')?.run({ ...deps, actor: 'studio' }, { workspaceId, key: 'releases.update_check', value, reason: 'Test', idempotencyKey: `uc-${value}-${Math.random()}` }));
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const status = async () => /** @type {any} */ (await getAction('get_update_status')?.runAsync?.(deps, { workspaceId }));
  return { dir, deps, workspaceId, setCheck, status, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the newest data migration is the generation of this build: a step past it never runs, and an older TILL would open the book', () => {
  assert.equal(DATA_MIGRATIONS.at(-1)?.generation, SCHEMA_GENERATION);
});

test('package.json declares the book generation this build writes (till.bookGeneration === SCHEMA_GENERATION)', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8'));
  assert.equal(pkg.till?.bookGeneration, SCHEMA_GENERATION, 'bump "till": { "bookGeneration" } in package.json together with SCHEMA_GENERATION');
});

test('the default is ask, and ask sends nothing: the registry reader is never called', async () => {
  const feed = recorder();
  const fx = fixture(feed);
  try {
    const first = await fx.status();
    assert.equal(first.ok, true);
    assert.equal(first.setting, 'ask');
    assert.equal(first.latest, null);
    assert.equal(first.newer, false);
    assert.deepEqual(feed.calls, [], 'no request while the setting is ask');
    assert.equal(readUpdateCache(fx.dir), null, 'nothing written either');
  } finally {
    fx.done();
  }
});

test('off sends nothing, also after it was on and a day has passed', async () => {
  const feed = recorder();
  const fx = fixture(feed);
  try {
    fx.setCheck('off');
    const r = await fx.status();
    assert.equal(r.setting, 'off');
    assert.equal(r.latest, null);
    assert.deepEqual(feed.calls, [], 'no request while the setting is off');
  } finally {
    fx.done();
  }
});

test('the synchronous door never asks, whatever the setting', () => {
  const feed = recorder();
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    const r = /** @type {any} */ (getAction('get_update_status')?.run(fx.deps, { workspaceId: fx.workspaceId }));
    assert.equal(r.ok, true);
    assert.equal(r.latest, null);
    assert.deepEqual(feed.calls, []);
  } finally {
    fx.done();
  }
});

test('on: one request a day, the answer names the newer version, the notes and the command', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION });
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    const r = await fx.status();
    const latest = bumped();
    assert.equal(r.latest, latest);
    assert.equal(r.newer, true);
    assert.equal(r.formatChange, false, 'same generation: no format line');
    assert.equal(r.installed, TILL_PACKAGE_VERSION);
    assert.equal(r.releaseNotesUrl, `https://github.com/tillbooks/tillbooks/releases/tag/v${latest}`);
    assert.equal(r.installKind, runningInstallKind());
    assert.equal(r.command, updateCommand(channelOf(TILL_PACKAGE_VERSION), runningInstallKind()));
    assert.equal(r.checkedAt, T0);
    assert.deepEqual(feed.calls, [VERSION_LIST_URL, versionDocUrl(latest)]);
    // The same day: answered from the cache, no second request.
    await fx.status();
    await fx.status();
    assert.equal(feed.calls.length, 2, 'at most once a day');
  } finally {
    fx.done();
  }
});

test('the throttle opens again after a day, not before', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION });
  let now = T0;
  const fx = fixture(feed);
  fx.deps.clock = { now: () => now };
  try {
    fx.setCheck('on');
    await fx.status();
    assert.equal(feed.calls.length, 2);
    now = new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS - 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 2, 'one second short of a day: no request');
    now = new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 4, 'a day later: asked again');
  } finally {
    fx.done();
  }
});

test('a failed request counts as the day\'s, shows no newer version and is not retried the same day', async () => {
  const feed = recorder({ failTags: true });
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    const r = await fx.status();
    assert.equal(r.ok, true, 'a network failure is no error');
    assert.equal(r.newer, false);
    assert.equal(r.latest, null);
    await fx.status();
    assert.equal(feed.calls.length, 1);
  } finally {
    fx.done();
  }
});

test('format line: a higher declared generation is a format change', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION + 1 });
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    assert.equal((await fx.status()).formatChange, true);
  } finally {
    fx.done();
  }
});

test('format line: no declared generation (an older release) and an unreadable document both read unknown', async () => {
  for (const opts of [{ generation: null }, { failDoc: true }]) {
    const feed = recorder(opts);
    const fx = fixture(feed);
    try {
      fx.setCheck('on');
      const r = await fx.status();
      assert.equal(r.newer, true);
      assert.equal(r.formatChange, 'unknown', JSON.stringify(opts));
    } finally {
      fx.done();
    }
  }
});

test('security: true when the way to the newest version holds a security repair this install lacks, never guessed', async () => {
  const fix = bumped();
  const later = bumped(TILL_PACKAGE_VERSION, 2);
  for (const [opts, expected] of /** @type {const} */ ([
    [{ latest: fix, securityVersion: fix }, true],
    [{ latest: later, securityVersion: fix }, true], // the repair was skipped: the later version still says so
    [{ latest: later, securityVersion: TILL_PACKAGE_VERSION }, false], // this install has the repair
    [{ latest: later }, false],
    [{ latest: later, securityVersion: 'soon' }, false],
    [{ latest: later, securityVersion: fix, failDoc: true }, false],
  ])) {
    const fx = fixture(recorder({ generation: SCHEMA_GENERATION, ...opts }));
    try {
      assert.equal((await fx.status()).security, false, 'nothing is claimed before the check is on');
      fx.setCheck('on');
      assert.equal((await fx.status()).security, expected, JSON.stringify(opts));
    } finally {
      fx.done();
    }
  }
});

test('the same version on the channel is not newer, and its document is not fetched', async () => {
  const feed = recorder({ latest: TILL_PACKAGE_VERSION });
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    const r = await fx.status();
    assert.equal(r.newer, false);
    assert.equal(r.releaseNotesUrl, null);
    assert.deepEqual(feed.calls, [VERSION_LIST_URL]);
  } finally {
    fx.done();
  }
});

test('skip hides that version and older ones, never a higher one', async () => {
  assert.equal(hiddenBySkip('1.0.0-beta.12', '1.0.0-beta.12'), true);
  assert.equal(hiddenBySkip('1.0.0-beta.11', '1.0.0-beta.12'), true);
  assert.equal(hiddenBySkip('1.0.0-beta.13', '1.0.0-beta.12'), false);
  assert.equal(hiddenBySkip('1.0.0', '1.0.0-beta.12'), false, 'the release is higher than its pre-releases');
  assert.equal(hiddenBySkip('1.0.0-beta.12', ''), false);
  // Through the verb: the person's preference.
  const latest = bumped();
  const feed = recorder({ latest, generation: SCHEMA_GENERATION });
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    const prefsSet = /** @type {any} */ (getAction('prefs_set')?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, key: 'releases.skipped_version', value: latest }));
    assert.equal(prefsSet.ok, true, JSON.stringify(prefsSet));
    const studio = { ...fx.deps, actor: 'studio' };
    const skipped = /** @type {any} */ (await getAction('get_update_status')?.runAsync?.(studio, { workspaceId: fx.workspaceId }));
    assert.equal(skipped.newer, true, 'newer stays true: the skip is the person\'s, not the fact');
    assert.equal(skipped.skipped, true);
    // A higher version appears the next day: shown again.
    const higher = bumped(TILL_PACKAGE_VERSION, 2);
    const feed2 = recorder({ latest: higher, generation: SCHEMA_GENERATION });
    studio.releaseFeed = feed2;
    studio.clock = { now: () => new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS + 1).toISOString() };
    const again = /** @type {any} */ (await getAction('get_update_status')?.runAsync?.(studio, { workspaceId: fx.workspaceId }));
    assert.equal(again.latest, higher);
    assert.equal(again.skipped, false);
  } finally {
    fx.done();
  }
});

test('no support folder: no throttle to keep, so no request at all', async () => {
  const feed = recorder();
  const fx = fixture(feed);
  try {
    fx.setCheck('on');
    delete fx.deps.supportDir;
    const r = await fx.status();
    assert.equal(r.ok, true);
    assert.equal(r.latest, null);
    assert.deepEqual(feed.calls, []);
  } finally {
    fx.done();
  }
});

test('the setting is human-only, not portable, and asks by default', async () => {
  const { settingDef } = await import('../../dist/core/settings/index.js');
  const def = settingDef('releases.update_check');
  assert.ok(def);
  assert.equal(def.default, 'ask');
  assert.deepEqual(def.schema, { type: 'enum', values: ['ask', 'on', 'off'] });
  assert.equal(def.humanOnly, true);
  assert.equal(def.portable, 'computer');
});

test('the update line follows the install kind: npx run, global install, anything else has none', () => {
  assert.equal(installKindOf('/Users/x/.npm/_npx/abc123/node_modules/tillbooks/dist/core/releases/updateCheck.js'), 'npx');
  assert.equal(installKindOf('/usr/local/lib/node_modules/tillbooks/dist/core/releases/updateCheck.js'), 'global');
  assert.equal(installKindOf('C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\tillbooks\\dist\\a.js'), 'global');
  for (const other of [
    '/Applications/TILL.app/Contents/Resources/payload/dist/core/releases/updateCheck.js',
    '/Users/x/.till/runtime/node_modules/tillbooks/dist/a.js',
    '/Users/x/tillbooks/dist/core/releases/updateCheck.js',
  ]) {
    assert.equal(installKindOf(other), 'other', other);
  }
  assert.equal(updateCommand('beta', 'npx'), 'npx -y tillbooks@beta up');
  assert.equal(updateCommand('latest', 'global'), 'npm install -g tillbooks@latest');
  assert.equal(updateCommand('beta', 'other'), null);
  /** @type {import('../../dist/core/releases/updateCheck.js').UpdateCache} */
  const cache = { installed: '1.0.0-beta.1', channel: 'beta', attemptedAt: T0, checkedAt: T0, latest: '1.0.0-beta.2', bookGeneration: 1, securityVersion: null, warnings: {}, warningsCheckedAt: null };
  /** @type {Array<[import('../../dist/core/releases/updateCheck.js').InstallKind, string | null]>} */
  const kinds = [['npx', 'npx -y tillbooks@beta up'], ['global', 'npm install -g tillbooks@beta'], ['other', null]];
  for (const [kind, command] of kinds) {
    const r = updateStatus({ installed: '1.0.0-beta.1', setting: 'on', cache, ownGeneration: 1, installKind: kind });
    assert.equal(r.command, command, kind);
    assert.equal(r.installKind, kind);
  }
});

test('a failed request keeps the earlier good answer of the same install and channel', async () => {
  const fx = fixture(recorder({ generation: SCHEMA_GENERATION }));
  try {
    const installed = TILL_PACKAGE_VERSION;
    const good = recorder({ generation: SCHEMA_GENERATION });
    await refreshUpdateCache({ installed, setting: 'on', supportDir: fx.dir, now: T0, feed: good });
    const before = readUpdateCache(fx.dir);
    assert.equal(before?.latest, bumped());
    const later = new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await refreshUpdateCache({ installed, setting: 'on', supportDir: fx.dir, now: later, feed: recorder({ failTags: true }) });
    const after = readUpdateCache(fx.dir);
    assert.equal(after?.attemptedAt, later, 'the failed attempt still counts as the day\'s');
    assert.equal(after?.latest, before?.latest);
    assert.equal(after?.bookGeneration, before?.bookGeneration);
    assert.equal(after?.checkedAt, before?.checkedAt);
  } finally {
    fx.done();
  }
});

test('a failed version document keeps the earlier generation for the same latest version', async () => {
  const fx = fixture(recorder());
  try {
    const installed = TILL_PACKAGE_VERSION;
    await refreshUpdateCache({ installed, setting: 'on', supportDir: fx.dir, now: T0, feed: recorder({ generation: SCHEMA_GENERATION + 1 }) });
    const later = new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await refreshUpdateCache({ installed, setting: 'on', supportDir: fx.dir, now: later, feed: recorder({ failDoc: true }) });
    const same = readUpdateCache(fx.dir);
    assert.equal(same?.latest, bumped());
    assert.equal(same?.bookGeneration, SCHEMA_GENERATION + 1, 'same latest: the earlier generation stays');
    const third = new Date(Date.parse(later) + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await refreshUpdateCache({ installed, setting: 'on', supportDir: fx.dir, now: third, feed: recorder({ failDoc: true, latest: bumped(TILL_PACKAGE_VERSION, 2) }) });
    assert.equal(readUpdateCache(fx.dir)?.bookGeneration, null, 'a different latest: nothing is carried over');
  } finally {
    fx.done();
  }
});

// --- D276 (owner, 16.12.2026): how often a running TILL looks again, and the person's «Jetzt suchen». ---

test('releases.update_interval: daily by default, 6h and weekly; a workspace setting, not portable', async () => {
  const { settingDef } = await import('../../dist/core/settings/index.js');
  const def = settingDef('releases.update_interval');
  assert.ok(def);
  assert.equal(def.default, 'daily');
  assert.deepEqual(def.schema, { type: 'enum', values: ['daily', '6h', 'weekly'] });
  assert.equal(def.portable, 'computer');
  assert.equal(UPDATE_INTERVALS.daily, UPDATE_CHECK_INTERVAL_MS);
  assert.equal(UPDATE_INTERVALS['6h'], 6 * 60 * 60 * 1000);
  assert.equal(UPDATE_INTERVALS.weekly, 7 * UPDATE_CHECK_INTERVAL_MS);
});

test('releases.update_interval is human-only like releases.update_check: even at dial auto an agent only proposes it (D276 critic S2)', async () => {
  const { settingDef, getSetting } = await import('../../dist/core/settings/index.js');
  const { handleRest } = await import('../../dist/api/rest.js');
  const { makeContext } = await import('../../dist/core/context.js');
  const fx = fixture(recorder());
  const studio = { ...fx.deps, actor: 'studio' };
  try {
    for (const key of ['releases.update_check', 'releases.update_interval']) assert.equal(settingDef(key)?.humanOnly, true, `${key} is human only`);
    const dial = /** @type {any} */ (handleRest('set_agent_dial', { workspaceId: fx.workspaceId, capability: 'customize', level: 'auto', idempotencyKey: `dial-${Math.random()}` }, studio).body);
    assert.equal(dial.ok, true, JSON.stringify(dial));
    const r = /** @type {any} */ (handleRest('settings_set', { workspaceId: fx.workspaceId, key: 'releases.update_interval', value: '6h', reason: 'Test', idempotencyKey: `ui-agent-${Math.random()}` }, { ...fx.deps, actor: 'agent' }).body);
    assert.equal(r.drafted, true, JSON.stringify(r));
    assert.equal(r.reason, 'person_only');
    const ctx = makeContext(fx.deps.store, /** @type {any} */ ({ workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids }));
    assert.equal(getSetting(ctx, 'releases.update_interval'), 'daily', 'the agent changed nothing; a person approves the Vorschlag');
  } finally {
    fx.done();
  }
});

test('the interval setting moves the throttle: 6h asks again after six hours, weekly not after a day', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION });
  let now = T0;
  const fx = fixture(feed);
  fx.deps.clock = { now: () => now };
  const setInterval = (/** @type {string} */ value) => {
    const r = /** @type {any} */ (getAction('settings_set')?.run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, key: 'releases.update_interval', value, reason: 'Test', idempotencyKey: `ui-${value}-${Math.random()}` }));
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  try {
    fx.setCheck('on');
    setInterval('6h');
    const first = await fx.status();
    assert.equal(first.interval, '6h');
    assert.equal(feed.calls.length, 2);
    now = new Date(Date.parse(T0) + 6 * 60 * 60 * 1000 - 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 2, 'one second short of six hours: no request');
    now = new Date(Date.parse(T0) + 6 * 60 * 60 * 1000 + 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 4, 'six hours later: asked again');
    setInterval('weekly');
    const t1 = Date.parse(now);
    now = new Date(t1 + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 4, 'weekly: a day later is not enough');
    now = new Date(t1 + 7 * UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    await fx.status();
    assert.equal(feed.calls.length, 6, 'a week later: asked again');
  } finally {
    fx.done();
  }
});

test('refresh: true asks at once inside the interval, never twice within half a minute, and never while off or ask', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION });
  let now = T0;
  const fx = fixture(feed);
  fx.deps.clock = { now: () => now };
  // «Jetzt suchen» is a person's click: the Studio seat (the fixture's own deps are the agent seat).
  const refresh = async () => /** @type {any} */ (await getAction('get_update_status')?.runAsync?.({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, refresh: true }));
  try {
    const asked = await refresh();
    assert.equal(asked.refresh, 'not_on');
    assert.equal(asked.setting, 'ask');
    assert.deepEqual(feed.calls, [], 'refresh while ask sends nothing');
    fx.setCheck('off');
    await refresh();
    assert.deepEqual(feed.calls, [], 'refresh while off sends nothing');
    fx.setCheck('on');
    await fx.status();
    assert.equal(feed.calls.length, 2);
    now = new Date(Date.parse(T0) + 10 * 1000).toISOString();
    await refresh();
    assert.equal(feed.calls.length, 2, 'ten seconds after the last attempt: held');
    now = new Date(Date.parse(T0) + 60 * 60 * 1000).toISOString();
    const r = await refresh();
    assert.equal(feed.calls.length, 4, 'an hour later, inside the day: asked at once');
    assert.equal(r.refresh, 'asked');
    assert.equal(r.checkedAt, now);
    assert.equal(r.attemptedAt, now);
    assert.equal(r.lastCheckFailed, false);
    const bad = /** @type {any} */ (await getAction('get_update_status')?.runAsync?.(fx.deps, { workspaceId: fx.workspaceId, refresh: 'yes' }));
    assert.equal(bad.ok, false);
  } finally {
    fx.done();
  }
});

test('refresh: true from a governed seat (agent, plugin, token) never forces a request: it answers from the cache within the interval and says why', async () => {
  const feed = recorder({ generation: SCHEMA_GENERATION });
  let now = T0;
  const fx = fixture(feed);
  fx.deps.clock = { now: () => now };
  /** @param {string} actor */
  const refreshAs = async (actor) => /** @type {any} */ (await getAction('get_update_status')?.runAsync?.({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, refresh: true }));
  try {
    const off = await refreshAs('agent');
    assert.deepEqual(feed.calls, [], 'ask: an agent refresh sends nothing');
    assert.equal(off.refresh, 'person_only');
    fx.setCheck('off');
    await refreshAs('agent');
    assert.deepEqual(feed.calls, [], 'off: an agent refresh sends nothing');
    fx.setCheck('on');
    // The interval's own request is still due on the first read: an agent seat gets the ordinary daily check.
    const first = await refreshAs('agent');
    assert.equal(feed.calls.length, 2, 'the interval\'s first request is the ordinary one');
    assert.equal(first.refresh, 'person_only');
    for (const minutes of [1, 31, 60, 600]) {
      now = new Date(Date.parse(T0) + minutes * 60 * 1000).toISOString();
      // A plugin is dispatched as the person who installed it ('studio' here), and is still not a person (D161.2).
      const asPlugin = () => withinPluginCall('studio', () => refreshAs('studio'));
      for (const [who, call] of /** @type {const} */ ([['agent', () => refreshAs('agent')], ['token', () => refreshAs('token:tok_1')], ['plugin', asPlugin]])) {
        const r = await call();
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.refresh, 'person_only', `${who} at +${minutes} min`);
        assert.equal(r.checkedAt, T0, 'the answer comes from the cache');
      }
    }
    assert.equal(feed.calls.length, 2, 'no governed seat forced a request inside the day');
    // The person's click still asks at once.
    const person = await refreshAs('studio');
    assert.equal(person.refresh, 'asked');
    assert.equal(feed.calls.length, 4);
  } finally {
    fx.done();
  }
});

test('offline: lastCheckFailed is true and checkedAt keeps the last success (the dialog says when it last worked)', async () => {
  let fail = false;
  const inner = recorder({ generation: SCHEMA_GENERATION });
  const feed = { calls: inner.calls, getJson: async (/** @type {string} */ url) => { if (fail) { inner.calls.push(url); throw new Error('offline'); } return inner.getJson(url); } };
  let now = T0;
  const fx = fixture(/** @type {any} */ (feed));
  fx.deps.clock = { now: () => now };
  try {
    fx.setCheck('on');
    const ok1 = await fx.status();
    assert.equal(ok1.lastCheckFailed, false);
    fail = true;
    now = new Date(Date.parse(T0) + UPDATE_CHECK_INTERVAL_MS + 1000).toISOString();
    const r = await fx.status();
    assert.equal(r.lastCheckFailed, true);
    assert.equal(r.checkedAt, T0, 'the last success');
    assert.equal(r.attemptedAt, now);
    assert.equal(r.newer, true, 'the earlier answer stays');
  } finally {
    fx.done();
  }
});
