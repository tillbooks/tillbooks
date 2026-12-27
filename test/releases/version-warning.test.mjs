// @ts-check
/**
 * O01 §2d (owner, 24.12.2026): the publisher's warning about a published version. What is asked (never the running
 * version, never before a yes, never one request more), whose warning is shown, how a hostile text arrives, and what an
 * agent reads. No request leaves: every call goes through an injected recorder. Texts and versions are invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UPDATE_CHECK_INTERVAL_MS, VERSION_LIST_URL, cachePath, channelOf, fetchReleaseFeed, readUpdateCache, updateStatus, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { WARNING_HANDLING, WARNING_TEXT_MAX, cleanWarningText, cleanWarnings, warningFor, warningsOf } from '../../dist/core/releases/versionWarning.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { landComputerSetting } from '../../dist/core/settings/computerSettings.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const later = (/** @type {number} */ days) => new Date(Date.parse(T0) + days * (UPDATE_CHECK_INTERVAL_MS + 1000)).toISOString();
const NEXT = `${TILL_PACKAGE_VERSION}${channelOf(TILL_PACKAGE_VERSION) === 'beta' ? '' : '-beta'}.1`;
const TEXT = 'Beispiel: Der Rabatt auf Gutschriften war zu hoch. Prüf deine Gutschriften seit dem 1. Dezember.';

/** @param {{ on?: boolean }} [opts] */
function world(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-warning-'));
  /** @type {{ calls: string[], down: boolean, latest: string, warned: Record<string, unknown>, list?: unknown }} */
  const npm = { calls: [], down: false, latest: TILL_PACKAGE_VERSION, warned: {} };
  let now = T0;
  const releaseFeed = {
    async getJson(/** @type {string} */ url) {
      npm.calls.push(url);
      if (npm.down) throw new Error('offline');
      const tags = { [channelOf(TILL_PACKAGE_VERSION)]: npm.latest };
      if (url !== VERSION_LIST_URL) return { till: { bookGeneration: 1 } };
      if (npm.list !== undefined) return npm.list;
      const versions = Object.fromEntries([TILL_PACKAGE_VERSION, NEXT, ...Object.keys(npm.warned)].map((v) => [v, { version: v, ...(v in npm.warned ? { deprecated: npm.warned[v] } : {}) }]));
      return { 'dist-tags': tags, versions };
    },
  };
  /** @type {any} */
  const deps = { ...freshDeps(), supportDir: dir, releaseFeed, clock: { now: () => now } };
  const { workspaceId } = mintWorkspace(deps);
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] @param {any} [over] */
  const run = (name, input = {}, actor = 'studio', over = {}) => /** @type {any} */ (getAction(name)?.run({ ...deps, ...over, actor }, { workspaceId, ...input }));
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => {
    const r = run('settings_set', { key, value, reason: 'Test', idempotencyKey: `${key}-${Math.random()}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  if (opts.on !== false) set('releases.update_check', 'on');
  return {
    dir, deps, npm, workspaceId, run, set,
    at: (/** @type {string} */ t) => { now = t; },
    status: async (actor = 'studio', input = {}) => /** @type {any} */ (await getAction('get_update_status')?.runAsync?.({ ...deps, actor }, { workspaceId, ...input })),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the warning about the running version arrives with the version check: one request, and it never names the version', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT, '0.0.1': 'Nicht deine Version' };
    const r = await w.status();
    assert.deepEqual([r.warning.version, r.warning.text, r.warning.read, r.warning.handling], [TILL_PACKAGE_VERSION, TEXT, false, WARNING_HANDLING]);
    assert.equal(r.warnings, 'on');
    assert.equal(r.warningsCheckedAt, T0);
    assert.equal(r.newer, false);
    assert.deepEqual(w.npm.calls, [VERSION_LIST_URL], 'the list in place of the channel names, nothing beside it');
    assert.equal(w.npm.calls.some((u) => u.includes(TILL_PACKAGE_VERSION)), false, 'npm is not told which version runs');
    await w.status();
    assert.equal(w.npm.calls.length, 1, 'still once per interval');
  } finally { w.done(); }
});

test('ask and off: nothing is asked, nothing is read, also not from what an earlier check left', async () => {
  for (const value of ['ask', 'off']) {
    const w = world();
    try {
      w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
      await w.status();
      w.set('releases.update_check', value);
      w.at(later(3));
      const r = await w.status('studio', { refresh: true });
      assert.equal(w.npm.calls.length, 1, `${value}: no request`);
      assert.deepEqual([r.warning, r.latestWarning, r.warningsCheckedAt], [null, null, null]);
      assert.equal('tillWarning' in w.run('workspace_brief', {}, 'agent'), false);
    } finally { w.done(); }
  }
});

test('releases.warnings on does not open the check by itself: a new book sends nothing', async () => {
  const w = world({ on: false });
  try {
    w.set('releases.warnings', 'on');
    const r = await w.status('studio', { refresh: true });
    assert.deepEqual(w.npm.calls, []);
    assert.equal(r.setting, 'ask');
    assert.equal(readUpdateCache(w.dir), null);
  } finally { w.done(); }
});

test('releases.warnings off hides them in that company only, asks the same as before, and back on they are there at once', async () => {
  const w = world();
  try {
    const { workspaceId: other } = mintWorkspace(w.deps, 'Beispiel AG', 'ws-other');
    const asOther = (/** @type {string} */ key, /** @type {string} */ value) => assert.equal(w.run('settings_set', { workspaceId: other, key, value, reason: 'Test', idempotencyKey: `o-${key}` }).ok, true);
    asOther('releases.update_check', 'on');
    asOther('releases.warnings', 'off');
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    for (let day = 0; day < 4; day += 1) {
      w.at(later(day));
      const before = w.npm.calls.length;
      const hidden = await w.status('studio', { workspaceId: other });
      assert.deepEqual([hidden.warnings, hidden.warning, hidden.warningsCheckedAt], ['off', null, null]);
      assert.equal((await w.status()).warning?.text, TEXT, `day ${day}`);
      assert.deepEqual(w.npm.calls.slice(before), [VERSION_LIST_URL], 'one request a day for both, always the same');
      assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.text, TEXT);
      assert.equal('tillWarning' in w.run('workspace_brief', { workspaceId: other }, 'agent'), false);
    }
    const asked = w.npm.calls.length;
    w.set('releases.warnings', 'off');
    assert.equal((await w.status()).warning, null);
    w.set('releases.warnings', 'on');
    assert.equal((await w.status()).warning.text, TEXT);
    assert.equal(w.npm.calls.length, asked, 'the switch itself asks nothing');
  } finally { w.done(); }
});

test('off and npm away for a while: the warning is still known when it is switched on again', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    await w.status();
    w.set('releases.warnings', 'off');
    w.npm.down = true;
    w.at(later(1));
    await w.status();
    w.set('releases.warnings', 'on');
    assert.equal((await w.status()).warning.text, TEXT);
  } finally { w.done(); }
});

test('taken back (an empty text), it is gone at the next check; offline, the last known one stays', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    await w.status();
    w.npm.down = true;
    w.at(later(1));
    const offline = await w.status();
    assert.deepEqual([offline.warning.text, offline.lastCheckFailed, offline.warningsCheckedAt], [TEXT, true, T0]);
    w.npm.down = false;
    w.npm.warned = { [TILL_PACKAGE_VERSION]: '' };
    w.at(later(2));
    assert.equal((await w.status()).warning, null);
  } finally { w.done(); }
});

test('an answer that is no list says nothing about warnings: the last known one stays', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    await w.status();
    for (const [i, list] of [null, [], 'x', {}, { 'dist-tags': {}, versions: {} }, { 'dist-tags': null, versions: [] }, { 'dist-tags': { beta: 7 } }].entries()) {
      w.npm.list = list;
      w.at(later(i + 1));
      const r = await w.status();
      assert.equal(r.ok, true);
      assert.deepEqual([r.warning?.text, r.warningsCheckedAt], [TEXT, T0], JSON.stringify(list));
    }
  } finally { w.done(); }
});

test('half an answer keeps what it does not speak about: channels without versions, warnings without this channel', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    await w.status();
    w.npm.list = { 'dist-tags': { [channelOf(TILL_PACKAGE_VERSION)]: NEXT } };
    w.at(later(1));
    const channels = await w.status();
    assert.deepEqual([channels.newer, channels.warning?.text, channels.warningsCheckedAt], [true, TEXT, T0]);
    w.npm.list = { 'dist-tags': {}, versions: { [TILL_PACKAGE_VERSION]: { deprecated: 'Beispiel: neuer Text' } } };
    w.at(later(2));
    const warnings = await w.status();
    assert.deepEqual([warnings.warning.text, warnings.warningsCheckedAt], ['Beispiel: neuer Text', later(2)]);
  } finally { w.done(); }
});

test('a newer version that carries a warning itself says so', async () => {
  const w = world();
  try {
    w.npm.latest = NEXT;
    w.npm.warned = { [NEXT]: 'Beispiel: Auch diese Version ist betroffen.' };
    const r = await w.status();
    assert.deepEqual([r.newer, r.warning, r.latestWarning.version, r.latestWarning.handling], [true, null, NEXT, WARNING_HANDLING]);
  } finally { w.done(); }
});

test('read is per person and by the text: another person still sees it, a changed text is unread again', async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    const first = await w.status();
    assert.equal(w.run('prefs_set', { key: 'releases.read_warning', value: first.warning.id }).ok, true);
    assert.equal((await w.status()).warning.read, true);
    assert.equal((await w.status('agent')).warning.read, false, 'one reader answers for nobody else');
    w.npm.warned = { [TILL_PACKAGE_VERSION]: `${TEXT} Behoben in der nächsten Version.` };
    w.at(later(1));
    assert.equal((await w.status()).warning.read, false);
  } finally { w.done(); }
});

test('an agent neither silences the warnings nor marks one as read for a person', () => {
  const w = world();
  try {
    assert.equal(settingDef('releases.warnings')?.humanOnly, true);
    assert.deepEqual(landComputerSetting('releases.warnings', '"off"'), { valueJson: null, leftOut: true }, 'nor does a restored backup');
    const drafted = /** @type {any} */ (handleRest('settings_set', { workspaceId: w.workspaceId, key: 'releases.warnings', value: 'off', reason: 'Test', idempotencyKey: 'agent-off' }, { ...w.deps, actor: 'agent' }).body);
    assert.equal(drafted.drafted, true, JSON.stringify(drafted));
    const pref = w.run('prefs_set', { key: 'releases.read_warning', value: 'x', forPerson: 'studio' }, 'agent');
    assert.deepEqual([pref.ok, pref.error, pref.reason], [false, 'pref_not_yours', 'person_only']);
  } finally { w.done(); }
});

test('an agent reads it first: workspace_brief carries it, also narrowed, and is unchanged without one', async () => {
  const w = world();
  try {
    await w.status();
    assert.equal('tillWarning' in w.run('workspace_brief', {}, 'agent'), false);
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    w.at(later(1));
    await w.status();
    const brief = w.run('workspace_brief', { sections: ['notes'] }, 'agent');
    assert.deepEqual([brief.tillWarning.text, brief.tillWarning.handling], [TEXT, WARNING_HANDLING]);
  } finally { w.done(); }
});

test("an agent's stdio server reads what the Studio's TILL heard, asks nothing and writes nothing there", async () => {
  const w = world();
  try {
    w.npm.warned = { [TILL_PACKAGE_VERSION]: TEXT };
    await w.status();
    const before = readFileSync(cachePath(w.dir), 'utf8');
    w.at(later(5));
    const stdio = { ...w.deps, supportDir: undefined, updateCacheDir: w.dir, actor: 'agent' };
    const r = /** @type {any} */ (await getAction('get_update_status')?.runAsync?.(stdio, { workspaceId: w.workspaceId, refresh: true }));
    assert.equal(r.warning.text, TEXT);
    assert.equal(w.run('workspace_brief', {}, 'agent', { supportDir: undefined, updateCacheDir: w.dir }).tillWarning.text, TEXT);
    assert.equal(w.npm.calls.length, 1);
    assert.equal(readFileSync(cachePath(w.dir), 'utf8'), before);
    assert.deepEqual(readdirSync(w.dir), ['update-check.json']);
  } finally { w.done(); }
});

test('a copy of another version finds its own warning in the same list, and not the other one\'s', () => {
  const cache = /** @type {any} */ ({ installed: '1.0.0-beta.1', channel: 'beta', attemptedAt: T0, checkedAt: T0, latest: '1.0.0-beta.3', bookGeneration: null, securityVersion: null, warnings: { '1.0.0-beta.1': 'eins', '1.0.0-beta.2': 'zwei' }, warningsCheckedAt: T0 });
  const of = (/** @type {string} */ installed) => updateStatus({ installed, setting: 'on', cache, ownGeneration: 1 });
  assert.equal(of('1.0.0-beta.2').warning?.text, 'zwei');
  assert.equal(of('1.0.0-beta.2').latest, null, 'the version answer stays the asking copy\'s');
  assert.equal(of('1.0.0-beta.3').warning, null);
});

test('the text is one line of plain text: no control, colour, direction or invisible characters, at most 600', () => {
  assert.equal(cleanWarningText('  Zeile\neins\t\u001b[31mrot\u001b[0m \u202Eum\u200Bge\u0007kehrt\u2066  '), 'Zeile eins rot umgekehrt');
  for (const empty of ['', '   ', '\u200B\u0000', undefined, null, true, 7, {}, ['x']]) assert.equal(cleanWarningText(empty), null);
  assert.equal(cleanWarningText(`Alles gut.${[...Array(17)].map((_, i) => String.fromCodePoint(0xe0100 + i)).join('')}\uFE0F\u034F\u115F`), 'Alles gut.', 'nothing an agent reads and a person cannot see');
  assert.equal(cleanWarningText('\u3164\u2800\uFFA0\u{1D159}\u{13441}\u{16FE4}'), null);
  assert.equal(cleanWarningText(`a${'\u0316'.repeat(200)}b`), `a${'\u0316'.repeat(3)}b`);
  const long = /** @type {string} */ (cleanWarningText('ä😀'.repeat(5000)));
  assert.equal([...long].length, WARNING_TEXT_MAX);
  assert.ok(long.endsWith('…'));
  assert.equal(cleanWarningText(long), long, 'cleaning twice changes nothing');
  assert.equal(cleanWarningText('Grösse, Prüfung: CHF 1’250.50 (8.1 %)'), 'Grösse, Prüfung: CHF 1’250.50 (8.1 %)');
});

test('a list or a stored file with foreign shapes gives no warning and never throws', () => {
  assert.deepEqual(warningsOf({ versions: { '1.0.0': { deprecated: true }, '1.0.1': null, constructor: { deprecated: 'x' }, '../x': { deprecated: 'y' } } }), {});
  assert.deepEqual(cleanWarnings({ [`99.0.0-${'x'.repeat(100)}`]: 'zu lang für eine Version' }), {});
  assert.deepEqual(cleanWarnings('x'), {});
  assert.equal(warningFor({}, 'constructor'), null);
  const w = world();
  try {
    writeFileSync(cachePath(w.dir), JSON.stringify({ installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: null, warnings: { [TILL_PACKAGE_VERSION]: 'a\u202Eb' }, warningsCheckedAt: T0 }));
    assert.equal(w.run('get_update_status').warning.text, 'ab', 'cleaned again when it is read');
    assert.ok(existsSync(cachePath(w.dir)));
  } finally { w.done(); }
});

test('the shipped reader: a list of more than a megabyte arrives, and the request carries nothing about this computer', async () => {
  /** @type {import('node:http').IncomingMessage[]} */
  const seen = [];
  const versions = Object.fromEntries([...Array(1200)].map((_, i) => [`1.0.${i}`, { dist: 'x'.repeat(1000) }]));
  const server = createServer((req, res) => { seen.push(req); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ versions })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const list = /** @type {any} */ (await fetchReleaseFeed.getJson(`http://127.0.0.1:${port}/tillbooks`, 8000));
    assert.equal(Object.keys(list.versions).length, 1200);
    assert.deepEqual([seen.length, seen[0]?.method, seen[0]?.url], [1, 'GET', '/tillbooks']);
    assert.match(readFileSync(new URL('../../dist/core/releases/updateCheck.js', import.meta.url), 'utf8'), /url === VERSION_LIST_URL \? VERSION_LIST_ACCEPT/, 'the short form is asked for');
    assert.doesNotMatch(JSON.stringify(seen[0]?.rawHeaders), new RegExp(`till|${TILL_PACKAGE_VERSION.replaceAll('.', '\\.')}`, 'i'));
  } finally { server.close(); }
});

test('a real `till mcp` hands the agent the warning the Studio heard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-warning-mcp-'));
  const db = join(dir, 'till.db');
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const store = new SqliteStore({ location: db });
  /** @type {any} */
  const deps = { ...freshDeps(), store };
  const { workspaceId } = mintWorkspace(deps);
  const set = /** @type {any} */ (getAction('settings_set')?.run({ ...deps, actor: 'studio' }, { workspaceId, key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 'mcp-on' }));
  assert.equal(set.ok, true, JSON.stringify(set));
  store.close();
  const now = new Date().toISOString();
  writeUpdateCache(dir, { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: now, checkedAt: now, latest: TILL_PACKAGE_VERSION, bookGeneration: null, securityVersion: null, warnings: { [TILL_PACKAGE_VERSION]: TEXT }, warningsCheckedAt: now });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../bin/till.mjs', import.meta.url)), 'mcp'], { env: { PATH: process.env.PATH, HOME: dir, TILL_SUPPORT_DIR: dir, TILL_DB_PATH: db }, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    const send = (/** @type {object} */ m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    let out = '';
    for await (const chunk of child.stdout) {
      out += chunk;
      if (out.includes('"id":1') && !out.includes('"id":2') && out.endsWith('\n')) {
        send({ method: 'notifications/initialized' });
        send({ id: 2, method: 'tools/call', params: { name: 'workspace_brief', arguments: { workspaceId, sections: ['notes'] } } });
      }
      if (out.includes('"id":2') && out.endsWith('\n')) break;
    }
    const answer = JSON.parse(out.split('\n').find((l) => l.includes('"id":2')) ?? '{}');
    const brief = JSON.parse(answer.result.content[0].text);
    assert.deepEqual([brief.tillWarning?.text, brief.tillWarning?.handling], [TEXT, WARNING_HANDLING], JSON.stringify(brief).slice(0, 400));
  } finally {
    child.kill();
    await once(child, 'exit');
    rmSync(dir, { recursive: true, force: true });
  }
});
