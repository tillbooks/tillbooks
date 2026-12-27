/**
 * D258 (owner, 30.11.2026): THE MASKED ENVIRONMENT COPIES STAY HIDDEN FOR THE BETA, and a raw or
 * secret-keeping copy is a person's. The masked levels (pseudonymize, structure_synthetic) still leak real
 * data until the D253 rebuild, so the workspace setting `environments.masked_copies` is `off` by default and
 * ONE engine gate (`copyLevelRefusal`, `src/core/landscape/copy.ts`) refuses every masked copy path before its
 * plan and before any write: `env_copy`, `env_create policy=copy`, and `env_reset` of a copy-policy environment
 * whose STORED level is masked (the bootstrap `test` tier). The switch is read per MOVED source workspace from
 * the SOURCE ledger, most restrictive wins (critic r1 #2). A governed seat is refused a raw copy
 * (`raw_copy_needs_person`) and `retainSecrets` (`retain_secrets_needs_person`, critic r1 #1), and a
 * `restore_backup` of a bundle this book did not record (critic r1 #4).
 *
 * Driven through the registry (`getAction(...).run`), the way every face reaches the engine. The book the
 * caller works in IS `main` (a file-backed synthetic ledger at TILL_DB_PATH), so settings a person saves land
 * in the source ledger exactly as in the field. Synthetic by construction: invented workspaces in a per-test
 * temp directory; the real ~/.till is never read.
 *
 * BITE: drop the `copyLevelRefusal` calls from `dist/core/landscape/copy.js` and the "off" tests redden (the
 * copies succeed); read the switch from the caller's workspace instead of every moved one and the §H-TENANT
 * test reddens (A on, B off: the instance copy from A succeeds); drop the retainSecrets clause and the agent
 * secret test reddens; drop `restoreAcrossEnvironmentsRefusal` from `dist/api/data-actions.js` and the
 * restore test reddens.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { envCopy, envCreate, readLandscape } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen, systemIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace, AT } from '../api/support.mjs';
import { allowMaskedCopies } from './masked-copies-support.mjs';

const MASKED = ['pseudonymize', 'structure_synthetic'];
const KEY = 'environments.masked_copies';

/**
 * One world: `main` is a file-backed ledger at TILL_DB_PATH holding two workspaces A and B, the caller's book.
 * A synthetic environment `dst` (rank 40) is the copy target; the bootstrap `test` tier (rank 300, stored
 * level pseudonymize, source main) is the stored-default path.
 */
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-d256-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;

  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'agent', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) }; // clause 5 re-cut 10.2
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;

  const as = (actor, name, input) => getAction(name).run({ ...deps, actor }, input);
  const person = (name, input) => as('studio', name, input);
  const agent = (name, input) => as('agent', name, input);

  const made = person('env_create', { workspaceId: a, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: 'mk-dst' });
  assert.equal(made.ok, true, `create dst: ${JSON.stringify(made)}`);
  const envRoot = join(deps.supportDir, 'environments');
  const control = () => readFileSync(join(deps.supportDir, 'environments.json'), 'utf8');
  const fileState = (path) => (existsSync(path) ? `${statSync(path).size}:${statSync(path).mtimeMs}` : 'absent');
  let n = 0;
  const setMasked = (workspaceId, value) => {
    n += 1;
    const r = person('settings_set', { workspaceId, key: KEY, value, reason: 'D258 test', idempotencyKey: `set-${n}` });
    assert.equal(r.ok, true, `settings_set: ${JSON.stringify(r)}`);
  };
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return { deps, a, b, person, agent, envRoot, control, fileState, setMasked, done, dstDb: join(envRoot, 'dst', 'till.db') };
}

const copy = (w, who, workspaceId, extra) =>
  w[who]('env_copy', { workspaceId, source: 'main', target: 'dst', ...extra });

test('D258: the setting is registered off by default and human-only; an agent never switches it on', () => {
  const w = world();
  try {
    const got = w.person('settings_get', { workspaceId: w.a, key: KEY });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.setting.value, 'off');
    assert.equal(got.setting.default, 'off');
    assert.equal(got.setting.humanOnly, true);
    const byAgent = w.agent('settings_set', { workspaceId: w.a, key: KEY, value: 'on', reason: 'x', idempotencyKey: 'ag-1' });
    assert.notEqual(byAgent.ok === true && byAgent.drafted !== true, true, `an agent must not switch it on: ${JSON.stringify(byAgent)}`);
    assert.equal(w.person('settings_get', { workspaceId: w.a, key: KEY }).setting.value, 'off');
  } finally {
    w.done();
  }
});

test('D258: env_copy at a masked level is refused while the switch is off, plan and confirmed, nothing written', () => {
  const w = world();
  try {
    for (const level of MASKED) {
      const before = { control: w.control(), dst: w.fileState(w.dstDb) };
      const plan = copy(w, 'person', w.a, { sanitize: level });
      assert.equal(plan.ok, false, `the unconfirmed plan must show the refusal (${level}): ${JSON.stringify(plan)}`);
      assert.equal(plan.error, 'masked_copy_unavailable');
      assert.equal(plan.setting, KEY);
      assert.deepEqual([...plan.workspacesOff].sort(), [w.a, w.b].sort());
      assert.match(plan.reason, /D253/);
      const run = copy(w, 'person', w.a, { sanitize: level, confirmed: true, idempotencyKey: `c-${level}` });
      assert.equal(run.error, 'masked_copy_unavailable');
      assert.equal(existsSync(`${w.dstDb}.building`), false, 'no build file was started');
      assert.deepEqual({ control: w.control(), dst: w.fileState(w.dstDb) }, before, 'the target and the landscape are unchanged');
      assert.equal(readLandscape(w.deps.supportDir).environments.dst.data_policy, 'synthetic');
    }
  } finally {
    w.done();
  }
});

test('D258: env_create policy=copy at a masked level is refused while off: no data root, no landscape entry', () => {
  const w = world();
  try {
    for (const level of MASKED) {
      const before = w.control();
      for (const confirmed of [false, true]) {
        const r = w.person('env_create', { workspaceId: w.a, name: `copy-${level}`, policy: 'copy', source: 'main', sanitize: level, tierRank: 30, confirmed, idempotencyKey: `cc-${level}-${confirmed}` });
        assert.equal(r.error, 'masked_copy_unavailable', JSON.stringify(r));
      }
      assert.equal(existsSync(join(w.envRoot, `copy-${level}`)), false, 'no data root was written');
      assert.equal(w.control(), before);
    }
  } finally {
    w.done();
  }
});

test('D258: env_reset of an environment whose STORED level is masked (the bootstrap test tier) is refused while off', () => {
  const w = world();
  try {
    const env = readLandscape(w.deps.supportDir).environments.test;
    assert.equal(env.sanitization, 'pseudonymize', 'the bootstrap test tier stores a masked level');
    const before = { control: w.control(), test: w.fileState(env.db_path) };
    const plan = w.person('env_reset', { workspaceId: w.a, name: 'test' });
    assert.equal(plan.error, 'masked_copy_unavailable', JSON.stringify(plan));
    const run = w.person('env_reset', { workspaceId: w.a, name: 'test', confirmed: true, idempotencyKey: 'rs-1' });
    assert.equal(run.error, 'masked_copy_unavailable');
    assert.deepEqual({ control: w.control(), test: w.fileState(env.db_path) }, before);
  } finally {
    w.done();
  }
});

test('D258: with the switch on in every moved workspace, every masked path runs again', () => {
  const w = world();
  try {
    w.setMasked(w.a, 'on');
    w.setMasked(w.b, 'on');
    for (const level of MASKED) {
      const plan = copy(w, 'person', w.a, { sanitize: level });
      assert.equal(plan.ok, true, JSON.stringify(plan));
      assert.equal(plan.plan.sanitize, level);
      const run = copy(w, 'person', w.a, { sanitize: level, confirmed: true, idempotencyKey: `on-${level}` });
      assert.equal(run.ok, true, JSON.stringify(run));
      assert.equal(run.summary.workspacesCopied, 2);
      assert.equal(readLandscape(w.deps.supportDir).environments.dst.sanitization, level);
    }
    const created = w.person('env_create', { workspaceId: w.a, name: 'masked-new', policy: 'copy', source: 'main', sanitize: 'structure_synthetic', tierRank: 30, confirmed: true, idempotencyKey: 'on-create' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const reset = w.person('env_reset', { workspaceId: w.a, name: 'test', confirmed: true, idempotencyKey: 'on-reset' });
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal(reset.sanitize, 'pseudonymize');
  } finally {
    w.done();
  }
});

test('D258 §H-TENANT: every MOVED workspace decides, read from the source; one workspace switching it on opens only its own data', () => {
  const w = world();
  try {
    w.setMasked(w.a, 'on');
    // A, the caller, switched it on; B did not. An instance copy moves B's data too: refused, naming B only.
    const instance = copy(w, 'person', w.a, { sanitize: 'pseudonymize', confirmed: true, idempotencyKey: 't-inst' });
    assert.equal(instance.error, 'masked_copy_unavailable', JSON.stringify(instance));
    assert.deepEqual(instance.workspacesOff, [w.b]);
    // A mandate copy of B from A's seat moves B's data: refused.
    const ofB = copy(w, 'person', w.a, { scope: `mandate:${w.b}`, sanitize: 'pseudonymize', confirmed: true, idempotencyKey: 't-b' });
    assert.equal(ofB.error, 'masked_copy_unavailable', JSON.stringify(ofB));
    assert.deepEqual(ofB.workspacesOff, [w.b]);
    // A mandate copy of A moves only A's data: allowed, whoever calls.
    const ofA = copy(w, 'person', w.b, { scope: `mandate:${w.a}`, sanitize: 'pseudonymize', confirmed: true, idempotencyKey: 't-a' });
    assert.equal(ofA.ok, true, JSON.stringify(ofA));
    assert.equal(ofA.summary.workspacesCopied, 1);
  } finally {
    w.done();
  }
});

test('D258: a raw copy from an agent seat is refused raw_copy_needs_person, every raw path, before the plan', () => {
  const w = world();
  try {
    const before = { control: w.control(), dst: w.fileState(w.dstDb) };
    for (const confirmed of [false, true]) {
      // An omitted sanitize resolves to raw (D-ENV-4), so it is the same raw copy.
      for (const sanitize of ['raw', undefined]) {
        const r = copy(w, 'agent', w.a, { ...(sanitize ? { sanitize } : {}), confirmed, idempotencyKey: `ag-${confirmed}-${sanitize}` });
        assert.equal(r.error, 'raw_copy_needs_person', JSON.stringify(r));
      }
    }
    const create = w.agent('env_create', { workspaceId: w.a, name: 'agent-raw', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 30, confirmed: true, idempotencyKey: 'ag-create' });
    assert.equal(create.error, 'raw_copy_needs_person', JSON.stringify(create));
    assert.equal(existsSync(join(w.envRoot, 'agent-raw')), false);
    assert.deepEqual({ control: w.control(), dst: w.fileState(w.dstDb) }, before, 'nothing changed');
  } finally {
    w.done();
  }
});

test('D258: an agent seat never keeps the live secrets, whatever the setting (retain_secrets_needs_person)', () => {
  const w = world();
  try {
    w.setMasked(w.a, 'on');
    w.setMasked(w.b, 'on');
    const before = { control: w.control(), dst: w.fileState(w.dstDb) };
    for (const sanitize of ['pseudonymize', 'structure_synthetic', 'raw']) {
      for (const confirmed of [false, true]) {
        const r = copy(w, 'agent', w.a, { sanitize, retainSecrets: true, confirmed, idempotencyKey: `sec-${sanitize}-${confirmed}` });
        assert.equal(r.error, 'retain_secrets_needs_person', `${sanitize}: ${JSON.stringify(r)}`);
      }
    }
    assert.deepEqual({ control: w.control(), dst: w.fileState(w.dstDb) }, before, 'nothing changed');
    // The agent's masked copy WITHOUT the secrets is the masked path, open because both workspaces said on.
    assert.equal(copy(w, 'agent', w.a, { sanitize: 'pseudonymize', confirmed: true, idempotencyKey: 'ag-masked' }).ok, true);
    // The person keeps the owner-only override as before.
    const byPerson = copy(w, 'person', w.a, { sanitize: 'pseudonymize', retainSecrets: true });
    assert.equal(byPerson.ok, true, JSON.stringify(byPerson));
    assert.equal(byPerson.plan.secrets, 'retained_owner_override');
  } finally {
    w.done();
  }
});

test('D258: a person still makes a raw copy as today, with the switch off', () => {
  const w = world();
  try {
    const plan = copy(w, 'person', w.a, { sanitize: 'raw' });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.plan.sanitize, 'raw');
    const run = copy(w, 'person', w.a, { sanitize: 'raw', confirmed: true, idempotencyKey: 'p-raw' });
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.equal(readLandscape(w.deps.supportDir).environments.dst.sanitization, 'raw');
  } finally {
    w.done();
  }
});

test('D258: restore_backup of a bundle another book made is a raw copy: refused to an agent seat, a person restores it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-d256-restore-'));
  try {
    // Book X (think: main) takes a backup; book Y (think: a lower environment) is where it is restored.
    const x = freshDeps();
    x.backupDir = join(dir, 'x-backups');
    const xa = mintWorkspace(x, 'Quelle AG', 'x-ws').workspaceId;
    const bundle = getAction('create_backup').run({ ...x, actor: 'studio' }, { workspaceId: xa, idempotencyKey: 'x-bkp' });
    assert.equal(bundle.ok, true, JSON.stringify(bundle));

    const y = freshDeps();
    y.backupDir = join(dir, 'y-backups');
    const ya = mintWorkspace(y, 'Ziel AG', 'y-ws').workspaceId;
    const restore = (actor, extra) => getAction('restore_backup').run({ ...y, actor }, { source: bundle.artifactRef, newWorkspaceName: 'Kopie AG', ...extra });
    const count = () => y.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
    const before = count();
    assert.equal(restore('agent', {}).error, 'raw_copy_needs_person', 'the plan shows the refusal');
    assert.equal(restore('agent', { confirmed: true, idempotencyKey: 'ag-r' }).error, 'raw_copy_needs_person');
    assert.equal(count(), before, 'no workspace was minted');

    // A bundle Y recorded itself holds Y's own data: the agent restores it as before.
    const own = getAction('create_backup').run({ ...y, actor: 'studio' }, { workspaceId: ya, idempotencyKey: 'y-bkp' });
    assert.equal(own.ok, true, JSON.stringify(own));
    const ownPlan = getAction('restore_backup').run({ ...y, actor: 'agent' }, { source: own.artifactRef, newWorkspaceName: 'Eigene Kopie AG' });
    assert.equal(ownPlan.ok, true, JSON.stringify(ownPlan));

    // FAIL CLOSED (security review): a file that does not even verify is refused to the agent by the same
    // code, before it is read, never passed through to a content error. A person gets the content error.
    const junk = join(dir, 'not-a-bundle');
    mkdirSync(junk, { recursive: true });
    for (const confirmed of [false, true]) {
      const r = getAction('restore_backup').run({ ...y, actor: 'agent' }, { source: junk, newWorkspaceName: 'X AG', confirmed, idempotencyKey: `junk-${confirmed}` });
      assert.equal(r.error, 'raw_copy_needs_person', JSON.stringify(r));
    }
    assert.equal(getAction('restore_backup').run({ ...y, actor: 'studio' }, { source: junk, newWorkspaceName: 'X AG' }).error, 'backup_corrupt');
    // A path this book recorded whose snapshot was swapped for another book's: the one verify re-hashes it,
    // and the hash is no longer the recorded one, so the agent is refused too.
    const swapped = join(dir, 'swapped');
    cpSync(own.artifactRef, swapped, { recursive: true });
    y.store.db.prepare("UPDATE backups SET storage_ref = ? WHERE storage_ref = ?").run(swapped, own.artifactRef);
    rmSync(swapped, { recursive: true, force: true });
    cpSync(bundle.artifactRef, swapped, { recursive: true });
    assert.equal(getAction('restore_backup').run({ ...y, actor: 'agent' }, { source: swapped, newWorkspaceName: 'Y AG' }).error, 'raw_copy_needs_person');
    assert.equal(count(), before, 'still nothing minted');

    // A person restores the foreign bundle as before.
    const byPerson = restore('studio', { confirmed: true, idempotencyKey: 'p-r' });
    assert.equal(byPerson.ok, true, JSON.stringify(byPerson).slice(0, 400));
    assert.equal(count(), before + 1);
    x.store.close();
    y.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D258: the engine gate FAILS CLOSED: an unread switch is off, and a source ledger switched on opens it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-d256-engine-'));
  try {
    const seed = (p) => {
      const s = new SqliteStore({ location: p });
      getAction('create_workspace').run({ store: s, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' }, { name: 'Synth AG', idempotencyKey: 'seed' });
      s.close();
    };
    const deps = {
      supportDir: dir,
      environmentsRoot: join(dir, 'environments'),
      mainDbPath: join(dir, 'main', 'till.db'),
      actor: 'owner',
      now: () => '2026-11-30T00:00:00.000Z',
      seeders: { synth: seed },
      ids: systemIdGen,
      clock: { now: () => '2026-11-30T00:00:00.000Z' },
    };
    assert.equal(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'synth', tierRank: 250, confirmed: true }).ok, true);
    assert.equal(envCreate(deps, { name: 'dst', policy: 'synthetic', seed: 'synth', tierRank: 40, confirmed: true }).ok, true);
    for (const level of MASKED) {
      assert.equal(envCopy(deps, { source: 'src', target: 'dst', sanitize: level, confirmed: true }).error, 'masked_copy_unavailable', level);
    }
    // A dep can no longer open it: only the source ledger's own switch does.
    assert.equal(envCopy({ ...deps, maskedCopies: true }, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }).error, 'masked_copy_unavailable');
    allowMaskedCopies(join(dir, 'environments', 'src', 'till.db'));
    assert.equal(envCopy(deps, { source: 'src', target: 'dst', sanitize: 'pseudonymize', confirmed: true }).ok, true);
    assert.equal(envCopy({ ...deps, governedSeat: true }, { source: 'src', target: 'dst', sanitize: 'raw', confirmed: true }).error, 'raw_copy_needs_person');
    assert.equal(envCopy({ ...deps, governedSeat: true }, { source: 'src', target: 'dst', sanitize: 'pseudonymize', retainSecrets: true, confirmed: true }).error, 'retain_secrets_needs_person');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
