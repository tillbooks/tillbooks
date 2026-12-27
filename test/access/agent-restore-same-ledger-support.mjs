/**
 * Whose book decides a restore when the session's ledger is hard to place: two registered environments share the file, the
 * session was opened before another book was adopted, or an environment's ledger cannot be looked at. The answer is main's
 * book wherever a record says so, and a refusal where nobody can tell (clause 5 re-cut 4.2, SR-C US-A24.85).
 *
 * Synthetic by construction: invented books in one temporary folder per test.
 */
// The shared ground of the parts of this suite: every helper, as it stood in the one file (split 26.12.2026, tests moved only).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

export const RIGHTS = ['hr.payroll', 'hr.sensitive'];
export const asRoot = process.getuid?.() === 0;

export const seated = (d, ws, mail) => must(run(d, 'studio', 'invite_member', { workspaceId: ws, email: `${mail}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), `provision ${mail}`);
export const agentRestore = (d, ws, value) => must(run(d, 'studio', 'settings_set', { workspaceId: ws, key: 'access.agent_restore', value, idempotencyKey: key('ar') }), `agent restore ${value}`);
export const backup = (d, ws) => must(run(d, 'studio', 'create_backup', { workspaceId: ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
export const restore = (d, source, actor = 'agent') => run(d, actor, 'restore_backup', { source, newWorkspaceName: 'Kopie dort', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('r') });

/** Main's B provisioned, the environment `kopie` a raw copy of main, a session on it, its B provisioned and backed up. */
export function copySession(w, path = w.envDb('kopie'), next = path) {
  w.copy('kopie');
  seated(w.deps, w.b, 'k.main');
  const copyB = w.environments().kopie.copy_provenance[w.b];
  const s = w.session(path, next);
  seated(s, copyB, 'k.copy');
  return { s, copyB };
}

/** The two rules at once: main off and the copy on is refused, main on and the copy off passes. */
export function mainDecides(w, s, copyB, source, what) {
  agentRestore(s, copyB, 'on');
  const before = books(w.envDb('kopie'));
  refused(restore(s, source), 'person_only', `${what}: off in main, on in the copy`);
  assert.deepEqual(books(w.envDb('kopie')), before, 'nothing minted');
  agentRestore(s, copyB, 'off');
  w.at(w.mainDb, () => agentRestore(w.deps, w.b, 'on'));
  must(restore(s, source), `${what}: on in main, off in the copy`);
}







// --- the whole-copy rights rule (US-A24.85), for a person who holds the file ------------------------------------------

/** Main's B keeps its payroll to those who hold the rights; `studio` is moved to a role that does not. */
export function payrollKeptInMain(w) {
  w.at(w.mainDb, () => {
    const as = (verb, input) => must(run(w.deps, 'studio', verb, { workspaceId: w.b, ...input, idempotencyKey: key('pr') }), verb);
    as('settings_set', { key: 'payroll.gl_detail', value: 'summary' });
    as('settings_set', { key: 'access.self_binding', value: 'off' });
    const role = as('define_role', { name: 'Export', capabilities: ['landscape.manage', 'landscape.read', 'manage_data_export', 'read_members'] }).roleId;
    const studio = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
    fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(role, w.b, studio);
  });
}
export const holder = (w, d) => ({ ...d, identitySource: 'local_client', localFiles: { home: w.dir } });
export function listRefused(r, what) {
  refused(r, 'permission_denied', what);
  assert.deepEqual(r.missingRights, RIGHTS, what);
  return r;
}




// --- the root cannot be told: what the possible roots list (security review of 5ad13161f) -------------------------------

/** Move an environment's record behind a folder nobody may read; the ledger itself stays where it is. */
export function outOfReach(w, ...names) {
  const locked = join(w.dir, 'locked');
  mkdirSync(locked);
  symlinkSync(w.envs, join(locked, 'umweg'));
  w.rewrite((e) => ({ ...e, ...Object.fromEntries(names.map((n) => [n, { ...e[n], db_path: join(locked, 'umweg', n, 'till.db') }])) }));
  chmodSync(locked, 0o000);
  return () => chmodSync(locked, 0o700);
}
