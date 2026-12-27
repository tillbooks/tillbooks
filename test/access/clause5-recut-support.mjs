/**
 * Clause 5 re-cut (`docs/ux/verwaltung-clause5-recut.md`, revision 2 plus the build's closure check, section 10).
 *
 * Clause 5: a person may copy a book's data into another environment only as an owner of every book carried. The re-cut
 * binds the callers who cannot hold the ledger files (a governed seat, a served subject, a local caller who is not the
 * file holder) and judges them in the carried book's ROOT ledger, resolved by recorded provenance. The file holder
 * (an explicit `local_client` identity, the host's local-file grant, a seat that is not governed) passes as
 * `file_holder`: `cp till.db` copies every book with no judge on the way (D278).
 *
 * One test per row of the paper's section 7 (T1 to T14). The earlier probes stay as they are: critic-v3 P1 to P3 and
 * critic-v2 P1 run with an absent identity, which is not a file holder (section 2.1), so they keep biting the root
 * judge; T5 to T7 below are their recasts for a governed seat and the stated decision for the file holder.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
// The shared ground of the parts of this suite: every helper, as it stood in the one file (split 26.12.2026, tests moved only).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { localFileGrantFor } from '../../dist/api/up.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { isFileHolder, judgeCopyInRootLedger } from '../../dist/core/access/accessWrite.js';
import { resolveRootBook, landscapeExists, readLandscape } from '../../dist/core/landscape/index.js';
import { openLedgerReadOnly } from '../../dist/core/data/portability.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

export let keys = 0;
export const key = (p) => `c5r-${p}-${++keys}`;
export const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
export function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

/** One id counter across every ledger of the test (re-cut 10.4: `sequenceIdGen` repeats ids per ledger). */
export function distinctIds() {
  let n = 0;
  return { next: (prefix) => `${prefix}_c5r${++n}` };
}

export function landscape({ ids = sequenceIdGen() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-c5r-env-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a');
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b');
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  const extra = [];
  // The Studio's own door on a loopback `till up`: `local_client` and the local-file grant (re-cut 10.1).
  const holder = (d) => ({ ...d, identitySource: 'local_client', localFiles: { home: dir } });
  const done = () => {
    for (const s of extra) s.close();
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, deps, a: a.workspaceId, b: b.workspaceId, accB: b.accId, envDb, extra, mainDb, holder, done };
}

export function names(path) {
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT name FROM workspace ORDER BY name').all().map((r) => r.name);
  } finally {
    db.close();
  }
}

export function maskedOn(w) {
  for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked on');
}

export function provision(w) {
  for (const ws of [w.a, w.b]) must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
}

export function personOnlyInB(w) {
  must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('po') }), 'person_only in B');
}

/** In B the studio person becomes a manager (landscape + export rights, no ownership); she still owns A. */
export function demoteInB(w) {
  const mgr = must(
    run(w.deps, 'studio', 'define_role', {
      workspaceId: w.b,
      name: 'Leitung',
      capabilities: ['landscape.manage', 'landscape.read', 'manage_members', 'read_members', 'manage_data_export'],
      idempotencyKey: key('mgr'),
    }),
    'role',
  );
  const studioUser = w.deps.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  fixtureDb(w.deps.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
}

/** A Studio served from environment `name` (TILL_DB_PATH pinned to its ledger, by `path` when given; the same support dir). */
export function servedFrom(w, name, path = w.envDb(name)) {
  const store = new SqliteStore({ location: path, clock: fixedClock(AT) });
  w.extra.push(store);
  process.env.TILL_DB_PATH = path;
  const session = store.db.prepare('SELECT id FROM workspace ORDER BY name LIMIT 1').get().id;
  return { deps: { ...w.deps, store }, session };
}

export function refused(r, code, what) {
  assert.equal(r.ok, false, `${what}: let through: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(r.error, code, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
}

export const served = (d) => ({ ...d, identitySource: 'served_subject' });

/** A real served OWNER of `ws` (invite, served accept): the fence must refuse her, not the capability gate. */
export function servedOwner(w, ws, email) {
  const invited = must(run(w.deps, 'studio', 'invite_member', { workspaceId: ws, email, role: 'owner', idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(w.deps.store, email);
  const d = { ...w.deps, subject: id.subject, identitySource: id.identitySource };
  must(run(d, id.actor, 'accept_invite', { token: invited.token }), 'served accept');
  return { deps: d, actor: resolveServedActor(w.deps.store, email).actor };
}

// --- T1, T2, T12: the served fences ---------------------------------------------------------------------------------




// --- T3, T4, T7: the file holder passes (the decision of section 2) ---------------------------------------------------




// --- T5, T6, T8: the governed seat (T2) ------------------------------------------------------------------------------





// --- T9, T13: callers that are local but not the file holder (T4) ---------------------------------------------------



// --- T10, T11: fail closed and the root walk --------------------------------------------------------------------------






// --- T14: the money path ---------------------------------------------------------------------------------------------


// --- Absent identity is never a pass (security review on the build, 18.12.2026) --------------------------------------
