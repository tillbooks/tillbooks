// G04 item 19 (betrieb-3): two backups and two restored companies are told apart by name, day and time, and nobody learns
// from that the name of a company they may not open. Every name and figure is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

/** One computer with one company; the clock is set by hand (Zurich is one hour ahead of UTC in January). */
function computer(names = ['Muster Velo AG'], start = '2037-01-08T18:30:00.000Z') {
  let at = start;
  let n = 0;
  const deps = { ...freshDeps(), clock: { now: () => at }, backupDir: mkdtempSync(join(tmpdir(), 'till-names-')) };
  const books = names.map((name, i) => mintWorkspace(deps, name, `ws-${i}`).workspaceId);
  const run = (verb, input = {}, actor = 'studio') => getAction(verb).run({ ...deps, actor }, input);
  const backup = (book = books[0]) => ok(run('create_backup', { workspaceId: book, idempotencyKey: `rn-${++n}` }));
  const list = (actor) => ok(run('list_restorable_backups', {}, actor)).backups;
  const restore = (source, more = {}, actor) => run('restore_backup', { source, confirmed: true, idempotencyKey: `rn-${++n}`, ...more }, actor);
  return { deps, db: deps.store.db, books, run, backup, list, restore, at: (iso) => (at = iso) };
}
const nameOf = (c, id) => c.db.prepare('SELECT name FROM workspace WHERE id = ?').get(id).name;

test('the list names the company, who made each backup and what a restore would be called', () => {
  const c = computer();
  c.backup();
  c.at('2037-01-09T06:05:00.000Z');
  c.backup();
  const said = c.list().map((b) => [b.workspaceName, b.proposedName, b.createdBy, b.bySchedule]);
  assert.deepEqual(said, [
    ['Muster Velo AG', 'Muster Velo AG, 09.01.2037, 07:05', 'studio', false],
    ['Muster Velo AG', 'Muster Velo AG, 08.01.2037, 19:30', 'studio', false],
  ]);
});

test('restored twice without a name, the two copies have two names and the first company is untouched', () => {
  const c = computer();
  const { artifactRef } = c.backup();
  const before = c.db.prepare('SELECT * FROM workspace WHERE id = ?').get(c.books[0]);
  const plan = ok(c.restore(artifactRef, { confirmed: false })).plan;
  assert.deepEqual([plan.newWorkspaceName, plan.proposedName, plan.nameTaken], ['Muster Velo AG, 08.01.2037, 19:30', 'Muster Velo AG, 08.01.2037, 19:30', false]);
  const first = ok(c.restore(artifactRef));
  const second = ok(c.restore(artifactRef));
  assert.deepEqual([first, second].map((r) => nameOf(c, r.workspaceId)), ['Muster Velo AG, 08.01.2037, 19:30', 'Muster Velo AG, 08.01.2037, 19:30 (2)']);
  assert.deepEqual([first.name, first.nameTaken, second.nameTaken], ['Muster Velo AG, 08.01.2037, 19:30', false, false]);
  assert.deepEqual(c.db.prepare('SELECT * FROM workspace WHERE id = ?').get(c.books[0]), before);
});

test('a given name stands, also a taken one, and the plan and the answer both say so', () => {
  const c = computer();
  const { artifactRef } = c.backup();
  assert.equal(ok(c.restore(artifactRef, { confirmed: false, newWorkspaceName: ' muster velo ag ' })).plan.nameTaken, true);
  const made = ok(c.restore(artifactRef, { newWorkspaceName: 'Muster Velo AG' }));
  assert.deepEqual([nameOf(c, made.workspaceId), made.nameTaken], ['Muster Velo AG', true]);
  assert.equal(ok(c.restore(artifactRef, { newWorkspaceName: 'Probe' })).nameTaken, false);
  assert.equal(c.restore(artifactRef, { newWorkspaceName: '  ' }).error, 'invalid_input');
});

test('a renamed company is listed under its name of today', () => {
  const c = computer();
  c.backup();
  withBothGates(c.db, 'backup_snapshot', () => c.db.prepare("UPDATE workspace SET name = 'Muster Rad AG' WHERE id = ?").run(c.books[0]));
  assert.equal(c.list()[0].workspaceName, 'Muster Rad AG');
});

test('on another computer the name comes from the backup, for a person and never for an agent', () => {
  const c = computer();
  c.backup();
  const other = { ...freshDeps(), backupDir: c.deps.backupDir };
  const seen = (actor) => ok(getAction('list_restorable_backups').run({ ...other, actor }, {})).backups[0];
  assert.deepEqual([seen('studio').workspaceName, seen('studio').proposedName, seen('studio').createdBy], ['Muster Velo AG', 'Muster Velo AG, 08.01.2037, 19:30', null]);
  assert.deepEqual([seen('agent').workspaceName, seen('agent').proposedName], [null, null]);
  // A backup of an older TILL does not hold the name: it is asked for, as before.
  const { source } = seen('studio');
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
  delete manifest.workspaceName;
  writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest));
  assert.equal(seen('studio').workspaceName, null);
  const asked = getAction('restore_backup').run({ ...other, actor: 'studio' }, { source, confirmed: true });
  assert.deepEqual([asked.error, asked.field], ['invalid_input', 'newWorkspaceName']);
});

test('a company the caller may not open is listed without its name, its maker or a proposal, and its name is not said to be taken', () => {
  const c = computer(['Muster Velo AG', 'Geheim Holding AG']);
  const theirs = c.backup(c.books[1]);
  const mine = c.backup(c.books[0]);
  // The second company gets a member list this caller is not on.
  withBothGates(c.db, 'backup_snapshot', () => {
    c.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-x', 'fremd', 'fremd@example.test', 'Fremd', 'human', '2037-01-01T00:00:00.000Z')").run();
    c.db.prepare('DELETE FROM workspace_member WHERE workspace_id = ?').run(c.books[1]);
    c.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES ('m-x', ?, 'u-x', 'owner', '2037-01-01', '2037-01-01', 'fremd')").run(c.books[1]);
  });
  const row = c.list().find((b) => b.source === theirs.artifactRef);
  assert.deepEqual([row.workspaceName, row.proposedName, row.createdBy, row.bySchedule], [null, null, null, null]);
  assert.equal(JSON.stringify(c.list()).includes('Geheim'), false);
  const plan = ok(c.restore(mine.artifactRef, { confirmed: false, newWorkspaceName: 'Geheim Holding AG' })).plan;
  assert.equal(plan.nameTaken, false, 'a yes would tell that the company is here');
});

test('who made a backup is told only to who may list the backups of that company', () => {
  const c = computer();
  c.backup();
  const ws = c.books[0];
  const seat = (actor, capabilities, blocked) => {
    const roleId = ok(c.run('define_role', { workspaceId: ws, name: `Rolle ${actor}`, capabilities, idempotencyKey: `rn-r-${actor}` })).roleId ?? c.db.prepare('SELECT id FROM role_def WHERE name = ?').get(`Rolle ${actor}`).id;
    if (blocked) ok(c.run('set_role_action_rights', { workspaceId: ws, roleId, blocked, idempotencyKey: `rn-b-${actor}` }));
    withBothGates(c.db, 'backup_snapshot', () => {
      c.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES (?, ?, ?, ?, 'human', '2037-01-01')").run(`u-${actor}`, actor, `${actor}@example.test`, actor);
      c.db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES (?, ?, ?, ?, '2037-01-01', '2037-01-01', 'studio')").run(`m-${actor}`, ws, `u-${actor}`, roleId);
    });
    const row = c.list(actor)[0];
    return [row.workspaceName, row.createdBy, row.bySchedule];
  };
  ok(c.run('settings_set', { workspaceId: ws, key: 'access.action_rights', value: 'on', idempotencyKey: 'rn-ar' }));
  // With a member list, the owner seat is on it.
  ok(c.run('invite_member', { workspaceId: ws, email: 'leser@muster.example', role: 'viewer', idempotencyKey: 'rn-inv' }));
  assert.deepEqual(seat('darf', ['read_books', 'manage_data_export']), ['Muster Velo AG', 'studio', false]);
  assert.deepEqual(seat('ohne', ['read_books']), ['Muster Velo AG', null, null]);
  assert.deepEqual(seat('gesperrt', ['read_books', 'manage_data_export'], ['list_backups']), ['Muster Velo AG', null, null]);
});
