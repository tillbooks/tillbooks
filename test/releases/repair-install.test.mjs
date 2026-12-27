// @ts-check
/**
 * O01 §2d, the owner's pick of 26.12.2026 («TILL repairs it by itself»): what the screens read. The records a condition
 * names and who may read them, the version that repairs, how its install stands for every value of the setting, and the
 * two acts of a person on it. Nothing leaves and nothing installs: npm is a written cache, the installer an injected
 * recorder. Every text, name, figure and address is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { channelOf, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { splitWarningMark, warningFor } from '../../dist/core/releases/versionWarning.js';
import { vatReturnName } from '../../dist/core/releases/warningChecks.js';
import { NO_REPAIR_INSTALLER, repairInstallModeOf, repairInstallView, repairOf, sayVersion } from '../../dist/core/releases/repairInstall.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { landComputerSetting } from '../../dist/core/settings/computerSettings.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const TEXT = 'Beispiel: Skonto wird in der MWST-Abrechnung doppelt abgezogen.';
const NOW = TILL_PACKAGE_VERSION;
const FIX = `${TILL_PACKAGE_VERSION}.1`;
const LATER = `${TILL_PACKAGE_VERSION}.2`;

/** @param {{ installKind?: string, port?: any }} [opts] */
function world(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-'));
  /** @type {any} */
  const deps = { ...freshDeps(T0), supportDir: dir, actor: 'studio', ...(opts.installKind ? { installKind: opts.installKind } : {}), ...(opts.port ? { repairInstall: opts.port } : {}) };
  const { workspaceId, accId } = mintWorkspace(deps);
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const run = (name, input = {}, actor = 'studio') => /** @type {any} */ (getAction(name)?.run({ ...deps, actor }, { workspaceId, ...input }));
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const must = (name, input = {}, actor = 'studio') => {
    const r = run(name, input, actor);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  let n = 0;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value) => must('settings_set', { key, value, reason: 'Test', idempotencyKey: `${key}-${(n += 1)}` });
  set('releases.update_check', 'on');
  /** What npm said last: the warned versions, the newest version, and whether that one changes the book format. */
  const npm = (/** @type {Record<string, string>} */ warned, latest = NOW, bookGeneration = SCHEMA_GENERATION) =>
    writeUpdateCache(dir, { installed: NOW, channel: channelOf(NOW), attemptedAt: T0, checkedAt: T0, latest, bookGeneration, securityVersion: null, warnings: warned, warningsCheckedAt: T0 });
  return {
    dir, deps, workspaceId, accId, run, must, set, npm,
    status: (actor = 'studio', input = {}) => must('get_update_status', input, actor),
    /** MWST on, effektiv: the company files a return per quarter. */
    vat: () => must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'cfg' }),
    /** A taxable sale of an invented amount on `date`. */
    sale: (/** @type {string} */ date, /** @type {number} */ net) => {
      const tax = Math.round(net * 0.081);
      return must('post_entry', {
        date, source: 'manual', idempotencyKey: `s-${date}-${net}`,
        lines: [{ account: accId('1100'), debit: net + tax }, { account: accId('3200'), credit: net, taxCode: 'UST81', taxBase: net, taxAmount: tax, supplyDate: date }, { account: accId('2200'), credit: tax }],
      });
    },
    /** A second person with exactly these rights. */
    person: (/** @type {string[]} */ capabilities) => {
      const invited = must('invite_member', { email: 'lea.muster@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'inv-1' });
      must('accept_invite', { token: invited.token }, 'person:lea');
      const role = must('define_role', { name: 'Eigene Rolle', capabilities, idempotencyKey: 'role-1' });
      const seat = must('list_members').members.find((/** @type {any} */ m) => m.actorId === 'person:lea');
      must('set_role', { memberId: seat.memberId, role: role.role?.id ?? role.roleId });
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A company with two returns of 2026 that hold something: the second quarter open, the third filed. */
function withReturns(/** @type {ReturnType<typeof world>} */ w) {
  w.vat();
  w.sale('2026-05-15', 10000000);
  w.sale('2026-08-20', 5000000);
  w.must('vat_mark_filed', { period: '2026-Q3', idempotencyKey: 'f-q3' });
}

test('the mark names a security hole and the version that repairs: names only, and nothing else is read into them', () => {
  assert.deepEqual(splitWarningMark(`${TEXT} [till kind=security fix=1.0.0-beta.11.1]`), { text: TEXT, level: 'amber', check: null, security: true, fix: '1.0.0-beta.11.1' });
  assert.equal(splitWarningMark(`${TEXT} [till kind=other]`).security, false, 'anything else is an error');
  assert.equal(splitWarningMark(`${TEXT} [till fix=latest]`).fix, null, 'a word that is no version is no repair');
  assert.equal(splitWarningMark(`${TEXT} [till fix=1.0.1 fix=9.9.9]`).fix, '1.0.1', 'the first value counts');
  assert.equal(sayVersion('1.0.0-beta.11.1'), 'beta.11.1');
  assert.equal(sayVersion('1.2.3'), '1.2.3');
});

test('which version repairs: the named one only when the real list knows it, else the newest, never a warned one', () => {
  const facts = { installed: '1.0.0', latest: '1.0.2', formatChange: /** @type {const} */ (false), warned: {} };
  assert.deepEqual(repairOf({ fix: '1.0.1' }, facts), { version: '1.0.1', named: true });
  assert.deepEqual(repairOf({ fix: null }, facts), { version: '1.0.2', named: false }, 'no name: the newest version (W9)');
  assert.deepEqual(repairOf({ fix: '1.0.3' }, facts), { version: '1.0.2', named: false }, 'a version past the newest published one is not in the list');
  assert.deepEqual(repairOf({ fix: '0.9.0' }, facts), { version: '1.0.2', named: false }, 'an older version repairs nothing');
  assert.deepEqual(repairOf({ fix: '1.0.1' }, { ...facts, warned: { '1.0.1': 'x' } }), { version: '1.0.2', named: false }, 'a repair we warn about is none');
  assert.equal(repairOf({ fix: '1.0.2' }, { ...facts, warned: { '1.0.2': 'x' } }), null, 'the newest is warned about too: no repair is out');
  assert.equal(repairOf({ fix: '1.0.1' }, { ...facts, latest: '1.0.0' }), null, 'nothing newer is out');
  assert.equal(repairOf({ fix: '1.0.1' }, { ...facts, latest: null }), null, 'nobody looked');
});

test('the install view, every value of the setting: quiet plans a time, next_start plans without one, off plans nothing', () => {
  const facts = { installed: '1.0.0', latest: '1.0.1', formatChange: /** @type {const} */ (false), warned: {} };
  const named = { version: '1.0.1', named: true };
  const planned = { ...NO_REPAIR_INSTALLER, status: () => ({ state: /** @type {const} */ ('planned'), plannedAt: '2026-12-28T11:30:00.000Z' }) };
  const base = { repair: named, quietMinutes: 10, installKind: /** @type {const} */ ('npx'), facts, port: planned, now: T0 };
  assert.deepEqual(repairInstallView({ ...base, mode: 'quiet' }), { mode: 'quiet', kind: 'able', plannedAt: '2026-12-28T11:30:00.000Z', state: 'planned' });
  assert.deepEqual(repairInstallView({ ...base, mode: 'next_start' }), { mode: 'next_start', kind: 'able', plannedAt: null, state: 'planned' });
  assert.deepEqual(repairInstallView({ ...base, mode: 'off' }), { mode: 'off', kind: 'able', plannedAt: null, state: 'none' });
  const running = { ...NO_REPAIR_INSTALLER, status: () => ({ state: /** @type {const} */ ('running') }) };
  assert.equal(repairInstallView({ ...base, mode: 'off', port: running }).state, 'running', 'an install a person started shows with the setting off too');
  assert.equal(repairInstallView({ ...base, mode: 'quiet', port: running }).state, 'running');
  // The port gets what the setting says.
  /** @type {any[]} */
  const asked = [];
  repairInstallView({ ...base, mode: 'quiet', quietMinutes: 25, port: { ...NO_REPAIR_INSTALLER, status: (/** @type {any} */ q) => (asked.push(q), { state: 'planned' }) } });
  assert.deepEqual(asked, [{ version: '1.0.1', mode: 'quiet', quietMinutes: 25, now: T0 }]);

  // No installer wired in, or one that fails: unavailable, never planned.
  assert.deepEqual(repairInstallView({ ...base, mode: 'quiet', port: undefined }), { mode: 'quiet', kind: 'able', plannedAt: null, state: 'unavailable' });
  assert.equal(repairInstallView({ ...base, mode: 'quiet', port: { ...NO_REPAIR_INSTALLER, status: () => { throw new Error('x'); } } }).state, 'unavailable');
  // What cannot install by itself: another kind of install, a repair the warning did not name, a changed or unknown book format, a named repair that is not the newest.
  for (const not of [{ installKind: 'other' }, { repair: { version: '1.0.1', named: false } }, { facts: { ...facts, formatChange: true } }, { facts: { ...facts, formatChange: 'unknown' } }, { facts: { ...facts, latest: '1.0.2' } }]) {
    assert.deepEqual(repairInstallView(/** @type {any} */ ({ ...base, mode: 'quiet', ...not })), { mode: 'quiet', kind: 'unable', plannedAt: null, state: 'unavailable' }, JSON.stringify(not));
  }
  assert.equal(repairInstallView({ ...base, mode: 'quiet', installKind: 'global' }).kind, 'able');
  assert.deepEqual(repairInstallView({ ...base, mode: 'quiet', repair: null }), { mode: 'quiet', kind: 'unable', plannedAt: null, state: 'none' }, 'no repair: nothing to install');
  assert.deepEqual(['quiet', 'next_start', 'off', 'x', undefined].map(repairInstallModeOf), ['quiet', 'next_start', 'off', 'quiet', 'quiet']);
});

test('the two settings: quiet and 10 by default, a person only, and a backup brings neither', () => {
  const w = world();
  try {
    const [mode, minutes] = [settingDef('releases.repair_install'), settingDef('releases.repair_quiet_minutes')];
    assert.deepEqual([mode?.default, mode?.humanOnly, mode?.schema], ['quiet', true, { type: 'enum', values: ['quiet', 'next_start', 'off'] }]);
    assert.deepEqual([minutes?.default, minutes?.humanOnly], [10, true]);
    w.npm({ [NOW]: `${TEXT} [till fix=${FIX}]` }, FIX);
    assert.equal(w.status().warning.install.mode, 'quiet');
    for (const value of ['next_start', 'off', 'quiet']) {
      w.set('releases.repair_install', value);
      assert.equal(w.status().warning.install.mode, value);
    }
    assert.equal(w.run('settings_set', { key: 'releases.repair_install', value: 'nightly', reason: 'Test', idempotencyKey: 'bad-1' }).ok, false, 'no fourth value');
    w.set('releases.repair_quiet_minutes', 25);
    assert.equal(w.run('settings_set', { key: 'releases.repair_quiet_minutes', value: 0, reason: 'Test', idempotencyKey: 'bad-2' }).ok, false);
    // An agent's change is a proposal a person decides: the setting stays what it was.
    for (const [key, value] of /** @type {const} */ ([['releases.repair_install', 'off'], ['releases.repair_quiet_minutes', 1]])) {
      const by = w.run('settings_set', { key, value, reason: 'Test', idempotencyKey: `agent-${key}` }, 'agent');
      assert.equal(by.ok, false, `${key}: an agent does not set it`);
    }
    assert.deepEqual([w.must('settings_get', { key: 'releases.repair_install' }).setting.value, w.must('settings_get', { key: 'releases.repair_quiet_minutes' }).setting.value], ['quiet', 25]);
    assert.deepEqual(landComputerSetting('releases.repair_install', '"off"'), { valueJson: null, leftOut: true });
    assert.deepEqual(landComputerSetting('releases.repair_quiet_minutes', '1'), { valueJson: null, leftOut: true });
  } finally { w.done(); }
});

test('what a click on the line opens: under by default, page and agent, per person, and nothing else', () => {
  const w = world();
  try {
    assert.equal(w.must('prefs_get', { key: 'releases.warning_click' }).pref.value, 'under');
    for (const value of ['page', 'agent', 'under']) {
      w.must('prefs_set', { key: 'releases.warning_click', value });
      assert.equal(w.must('prefs_get', { key: 'releases.warning_click' }).pref.value, value);
    }
    assert.equal(w.run('prefs_set', { key: 'releases.warning_click', value: 'window' }).ok, false);
    assert.equal(w.run('prefs_set', { key: 'releases.warning_click', value: 'agent', forPerson: 'studio' }, 'agent').ok, false, 'an agent never sets it for a person');
  } finally { w.done(); }
});

test('vat_returns: the returns of two years that hold something, in words a person knows, with the place each is repaired', () => {
  const w = world();
  try {
    w.npm({ [NOW]: `${TEXT} [till level=red check=vat_returns fix=${FIX}]` }, FIX);
    assert.deepEqual([w.status().warning.affected, w.status().warning.records], ['no', []], 'no VAT method: no return is touched');
    withReturns(w);
    const before = w.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
    const r = w.status().warning;
    assert.equal(w.deps.store.db.prepare('SELECT total_changes() AS n').get().n, before, 'looking writes nothing');
    assert.deepEqual([r.affected, r.count, r.withheld, r.sentence, r.repair, r.security], ['yes', 2, null, TEXT, FIX, false]);
    assert.equal(r.hit, '2 MWST-Abrechnungen betroffen');
    assert.equal(r.todo, `${sayVersion(FIX)} behebt den Fehler und rechnet die offene Abrechnung neu. Die eingereichte braucht danach eine Korrekturabrechnung.`);
    assert.deepEqual(r.after, { done: '1 Abrechnung neu gerechnet', open: '1 Abrechnung ist eingereicht: Korrektur nötig', lead: '1 Abrechnung braucht dich noch' });
    const toOpen = { route: '/mwst?period=2026-Q2', label: 'Abrechnung öffnen' };
    assert.deepEqual(r.records, [
      {
        id: 'vat:2026-Q2',
        name: 'MWST-Abrechnung 2. Quartal 2026',
        value: 'Noch nicht eingereicht',
        details: [{ label: 'Jetzt in der Abrechnung', value: 'CHF 8\u2019100.00' }, { label: 'Stand', value: 'Noch nicht eingereicht' }],
        target: toOpen,
        after: { value: 'Neu gerechnet', needsYou: false, target: toOpen },
      },
      {
        id: 'vat:2026-Q3',
        name: 'MWST-Abrechnung 3. Quartal 2026',
        value: 'Eingereicht',
        details: [{ label: 'Jetzt in der Abrechnung', value: 'CHF 4\u2019050.00' }, { label: 'Stand', value: 'Eingereicht am 28.12.2026' }],
        target: { route: '/mwst?period=2026-Q3', label: 'Abrechnung öffnen' },
        after: { value: 'Eingereicht, Korrektur nötig', needsYou: true, target: { route: '/mwst?period=2026-Q3', label: 'Korrekturabrechnung öffnen' } },
      },
    ]);
    // No person and no rule is in the answer, whoever filed.
    assert.equal(/studio|agent|person:/.test(JSON.stringify(r.records)), false);
    // The same in English, for a Studio that runs in English.
    const en = w.status('studio', { locale: 'en' }).warning;
    assert.deepEqual([en.hit, en.records[0].name, en.records[1].after.target.label], ['2 VAT returns affected', 'VAT return Q2 2026', 'Open the correction return']);
    // While no repair is out, the words say what to leave.
    w.npm({ [NOW]: `${TEXT} [till check=vat_returns]` });
    assert.deepEqual([w.status().warning.repair, w.status().warning.todo], [null, 'Die Korrektur ist in Arbeit. Reiche bis dahin keine MWST-Abrechnung ein.']);
    assert.deepEqual(['2026-Q2', '2026-H1', '2026-M03', '2026-Y', 'x'].map((l) => vatReturnName(l, 'de-CH')), ['MWST-Abrechnung 2. Quartal 2026', 'MWST-Abrechnung 1. Halbjahr 2026', 'MWST-Abrechnung März 2026', 'MWST-Abrechnung 2026', 'MWST-Abrechnung x']);
  } finally { w.done(); }
});

test('who reads the rows: without read_vat the sentence and the repair, and no record, no number, no word about them', () => {
  const w = world();
  try {
    w.npm({ [NOW]: `${TEXT} [till check=vat_returns fix=${FIX}]` }, FIX);
    withReturns(w);
    w.person(['read_books', 'read_master_data', 'read_automations', 'read_members']);
    assert.equal(w.run('vat_periods', { year: '2026' }, 'person:lea').ok, false, 'this person cannot list the returns');
    const r = w.status('person:lea');
    assert.deepEqual([r.warning.affected, r.warning.sentence, r.warning.repair, r.warning.withheld], ['yes', TEXT, FIX, 'read_vat']);
    assert.deepEqual([r.warning.count, r.warning.records, r.warning.hit, r.warning.sum, r.warning.todo, r.warning.after], [null, null, null, null, null, null]);
    assert.equal(/Quartal|8\u2019100|Eingereicht|mwst\?period/.test(JSON.stringify(r)), false, 'nothing of a return reaches this person');
    assert.equal(/Quartal|8\u2019100|Eingereicht|mwst\?period/.test(JSON.stringify(w.run('workspace_brief', {}, 'person:lea'))), false, 'nor through workspace_brief');
    // The owner still reads them: the fixture bites.
    assert.equal(w.status().warning.records.length, 2);
  } finally { w.done(); }
});

test('§H-TENANT: the returns of another company never show here', () => {
  const w = world();
  try {
    w.npm({ [NOW]: `${TEXT} [till check=vat_returns]` });
    withReturns(w);
    const { workspaceId: other } = mintWorkspace(w.deps, 'Beispiel AG', 'ws-other');
    w.must('settings_set', { workspaceId: other, key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 'o-1' });
    w.must('vat_configure', { workspaceId: other, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'o-cfg' });
    const there = w.must('get_update_status', { workspaceId: other }).warning;
    assert.deepEqual([there.affected, there.count, there.records], ['no', 0, []]);
    assert.equal(w.status().warning.count, 2);
  } finally { w.done(); }
});

test('after the update: the repaired warning keeps its sentence, and its records read what became of them', () => {
  const w = world();
  try {
    const OLD = '0.9.0';
    const warned = { [OLD]: `${TEXT} [till check=vat_returns]` };
    w.npm(warned);
    withReturns(w);
    assert.equal(w.status().aftermath, null, 'nobody was shown it');
    w.must('prefs_set', { key: 'releases.shown_warning', value: `${OLD} ${warningFor(warned, OLD)?.id}` });
    const a = w.status().aftermath;
    assert.deepEqual([a.state, a.version, a.installed, a.repaired.sentence, a.repaired.withheld], ['fixed', OLD, NOW, TEXT, null]);
    assert.deepEqual(a.repaired.records.map((/** @type {any} */ r) => [r.name, r.after.value, r.after.needsYou, r.after.target.label]), [
      ['MWST-Abrechnung 2. Quartal 2026', 'Neu gerechnet', false, 'Abrechnung öffnen'],
      ['MWST-Abrechnung 3. Quartal 2026', 'Eingereicht, Korrektur nötig', true, 'Korrekturabrechnung öffnen'],
    ]);
    assert.equal(a.repaired.after.lead, '1 Abrechnung braucht dich noch');
    // The same right closes the same rows afterwards.
    w.person(['read_books', 'read_master_data']);
    w.must('prefs_set', { key: 'releases.shown_warning', value: `${OLD} ${warningFor(warned, OLD)?.id}` }, 'person:lea');
    const b = w.status('person:lea').aftermath;
    assert.deepEqual([b.state, b.repaired.sentence, b.repaired.records, b.repaired.after, b.repaired.withheld], ['fixed', TEXT, null, null, 'read_vat']);
    // A warning that was taken back from the list leaves «Behoben mit» and nothing more.
    w.npm({});
    assert.deepEqual(w.status().aftermath, { state: 'fixed', version: OLD, installed: NOW, repaired: null });
  } finally { w.done(); }
});

test('no installer is part of this TILL: the install reads unavailable, and both acts answer unavailable and change nothing', () => {
  const w = world({ installKind: 'npx' });
  try {
    w.npm({ [NOW]: `${TEXT} [till fix=${FIX}]` }, FIX);
    assert.deepEqual(w.status().warning.install, { mode: 'quiet', kind: 'able', plannedAt: null, state: 'unavailable' });
    const before = w.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
    assert.deepEqual(w.must('repair_install_start'), { ok: true, version: FIX, state: 'unavailable', plannedAt: null });
    assert.deepEqual(w.must('repair_install_cancel'), { ok: true, version: FIX, state: 'unavailable', plannedAt: null });
    assert.equal(w.deps.store.db.prepare('SELECT total_changes() AS n').get().n, before);
    w.set('releases.repair_install', 'off');
    assert.equal(w.status().warning.install.state, 'none', 'off: nothing would install by itself anyway');
  } finally { w.done(); }
});

test('the two acts go to the installer for a person who may change the settings, and for nobody else', () => {
  /** @type {any[]} */
  const calls = [];
  let state = 'planned';
  const port = {
    status: () => ({ state, plannedAt: state === 'planned' ? '2026-12-28T11:30:00.000Z' : null }),
    start: (/** @type {any} */ q) => (calls.push(['start', q]), (state = 'running'), { state }),
    cancel: (/** @type {any} */ q) => (calls.push(['cancel', q]), (state = 'planned'), { state, plannedAt: '2026-12-28T11:30:00.000Z' }),
  };
  const w = world({ installKind: 'global', port });
  try {
    assert.deepEqual(w.must('repair_install_start'), { ok: true, version: null, state: 'none', plannedAt: null }, 'no warning: nothing to install');
    w.npm({ [NOW]: `${TEXT} [till fix=${FIX}]` }, LATER);
    assert.equal(w.status().warning.install.kind, 'unable', 'the named repair is not the newest version: its book format is not known');
    assert.equal(w.must('repair_install_start').state, 'unavailable');
    assert.deepEqual(calls, [], 'what cannot install by itself never reaches the installer');

    w.npm({ [NOW]: `${TEXT} [till fix=${FIX}]` }, FIX);
    assert.deepEqual(w.status().warning.install, { mode: 'quiet', kind: 'able', plannedAt: '2026-12-28T11:30:00.000Z', state: 'planned' });
    // An agent, and a person without the right: refused, and the installer hears nothing.
    assert.deepEqual([w.run('repair_install_start', {}, 'agent').ok, w.run('repair_install_start', {}, 'agent').error], [false, 'person_only']);
    assert.equal(w.run('repair_install_cancel', {}, 'agent').error, 'person_only');
    w.person(['read_books', 'read_master_data']);
    assert.equal(w.run('repair_install_start', {}, 'person:lea').ok, false, 'no right to change the settings: no install');
    assert.deepEqual(calls, []);
    assert.equal(w.run('repair_install_start', { version: LATER }).ok, false, 'only the repair of the warning, never another version');
    assert.deepEqual(calls, []);

    assert.deepEqual(w.must('repair_install_start', { version: FIX }), { ok: true, version: FIX, state: 'running', plannedAt: null });
    assert.deepEqual(calls, [['start', { version: FIX, actor: 'studio', now: T0, workspaceId: w.workspaceId, answerSeconds: 90 }]]);
    assert.equal(w.status().warning.install.state, 'running');
    assert.equal(w.must('repair_install_cancel').state, 'planned');
    assert.equal(calls.length, 2);
    assert.equal(w.status().warning.install.state, 'planned');
  } finally { w.done(); }
});

test('a security hole: marked as one, said also where no condition is named, and it names no record', () => {
  const w = world();
  try {
    w.npm({ [NOW]: `Beispiel: Ein sehr langer Suchtext kann TILL blockieren. [till kind=security fix=${FIX}]` }, FIX);
    const r = w.status().warning;
    assert.deepEqual([r.security, r.affected, r.records, r.repair], [true, 'unknown', null, FIX]);
    assert.equal(w.run('workspace_brief', {}, 'agent').tillWarning.security, true, 'the agent hears of it');
  } finally { w.done(); }
});
