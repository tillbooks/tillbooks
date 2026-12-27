/**
 * Restore critic K2 (ruling S32): a restored company never opens this computer. A setting for the computer
 * (`portable: 'computer'`) lands as strict as the default here or stricter, never more open; the answer names what stayed out,
 * and the history of the copy says why. env_copy and an agent's restore take the values from a book of this install and keep them.
 *
 * Synthetic by construction: invented names, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SETTINGS, settingDef } from '../../dist/core/settings/registry.js';
import { COMPUTER_SETTING_LANDING, landComputerSetting } from '../../dist/core/settings/computerSettings.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `rcs-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rcs-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = location;
  const store = new SqliteStore({ location, clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const run = (verb, input, actor = 'studio') => getAction(verb).run({ ...deps, actor }, input);
  const ws = mintWorkspace(deps, 'Muster Velo AG', 'ws-a').workspaceId;
  const set = (k, value) => must(run('settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key() }), k);
  const stored = (id) => Object.fromEntries(store.db.prepare('SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? ORDER BY key').all(id).map((r) => [r.key, JSON.parse(r.value_json)]));
  const restored = (more = {}, actor = 'studio') => {
    const source = must(run('create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup').artifactRef;
    return must(run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key(), ...more }, actor), 'restore');
  };
  return { store, run, ws, set, stored, restored };
}

const OPEN = {
  'files.belegeingang_folder': '~/Steuern privat',
  'secrets.allow_env': 'on',
  'secrets.allow_dotenv': 'on',
  'secrets.allow_keychain_other': 'on',
  'secrets.paste_page_minutes': 60,
  'mail.mbox_client_guard': 'off',
  'releases.update_check': 'on',
  'shop.taxonomy.agent_searches_per_hour': 120,
  'shop.preview.agent_previews_per_hour': 120,
};
const STRICT = {
  'secrets.allow_keychain': 'off',
  'secrets.allow_op': 'off',
  'secrets.paste_page': 'off',
  'shop.taxonomy.agent_searches_per_hour': 0,
  'shop.preview.agent_previews_per_hour': 3,
  'secrets.paste_page_minutes': 2,
  'releases.update_check': 'off',
};

test('every setting for the computer has its rule, and no rule lets a value through that opens more than the default', () => {
  assert.deepEqual(Object.keys(COMPUTER_SETTING_LANDING).sort(), SETTINGS.filter((s) => s.portable === 'computer').map((s) => s.key).sort());
  // A value of another shape than the setting takes, as only a file made by hand carries it, opens nothing either.
  for (const k of Object.keys(COMPUTER_SETTING_LANDING)) {
    for (const odd of ['{', '["on"]', 'true']) {
      const { valueJson } = landComputerSetting(k, odd);
      assert.equal(valueJson, null, `${k} let ${odd} through`);
    }
  }
});

test('what a backup has more open for its computer stays out, by name; the history of the copy says so', (t) => {
  const w = world(t);
  for (const [k, v] of Object.entries(OPEN)) w.set(k, v);
  w.set('files.source_roots', '~/Downloads;~/TILL/Belegeingang');
  w.set('files.drop_link_hours', 48);
  const r = w.restored();
  const now = w.stored(r.workspaceId);
  for (const k of Object.keys(OPEN)) assert.equal(k in now, false, k);
  assert.equal(now['files.source_roots'], '~/TILL/Belegeingang', 'only what is on the default list');
  assert.equal(now['files.drop_link_hours'], 48, 'a rule of the books comes along');
  assert.deepEqual(r.settingsLeftOut.map((s) => s.key).sort(), [...Object.keys(OPEN), 'files.source_roots'].sort());
  assert.deepEqual(r.settingsLeftOut.find((s) => s.key === 'files.belegeingang_folder').label, settingDef('files.belegeingang_folder').label);
  const history = must(w.run('settings_history', { workspaceId: r.workspaceId, key: 'secrets.allow_env' }), 'history');
  assert.match(JSON.stringify(history), /restore: set for another computer/);
  assert.equal(must(w.run('get_audit_log', { workspaceId: r.workspaceId }), 'audit').chainVerified, true);
  // The original keeps what its person set.
  assert.equal(w.stored(w.ws)['secrets.allow_env'], 'on');
});

test('what is stricter than the default comes along, and then the answer has nothing to say', (t) => {
  const w = world(t);
  for (const [k, v] of Object.entries(STRICT)) w.set(k, v);
  const r = w.restored();
  const now = w.stored(r.workspaceId);
  for (const [k, v] of Object.entries(STRICT)) assert.equal(now[k], v, k);
  assert.equal('settingsLeftOut' in r, false);
});

test("an agent's restore keeps what a person set for the source book on this computer (its settings come from there)", (t) => {
  const w = world(t);
  must(w.run('invite_member', { workspaceId: w.ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key() }), 'provision');
  w.set('access.agent_restore', 'on');
  w.set('files.belegeingang_folder', '~/Belege Muster');
  const r = w.restored({ reason: 'Stand prüfen' }, 'agent');
  assert.equal(w.stored(r.workspaceId)['files.belegeingang_folder'], '~/Belege Muster');
  assert.equal('settingsLeftOut' in r, false);
});

test('what repeats by itself lands as seldom as the default here or more seldom', () => {
  const lands = (k, v) => JSON.parse(landComputerSetting(k, JSON.stringify(v)).valueJson ?? 'null');
  for (const k of ['releases.update_interval', 'shop.scope_check_interval']) {
    assert.deepEqual(settingDef(k).schema.values.map((v) => [v, lands(k, v)]), [['daily', null], ['6h', null], ['weekly', 'weekly']]);
    assert.equal(settingDef(k).default, 'daily');
  }
  for (const k of ['shop.scope_check_retry_minutes', 'shop.taxonomy.cache_days', 'shop.preview.store_read_minutes']) {
    const d = settingDef(k).default;
    assert.deepEqual([lands(k, d - 1), lands(k, d), lands(k, d + 1)], [null, d, d + 1], k);
  }
});

test('named is what a person has to set again: an unreadable value is, a repeated default is not', () => {
  assert.deepEqual(landComputerSetting('secrets.allow_env', '{'), { valueJson: null, leftOut: true });
  assert.deepEqual(landComputerSetting('secrets.allow_env', '"off"'), { valueJson: null, leftOut: false });
  assert.deepEqual(landComputerSetting('releases.update_interval', '"daily"'), { valueJson: null, leftOut: false });
});

test('a folder of the default list counts however its end is written, and nothing that only begins like one', () => {
  const lands = (v) => landComputerSetting('files.source_roots', JSON.stringify(v));
  assert.deepEqual(lands('~/TILL/Belegeingang/'), { valueJson: '"~/TILL/Belegeingang/"', leftOut: false });
  assert.deepEqual(lands(' ~/TILL/Belegeingang ; ~/Downloads'), { valueJson: '"~/TILL/Belegeingang"', leftOut: true });
  for (const v of ['~/TILL/Belegeingang/..', '~/TILL/Belegeingang-privat', '~/TILL', '/']) assert.deepEqual(lands(v), { valueJson: '""', leftOut: true }, v);
});
