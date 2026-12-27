// G04 item 22 (be-bak-drill): a backup is loaded to see whether it comes back, and the company is reminded to do that.
// Counted on rows and files. Every name and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

function book(start = '2026-07-31T08:00:00.000Z') {
  const fx = fixture();
  let at = Date.parse(start);
  let n = 0;
  const deps = { ...fx.deps, clock: { now: () => new Date(at).toISOString() } };
  const as = (actor, workspaceId = fx.workspaceId) => (verb, input = {}) => {
    const key = getAction(verb).inputSchema.required?.includes('idempotencyKey') && input.idempotencyKey === undefined ? { idempotencyKey: `bt-${++n}` } : {};
    return getAction(verb).run({ ...deps, actor }, { workspaceId, ...key, ...input });
  };
  const S = as('studio');
  ok(S('post_entry', { date: '2026-07-01', description: 'Eins', source: 'manual', lines: [{ account: fx.accId('6500'), debit: 10000 }, { account: fx.accId('1020'), credit: 10000 }] }));
  const db = fx.deps.store.db;
  const counts = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get().c]));
  const drill = () => ok(S('attention_list')).items.filter((i) => i.queueId === 'backup_trouble' && i.entityId === 'drill').map((i) => i.titleKey.split('.').at(-1));
  const tries = () => db.prepare("SELECT entity_id AS id, action, actor FROM audit_log WHERE entity_kind = 'backup' AND action LIKE 'restore_tr%' ORDER BY rowid").all();
  return { fx, deps, as, S, db, counts, drill, tries, at: (iso) => (at = Date.parse(iso)), set: (value) => ok(S('settings_set', { key: 'backup.restore_drill', value })) };
}
// A folder of this file's own: test files run side by side, and another one may be trying a backup right now.
process.env.TMPDIR = mkdtempSync(join(tmpdir(), 'till-backup-try-test-'));
process.on('exit', () => rmSync(process.env.TMPDIR, { recursive: true, force: true }));
const leftovers = () => readdirSync(tmpdir()).filter((f) => f.startsWith('till-try-'));

test('a try loads the backup, says it comes back, and leaves nothing but its line in the audit', () => {
  const { S, counts, tries } = book();
  const { backupId } = ok(S('create_backup'));
  const [before, files] = [counts(), leftovers()];
  const r = ok(S('try_backup', { backupId, idempotencyKey: 'once' }));
  assert.deepEqual([r.restorable, r.finding, r.entryCount], [true, 'restored', 1]);
  assert.deepEqual(ok(S('try_backup', { backupId, idempotencyKey: 'once' })), r, 'the same key answers what it answered');
  const after = counts();
  assert.deepEqual(Object.keys(after).filter((t) => after[t] !== before[t]).sort(), ['audit_log', 'idempotency', 'idempotency_args']);
  assert.equal(after.audit_log, before.audit_log + 1);
  assert.deepEqual(tries(), [{ id: backupId, action: 'restore_tried', actor: 'studio' }]);
  assert.deepEqual(leftovers(), files, 'no copy of the books stays in the temporary folder');
});

test('a damaged backup does not come back, an export is none, and neither ends the reminder', () => {
  const { S, set, drill, tries } = book();
  const { backupId, artifactRef } = ok(S('create_backup'));
  ok(S('create_backup'));
  set('yearly');
  const path = join(artifactRef, 'data.sqlite');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  const r = ok(S('try_backup', { backupId }));
  assert.deepEqual([r.restorable, r.finding, r.entryCount], [false, 'backup_corrupt', undefined]);
  assert.deepEqual(tries().map((t) => t.action), ['restore_try_failed']);
  assert.deepEqual(drill(), ['neverTried']);
  const { backupId: exported } = ok(S('export_workspace'));
  assert.equal(S('try_backup', { backupId: exported }).error, 'restore_source_not_backup');
});

test('backup.restore_drill: silent when off or without a backup; due from the switch, then a quarter after the last that came back', () => {
  const { S, set, drill, at } = book('2026-11-30T08:00:00.000Z');
  assert.deepEqual([drill(), ok(S('list_backups')).restoreDrill], [[], { every: 'off', lastAt: null, dueAt: null }]);
  set('quarterly');
  assert.deepEqual(drill(), [], 'nothing to try yet');
  const { backupId } = ok(S('create_backup'));
  assert.deepEqual(drill(), ['neverTried']);
  ok(S('try_backup', { backupId }));
  assert.deepEqual(drill(), []);
  assert.equal(ok(S('list_backups')).restoreDrill.dueAt, '2027-02-28T08:00:00.000Z', 'the last day of a shorter month');
  at('2027-02-28T07:59:00.000Z');
  assert.deepEqual(drill(), []);
  at('2027-02-28T08:00:00.000Z');
  assert.deepEqual(drill(), ['tryAgain']);
  set('off');
  assert.deepEqual(drill(), []);
});

test('another whole backup lying in its place proves nothing: neither the try nor a restore counts', () => {
  const { S, deps, set, drill, tries } = book();
  const one = ok(S('create_backup'));
  ok(S('create_account', { number: '6501', name: 'Zweites', type: 'expense' }));
  const two = ok(S('create_backup'));
  set('yearly');
  rmSync(one.artifactRef, { recursive: true });
  cpSync(two.artifactRef, one.artifactRef, { recursive: true });
  const r = ok(S('try_backup', { backupId: one.backupId }));
  assert.deepEqual([r.restorable, r.finding, r.reason], [false, 'backup_corrupt', 'snapshot_hash_mismatch']);
  getAction('restore_backup').run({ ...deps, actor: 'studio' }, { source: one.artifactRef, newWorkspaceName: 'Muster Kopie', confirmed: true, idempotencyKey: 'rs' });
  assert.deepEqual(tries().map((t) => t.action), ['restore_try_failed']);
  assert.deepEqual(drill(), ['neverTried']);
});

test('a real restore of a listed backup counts, once per restore; the memory outlives the backup', () => {
  const { S, deps, set, drill, tries } = book();
  const one = ok(S('create_backup'));
  ok(S('create_backup'));
  set('yearly');
  const restore = () => ok(getAction('restore_backup').run({ ...deps, actor: 'studio' }, { source: `${one.artifactRef}/`, newWorkspaceName: 'Muster Kopie', confirmed: true, idempotencyKey: 'rs' }));
  restore();
  restore();
  assert.deepEqual(tries().map((t) => [t.id, t.action]), [[one.backupId, 'restore_tried']]);
  assert.deepEqual(drill(), []);
  ok(S('delete_backup', { backupId: one.backupId }));
  assert.deepEqual(drill(), []);
});

test('§H-TENANT: a restore by somebody who may not back that company up writes nothing into its history', () => {
  const { S, as, deps, tries } = book();
  const { artifactRef } = ok(S('create_backup'));
  // Where the company lets others than its owners copy it.
  ok(S('settings_set', { key: 'access.self_binding', value: 'off' }));
  const { token } = ok(S('invite_member', { email: 'eva@muster.example', role: 'viewer' }));
  ok(as('eva')('accept_invite', { token }));
  const restore = (actor, key) => getAction('restore_backup').run({ ...deps, actor }, { source: artifactRef, newWorkspaceName: `Kopie ${key}`, confirmed: true, idempotencyKey: key });
  const r = restore('eva', 'e');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(tries(), []);
  ok(restore('studio', 's'));
  assert.deepEqual(tries().map((t) => t.actor), ['studio']);
});

test('§H-TENANT and rights: another company cannot try it, and nobody without the export right', () => {
  const { S, as, tries } = book();
  const { backupId } = ok(S('create_backup'));
  const other = ok(S('create_workspace', { name: 'Beispiel GmbH' })).workspaceId;
  assert.equal(as('studio', other)('try_backup', { backupId }).error, 'backup_not_found');
  ok(S('invite_member', { email: 'erste@muster.example', role: 'viewer' }));
  ok(S('set_role', { memberId: S('list_members').members.find((m) => m.actorId === 'agent').memberId, role: 'viewer' }));
  assert.equal(as('agent')('try_backup', { backupId }).error, 'permission_denied');
  assert.deepEqual(tries(), []);
});
