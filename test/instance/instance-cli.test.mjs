// @ts-check
/**
 * D278.7, M01 US-M01.9: `till instance`, the host names the first instance admin of a served install as the file
 * holder, through the same verbs, and the instance log records actor `host`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { freshDeps } from '../api/support.mjs';

test('runInstanceCli: set, get, history, reset as the file holder; a malformed command exits 2', () => {
  const deps = freshDeps();
  const set = runInstanceCli(['set', 'instance.admins', 'Anna@Firma.example, beat@firma.example', '--reason', 'Erste Admins'], deps);
  assert.equal(set.code, 0, set.out);
  assert.deepEqual(JSON.parse(set.out).value, ['anna@firma.example', 'beat@firma.example']);
  const get = JSON.parse(runInstanceCli(['get', 'instance.admins'], deps).out);
  assert.deepEqual(get.setting.value, ['anna@firma.example', 'beat@firma.example']);
  const hist = JSON.parse(runInstanceCli(['history'], deps).out);
  assert.deepEqual(hist.changes.map((/** @type {any} */ c) => [c.actor, c.adminBy, c.reason]), [['host', 'file_holder', 'Erste Admins']]);
  assert.equal(runInstanceCli(['reset', 'instance.admins'], deps).code, 0);
  assert.equal(runInstanceCli(['set', 'instance.admins'], deps).code, 2);
  assert.equal(runInstanceCli(['nope'], deps).code, 2);
  const refused = runInstanceCli(['set', 'instance.admins', '["kein-mail"]'], deps);
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.out).error, 'invalid_setting_value');
});

test('till instance role and whoami: every subcommand runs its verb as the file holder, an unknown option exits 2', () => {
  const deps = freshDeps();
  const run = (/** @type {string[]} */ ...args) => {
    const r = runInstanceCli(args, deps);
    assert.equal(r.code, 0, r.out);
    return JSON.parse(r.out);
  };
  const role = run('role', 'define', 'Betrieb', '--rights', 'operations_read, people_read', '--views', 'operations', '--reason', 'Backups');
  assert.deepEqual([role.rights, role.views], [['people_read', 'operations_read'], ['operations']]);
  assert.equal(run('role', 'define', 'Betrieb', '--rights', 'operations_read', '--role', role.roleId).roleId, role.roleId);
  const given = run('role', 'assign', role.roleId, 'email:Ivo@Firma.example', '--until', '2099-12-31');
  assert.deepEqual([given.match.value, given.until], ['ivo@firma.example', '2099-12-31']);
  assert.equal(run('role', 'get', role.roleId).role.entries[0].assignedBy, 'file_holder');
  assert.equal(run('role', 'unassign', given.assignmentId, '--reason', 'Austritt').removed, true);
  assert.equal(run('role', 'retire', role.roleId).retired, true);
  assert.equal(run('role', 'list').roles.length, 2);
  assert.deepEqual(run('role', 'history', role.roleId).changes.map((/** @type {any} */ c) => [c.kind, c.actor, c.adminBy, c.reason]), [
    ['retire', 'host', 'file_holder', null],
    ['unassign', 'host', 'file_holder', 'Austritt'],
    ['assign', 'host', 'file_holder', null],
    ['redefine', 'host', 'file_holder', null],
    ['define', 'host', 'file_holder', 'Backups'],
  ]);
  assert.equal(run('whoami').fullAdmin, true);
  assert.equal(JSON.parse(runInstanceCli(['role', 'assign', 'instance_admin', 'email:bot@firma.example', '--agent'], deps).out).field, 'kind');
  assert.equal(JSON.parse(runInstanceCli(['role', 'assign', 'instance_admin', 'user_id:u-1'], deps).out).field, 'match.by');
  for (const bad of [
    ['role'],
    ['role', 'nope'],
    ['role', 'define', 'X'],
    ['role', 'assign', 'instance_admin', 'anna@firma.example'],
    ['role', 'assign', 'instance_admin', 'email:anna@firma.example', '--until'],
    ['role', 'retire', role.roleId, '--force', 'x'],
    ['role', 'list', '--reason', 'x'],
    ['whoami', 'x'],
  ]) assert.equal(runInstanceCli(bad, deps).code, 2, bad.join(' '));
});

test('till instance on a book file: the change is on disk for the server to read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-instance-'));
  const db = join(dir, 'till.db');
  const bin = fileURLToPath(new URL('../../bin/till.mjs', import.meta.url));
  const env = { ...process.env, TILL_DB_PATH: db };
  try {
    const set = spawnSync(process.execPath, [bin, 'instance', 'set', 'instance.admins', 'anna@firma.example'], { env, encoding: 'utf8' });
    assert.equal(set.status, 0, set.stderr);
    const store = new SqliteStore({ location: db });
    const row = store.db.prepare('SELECT value_json, updated_by FROM instance_setting WHERE key = ?').get('instance.admins');
    store.close();
    assert.deepEqual(row, { value_json: '["anna@firma.example"]', updated_by: 'host' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
