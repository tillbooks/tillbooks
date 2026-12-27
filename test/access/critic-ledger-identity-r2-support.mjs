/**
 * Independent critic, round 2, of the ledger identity repair (02e9d226c). Attacks on "are these two paths the same ledger
 * file?" through the real verbs: rights by another spelling, a file lost to another environment's act, and an ordinary
 * person refused. A probe that shows an open finding is a `todo` with its id; F1 (R2, R4) and L1 (D1) are repaired and
 * assert. The report is docs/planning/critics/ledger-identity-critic-r2.md. Invented books in one temporary folder per probe.
 */
// The shared ground of the parts of this suite: every helper, as it stood in the one file (split 26.12.2026, tests moved only).
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

export const asRoot = process.getuid?.() === 0;
export const skip = asRoot && 'root may look everywhere';

export const seated = (d, ws, mail) => must(run(d, 'studio', 'invite_member', { workspaceId: ws, email: `${mail}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), `provision ${mail}`);
export const agentRestore = (d, ws, value) => must(run(d, 'studio', 'settings_set', { workspaceId: ws, key: 'access.agent_restore', value, idempotencyKey: key('ar') }), `agent restore ${value}`);
export const backup = (d, ws) => must(run(d, 'studio', 'create_backup', { workspaceId: ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
export const restore = (d, source, actor = 'agent') => run(d, actor, 'restore_backup', { source, newWorkspaceName: 'Kopie dort', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('r') });
export const holder = (w, d) => ({ ...d, identitySource: 'local_client', localFiles: { home: w.dir } });
export const env = (w, d, ws, verb, input) => run(d, 'studio', verb, { workspaceId: ws, confirmed: true, force: true, idempotencyKey: key('e'), ...input });
export const listed = (d, ws) => must(run(d, 'studio', 'settings_set', { workspaceId: ws, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'listed');

export function copySession(w, pathOf = () => w.envDb('kopie')) {
  w.copy('kopie');
  seated(w.deps, w.b, 'k.main');
  const copyB = w.environments().kopie.copy_provenance[w.b];
  const s = w.session(pathOf());
  seated(s, copyB, 'k.copy');
  return { s, copyB };
}

/** Main's B lists payroll; `studio` keeps the right to export and copy, not the payroll rights. */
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

export function inWorld(act) {
  const w = world();
  try {
    return act(w);
  } finally {
    try {
      chmodSync(join(w.dir, 'locked'), 0o700);
    } catch {
      // no locked folder in this probe
    }
    w.done();
  }
}

// --- 1. privilege ---------------------------------------------------------------------------------------------------




// --- 2. data loss -----------------------------------------------------------------------------------------------------

export const WORK_FILES = [
  ['till.db.building.vacuum', 'the file a copy compacts through'],
  ['till.db.vacuum', 'a name the sweep of six hours old leftovers removes'],
  ['till.db.payroll-shadow.abc.sqlite', 'the name of a payroll test file'],
  ['till.db-journal', 'the rollback journal'],
  ['TILL.DB-JOURNAL', 'the same in capitals: one name where the disk folds letter case'],
  ['till.db.payroll-shadow.abc.sqlite.staging', 'a payroll test file on its way'],
];


// --- 3. wrong refusals --------------------------------------------------------------------------------------------------
