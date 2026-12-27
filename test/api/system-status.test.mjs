// G04 item 20 (betrieb-5): one answer on version, backup, disk, bank and mail. It must agree with the pages it is a summary of
// and never call something well that the caller cannot see. Every name and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { systemStatus } from '../../dist/api/system-status.js';
import { bankFetchFailedProvider } from '../../dist/core/banking/attentionProviders.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { makeContext } from '../../dist/core/context.js';
import { fixture } from './conformance-contract.mjs';
import { manualPost } from './support.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);
const GB = 1024 ** 3;
const quiet = { installed: '1.0.0', latest: null, newer: false, setting: 'ask', checkedAt: null, lastCheckFailed: false, skipped: false };

function book() {
  const fx = fixture();
  let at = '2037-03-02T09:00:00.000Z';
  let n = 0;
  const deps = { ...fx.deps, clock: { now: () => at } };
  const run = (verb, input = {}, actor = 'studio') => getAction(verb).run({ ...deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const ctx = (actor = 'studio') => makeContext(deps.store, { workspaceId: fx.workspaceId, actor, clock: deps.clock, ids: deps.ids });
  const ask = (over = {}, actor) => ok(systemStatus(ctx(actor), { backupDir: deps.backupDir, update: quiet, served: false, disk: () => ({ free: 100 * GB, size: 200 * GB }), ...over }, undefined));
  const part = (answer, name) => answer.parts.find((p) => p.part === name);
  return { fx, deps, db: deps.store.db, run, ask, part, set: (key, value) => ok(run('settings_set', { key, value, idempotencyKey: `st-${++n}` })), backup: () => ok(run('create_backup', { idempotencyKey: `st-${++n}` })), at: (iso) => (at = iso) };
}
const says = (p) => [p.state, p.code];

test('the verb answers all five parts, asks nothing and changes nothing', () => {
  const b = book();
  const before = b.db.prepare('SELECT total_changes() AS n').get().n;
  const answer = ok(b.run('system_status'));
  assert.deepEqual(answer.parts.map((p) => p.part), ['version', 'backup', 'disk', 'bank', 'mail']);
  assert.deepEqual(answer.notShown, []);
  assert.equal(b.db.prepare('SELECT total_changes() AS n').get().n, before);
});

test('version: only a check that ran can say well, a skipped version is not named again', () => {
  const b = book();
  const v = (update) => says(b.part(b.ask({ update: { ...quiet, ...update } }), 'version'));
  assert.deepEqual(v({}), ['off', 'not_checked']);
  assert.deepEqual(v({ setting: 'on' }), ['off', 'not_checked_yet']);
  assert.deepEqual(v({ setting: 'on', checkedAt: '2037-03-02T08:00:00.000Z' }), ['well', null]);
  assert.deepEqual(v({ setting: 'on', checkedAt: '2037-03-02T08:00:00.000Z', newer: true, latest: '1.1.0' }), ['attention', 'newer_version']);
  assert.deepEqual(v({ setting: 'on', checkedAt: '2037-03-02T08:00:00.000Z', newer: true, latest: '1.1.0', skipped: true }), ['well', null]);
});

test('backup: old counts from the first entry no backup holds, and its age is a setting', () => {
  const b = book();
  b.at('2037-03-01T09:00:00.000Z');
  ok(b.run('post_entry', manualPost(b.fx.accId, 'st-post')));
  const said = () => says(b.part(b.ask(), 'backup'));
  assert.deepEqual(said(), ['off', 'no_backup_yet']);
  b.at('2037-03-08T09:00:00.000Z');
  assert.deepEqual(said(), ['attention', 'no_backup']);
  assert.equal(b.ask().allWell, false);
  b.set('status.backup_days', 0);
  assert.deepEqual(said(), ['off', 'no_backup_yet']);
  b.set('status.backup_days', 7);
  const made = b.backup();
  assert.deepEqual(said(), ['well', null]);
  b.at('2037-05-30T09:00:00.000Z');
  assert.deepEqual(said(), ['well', null], 'nothing was entered since, so nothing can be lost');
  rmSync(made.artifactRef, { recursive: true });
  assert.deepEqual(said(), ['attention', 'no_backup'], 'a backup whose file is gone is none');
});

test('disk: nearly full below the set gigabytes, on either disk, and one that cannot be read is said', () => {
  const b = book();
  const free = (gb) => says(b.part(b.ask({ disk: () => (gb === null ? null : { free: gb * GB, size: 200 * GB }) }), 'disk'));
  assert.deepEqual([free(3), free(1.9), free(null)], [['well', null], ['attention', 'disk_nearly_full'], ['attention', 'disk_unreadable']]);
  b.set('status.disk_free_gb', 5);
  assert.deepEqual(free(3), ['attention', 'disk_nearly_full']);
  b.set('status.disk_free_gb', 0);
  assert.deepEqual(free(1), ['off', 'not_watched']);
  const disk = (served) => JSON.stringify(b.part(b.ask({ served }), 'disk'));
  assert.equal(disk(false).includes(b.deps.backupDir), true);
  assert.equal(disk(true).includes(b.deps.backupDir), false, 'a served answer names no folder of the computer');
});

test('mail: a letter that did not go out counts until it went out, and a mail folder that is gone is said', () => {
  const b = book();
  assert.deepEqual(says(b.part(b.ask(), 'mail')), ['off', 'not_connected']);
  let n = 0;
  const letter = (outcome, at, ws = b.fx.workspaceId) =>
    b.db
      .prepare("INSERT INTO dispatches (id, workspace_id, document_kind, recipient_email, channel, locale, subject_resolved, body_resolved, outcome, actor, sent_at) VALUES (?, ?, 'invoice', 'a@example.test', 'smtp', 'de-CH', 'x', 'x', ?, 'studio', ?)")
      .run(`d-${++n}`, ws, outcome, at);
  letter('failed', '2037-01-01T09:00:00.000Z');
  assert.equal(b.part(b.ask(), 'mail').facts.notSent, 0, 'older than thirty days');
  letter('failed', '2037-03-01T09:00:00.000Z');
  assert.deepEqual([says(b.part(b.ask(), 'mail')), b.part(b.ask(), 'mail').facts.notSent], [['attention', 'letters_not_sent'], 1]);
  letter('sent', '2037-03-01T10:00:00.000Z');
  assert.equal(b.part(b.ask(), 'mail').facts.notSent, 0);
  const folder = mkdtempSync(join(tmpdir(), 'till-status-mail-'));
  b.db.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, enabled, created_at, updated_at) VALUES ('ma', ?, 'thunderbird', 'a@example.test', ?, 1, '2037-01-01', '2037-01-01')").run(b.fx.workspaceId, folder);
  assert.deepEqual(says(b.part(b.ask(), 'mail')), ['well', null]);
  rmSync(folder, { recursive: true });
  assert.deepEqual(says(b.part(b.ask(), 'mail')), ['attention', 'mail_folder_missing']);
});

test('bank: a company without a connection is off, never well by default', () => {
  const b = book();
  assert.deepEqual(says(b.part(b.ask(), 'bank')), ['off', 'not_connected']);
});

test('a part whose page the caller may not open is named and never counted as well', () => {
  const b = book();
  withBothGates(b.db, 'backup_snapshot', () => {
    b.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-v', 'leserin', 'leserin@example.test', 'Leserin', 'human', '2037-01-01')").run();
    b.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES ('m-v', ?, 'u-v', 'viewer', '2037-01-01', '2037-01-01', 'studio')").run(b.fx.workspaceId);
  });
  const answer = b.ask({}, 'leserin');
  assert.equal(b.run('list_backups', {}, 'leserin').ok, false, 'the viewer may not list backups');
  assert.deepEqual([answer.notShown, answer.allWell], [['backup', 'disk'], null]);
  assert.equal(JSON.stringify(answer).includes('unsavedEntries'), false);
});

test('bank: a fetch that failed is said, and a connection without trouble is well', (t) => {
  const b = book();
  b.db.prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, activated_at, created_at, updated_at) VALUES ('ebc_s', ?, 'https://bank.invalid', 'HOSTS', 'PARTNERS', 'USERS', 'active', '2037-01-01', '2037-01-01', '2037-01-01')").run(b.fx.workspaceId);
  assert.deepEqual(says(b.part(b.ask(), 'bank')), ['well', null]);
  // What counts as a failed fetch is the queue's own question, with its own tests: here only that the answer asks it.
  t.mock.method(bankFetchFailedProvider, 'count', () => 1);
  assert.deepEqual(says(b.part(b.ask(), 'bank')), ['attention', 'fetch_failed']);
});

test('a blocked action hides its part, and mail folders are for who reads the mail', () => {
  const b = book();
  b.db.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, enabled, created_at, updated_at) VALUES ('ma', ?, 'thunderbird', 'geheim@example.test', '/gibt/es/nicht', 1, '2037-01-01', '2037-01-01')").run(b.fx.workspaceId);
  b.set('access.action_rights', 'on');
  ok(b.run('invite_member', { email: 'leser@muster.example', role: 'viewer', idempotencyKey: 'st-inv' }));
  const capabilities = ['read_books', 'read_sales', 'read_master_data', 'manage_data_export'];
  ok(b.run('define_role', { name: 'Ohne Liste', capabilities, idempotencyKey: 'st-role' }));
  const roleId = b.db.prepare("SELECT id FROM role_def WHERE name = 'Ohne Liste'").get().id;
  withBothGates(b.db, 'backup_snapshot', () => {
    b.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-b', 'gesperrt', 'gesperrt@example.test', 'Gesperrt', 'human', '2037-01-01')").run();
    b.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES ('m-b', ?, 'u-b', ?, '2037-01-01', '2037-01-01', 'studio')").run(b.fx.workspaceId, roleId);
  });
  const before = b.ask({}, 'gesperrt');
  assert.equal(before.notShown.includes('backup'), false);
  assert.equal(before.notShown.includes('mail'), false, 'the letters are hers to see');
  assert.equal(JSON.stringify(before).includes('geheim@example.test'), false);
  assert.equal('mailFolders' in b.part(before, 'mail').facts, false);
  ok(b.run('set_role_action_rights', { roleId, blocked: ['list_backups'], idempotencyKey: 'st-block' }));
  const after = b.ask({}, 'gesperrt');
  assert.deepEqual([after.notShown.includes('backup'), after.notShown.includes('disk'), after.allWell === true], [true, true, false]);
});

test('backup: a schedule that cannot run is said', () => {
  const b = book();
  b.set('backup.schedule', 'daily');
  b.set('automation.scheduler', 'off');
  assert.deepEqual(says(b.part(b.ask(), 'backup')), ['attention', 'schedule_stopped']);
});
