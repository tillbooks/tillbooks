/**
 * An install, a restore onto it, an environment copy of it, and a company with checklist steps of its own.
 * Shared by the tests on what a person or a step of the company becomes elsewhere. SYNTHETIC BY CONSTRUCTION.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { envCopy, envCreate } from '../../dist/core/landscape/index.js';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';

export const AT = '2026-02-03T09:00:00.000Z';
let keys = 0;
export const key = () => `rcp-${++keys}`;
export function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

export function install(t, at) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rcp-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = at ?? join(dir, 'main', 'till.db');
  const store = new SqliteStore({ location, clock: { now: () => AT } });
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: { now: () => AT }, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client' };
  const run = (verb, input) => getAction(verb).run(deps, input);
  const write = (verb, input) => must(run(verb, { idempotencyKey: key(), ...input }), verb);
  const step = (workspaceId, period, id) => must(run('closing_get', { workspaceId, period }), 'closing_get').steps.find((s) => s.stepId === id).assignment;
  const restore = (source) => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = location;
    try {
      return write('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true });
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  return { store, run, write, step, restore, close };
}

/** A company with two steps of its own for a person, one taken away again, a started list with a note, and a half-typed opening. */
export function ownSteps(i, more = {}) {
  const { workspaceId } = i.write('create_workspace', { name: 'Birkhof Beispiel GmbH' });
  i.write('invite_member', { workspaceId, email: 'anna.beispiel@muster.example', role: 'bookkeeper' });
  const anna = must(i.run('list_members', { workspaceId }), 'members').members.find((m) => m.email === 'anna.beispiel@muster.example').userId;
  const plan = (title) => i.write('checklist_step_save', { workspaceId, templateId: 'month_close', title, userId: anna, holdsClose: true, from: '2026-01-01', ...more }).step;
  const step = plan('Lagerliste ablegen');
  const run = i.write('checklist_start', { workspaceId, templateId: 'month_close', period: '2026-01' });
  i.write('checklist_step_remove', { workspaceId, stepId: plan('Doch nicht').stepId });
  i.write('checklist_note_save', { workspaceId, runId: run.runId, itemId: step.stepId, text: 'Liste kommt am 7.' });
  i.write('save_opening_draft', { workspaceId, asOf: '2026-01-01', lines: [{ account: '1020', debitMinor: 1250000 }] });
  return { workspaceId, anna };
}

/** The whole install of `seed` copied into an environment; `more` says how it is masked. */
export function environmentCopy(t, seed, more) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rcp-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = () => AT;
  const deps = withMaskedCopiesOn({
    supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner', now, ids: systemIdGen, clock: { now },
    seeders: {
      minimal: (location) => new SqliteStore({ location, clock: { now } }).close(),
      full: (location) => {
        const i = install(t, location);
        seed(i);
        i.close();
      },
    },
  });
  const made = (name, kind, tierRank) => must(envCreate(deps, { name, policy: 'synthetic', seed: kind, tierRank, confirmed: true }), name);
  made('src', 'full', 250);
  made('dst', 'minimal', 40);
  must(envCopy(deps, { source: 'src', target: 'dst', scope: 'instance', confirmed: true, ...more }), 'copy');
  return install(t, join(dir, 'environments', 'dst', 'till.db'));
}
