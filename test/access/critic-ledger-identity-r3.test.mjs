/**
 * Independent critic, round 3, of the ledger identity repair (1a8741149): who reaches the milder answer for a ledger that
 * cannot be read, what a new environment beside a closed folder can lose, and which names beside a ledger are still free.
 * A probe that shows an open finding is a `todo` with its id. The report is docs/planning/critics/ledger-identity-critic-r3.md.
 * Invented books in one temporary folder per probe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

const skip = process.getuid?.() === 0 && 'root may look everywhere';
const holder = (w, d) => ({ ...d, identitySource: 'local_client', localFiles: { home: w.dir } });
const backup = (d, ws) => must(run(d, 'studio', 'create_backup', { workspaceId: ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
const restore = (d, source, actor) => run(d, actor, 'restore_backup', { source, newWorkspaceName: 'Kopie dort', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('r') });
const listed = (d, ws) => must(run(d, 'studio', 'settings_set', { workspaceId: ws, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'listed');
const env = (w, d, verb, input) => run(d, 'studio', verb, { workspaceId: w.a, confirmed: true, force: true, idempotencyKey: key('e'), ...input });

function inWorld(act) {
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

/** The tier `test` out of reach, an unrelated book listing payroll: undecided for everybody but the holder. */
function undecided(w) {
  const source = backup(w.deps, w.b);
  must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'ki@muster.example', role: 'owner', idempotencyKey: key('p') }), 'provision B');
  must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_restore', value: 'on', idempotencyKey: key('ar') }), 'agent restore on');
  w.empty('leer');
  listed(w.deps, w.a);
  mkdirSync(join(w.dir, 'locked'));
  w.rewrite((e) => ({ ...e, test: { ...e.test, db_path: join(w.dir, 'locked', 'test', 'till.db') } }));
  chmodSync(join(w.dir, 'locked'), 0o000);
  return source;
}

// --- 1. who is the person who holds the file -----------------------------------------------------------------------------

test('H1 only the explicit local person with the file grant gets the milder restore', { skip }, () => {
  inWorld((w) => {
    const source = undecided(w);
    const db = fixtureDb(w.deps.store);
    const member = db.prepare("SELECT id FROM user WHERE email = 'ki@muster.example'").get().id;
    const base = { ...w.deps, embedder: undefined };
    const grant = { localFiles: { home: w.dir } };
    db.prepare("UPDATE user SET kind = 'agent' WHERE id = ?").run(member);
    db.prepare("UPDATE user SET actor_id = 'ki' WHERE id = ?").run(member);
    const callers = [
      ['the agent with the grant and a claimed local identity', { ...base, ...grant, identitySource: 'local_client' }, 'agent'],
      ['the agent over stdio: the grant, no identity', { ...base, ...grant }, 'agent'],
      ['a member of kind agent, local identity', { ...base, ...grant, identitySource: 'local_client' }, 'ki'],
      ['an API token', { ...base, ...grant, identitySource: 'local_client' }, 'token:abc'],
      ['the Studio seat with no identity (a self-declared MCP client)', { ...base, ...grant }, 'studio'],
      ['the Studio seat on a LAN bind (no grant)', { ...base, identitySource: 'local_client' }, 'studio'],
      ['a served subject', { ...base, ...grant, identitySource: 'served_subject' }, 'studio'],
    ];
    const seen = callers.map(([what, d, actor]) => {
      const r = restore(d, source, actor);
      return [what, r.ok, r.error, r.reason];
    });
    for (const [what, passed, error] of seen) assert.equal(passed, false, `${what}: ${error}`);
    must(restore(holder(w, base), source, 'studio'), 'the person');
    console.log(`# ${JSON.stringify(seen)}`);
  });
});

test('H2 a governed seat is refused the new environment by every name; the plan too', { skip }, () => {
  inWorld((w) => {
    undecided(w);
    const make = (d, actor, confirmed) => run(d, actor, 'env_create', { workspaceId: w.a, name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 20, confirmed, idempotencyKey: key('n') });
    for (const d of [w.deps, holder(w, w.deps)]) for (const c of [false, true]) refused(make(d, 'agent', c), 'data_root_collision', 'agent');
    const lan = make({ ...w.deps, identitySource: 'local_client', embedder: undefined }, 'studio', false);
    console.log(`# a person without the file grant (LAN bind), plan: ${JSON.stringify([lan.ok, lan.error, lan.reason])}`);
  });
});

// --- 2. a new environment beside a closed folder ----------------------------------------------------------------------------

test('E1 a hidden record that leads to the new place: copy into, reset, delete and the copy source, closed and open, lose and mix nothing', { skip }, () => {
  inWorld((w) => {
    w.empty('leer');
    const locked = join(w.dir, 'locked');
    mkdirSync(locked);
    symlinkSync(w.envs, join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, db_path: join(locked, 'umweg', 'neu', 'till.db') } }));
    chmodSync(locked, 0o000);
    must(env(w, w.deps, 'env_create', { name: 'neu', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 20 }), 'made');
    const held = books(w.envDb('neu'));
    const inMain = books(w.mainDb);
    for (const mode of [0o000, 0o700]) {
      chmodSync(locked, mode);
      for (const name of ['neu', 'develop']) {
        for (const [verb, input] of [
          ['env_copy', { source: 'main', target: name, sanitize: 'raw' }],
          ['env_copy', { source: 'main', target: name, sanitize: 'raw', scope: `mandate:${w.b}` }],
          ['env_reset', { name }],
          ['env_reset', { name, seed: 'minimal' }],
          ['env_delete', { name }],
        ]) {
          const r = env(w, w.deps, verb, input);
          assert.equal(r.ok, false, `${verb} ${name} at ${mode}: let through`);
          assert.deepEqual(books(w.envDb('neu')), held, `${verb} ${name}`);
          assert.deepEqual(books(w.mainDb), inMain);
        }
      }
      for (const left of ['.building', '.vacuum', '.building.vacuum']) assert.equal(existsSync(w.envDb('neu') + left), false, left);
    }
    // Open again: the two records on one file; a second new environment on it is refused.
    refused(env(w, w.deps, 'env_create', { name: 'dritte', policy: 'synthetic', seed: 'minimal', tierRank: 20, dbPath: w.envDb('neu') }), 'data_root_collision', 'known now');
  });
});

test('E2 a new environment made at a place BESIDE a hidden record\'s ledger, reached by a link out of the closed folder', { skip }, () => {
  inWorld((w) => {
    w.empty('leer');
    const locked = join(w.dir, 'locked');
    mkdirSync(locked);
    mkdirSync(join(w.envs, 'offen'), { recursive: true });
    symlinkSync(join(w.envs, 'offen'), join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, db_path: join(locked, 'umweg', 'till.db') } }));
    must(env(w, w.deps, 'env_reset', { name: 'develop', seed: 'minimal' }), 'develop holds books by the link');
    const held = books(join(w.envs, 'offen', 'till.db'));
    chmodSync(locked, 0o000);
    refused(env(w, w.deps, 'env_create', { name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 20, dbPath: join(w.envs, 'offen', 'till.db') }), 'data_root_exists', 'its very file');
    for (const side of ['-wal', '-SHM', '.building', '.Building.vacuum', '-journal', '.payroll-shadow.x.sqlite']) {
      refused(env(w, w.deps, 'env_create', { name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 20, dbPath: join(w.envs, 'offen', `till.db${side}`) }), 'data_root_is_sidecar', side);
    }
    assert.deepEqual(books(join(w.envs, 'offen', 'till.db')), held);
  });
});

// --- 3. names beside a ledger ----------------------------------------------------------------------------------------------

const folds = (dir, a, b) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, a), '');
  const same = existsSync(join(dir, b));
  rmSync(join(dir, a));
  return same;
};

for (const [plain, alias] of [['till.db-shm', 'till.db-\u017fhm'], ['till.db.payroll-shadow.ws-x.sqlite', 'till.db.payroll-\u017fhadow.ws-x.sqlite']]) {
  test(`N1 a side file's name with the long s (one name with ${plain} on macOS) is refused as a data root`, { todo: 'LOW N1: isLedgerSideFile folds with toLowerCase, the disk folds the long s too' }, (t) => {
    inWorld((w) => {
      w.copy('kopie');
      const dir = join(w.envs, 'kopie');
      if (!folds(join(w.dir, 'probe'), plain, alias)) return t.skip('two names on this disk');
      const r = env(w, w.deps, 'env_create', { name: 'daneben', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 20, dbPath: join(dir, alias) });
      if (r.ok) {
        const reset = env(w, w.deps, 'env_reset', { name: 'kopie' });
        const left = existsSync(join(dir, alias)) ? 'a file' : 'nothing';
        console.log(`# ${plain}: made; then env_reset kopie ${JSON.stringify([reset.ok, reset.error])}; daneben's ledger: ${left}`);
      }
      refused(r, 'data_root_is_sidecar', 'the same name on this disk');
    });
  });
}

test('N2 a folder that carries a side file\'s name: the environment next to it still opens', { todo: 'LOW N2: only the last name of the path is judged' }, () => {
  inWorld((w) => {
    w.copy('kopie');
    const r = env(w, w.deps, 'env_create', { name: 'daneben', policy: 'synthetic', seed: 'minimal', tierRank: 20, dbPath: join(w.envs, 'kopie', 'till.db-wal', 'x.db') });
    let opens = 'opens';
    try {
      books(w.envDb('kopie'));
    } catch (e) {
      opens = String(e.code ?? e.message);
    }
    const reset = env(w, w.deps, 'env_reset', { name: 'kopie' });
    console.log(`# made: ${r.ok} ${r.error ?? ''}; kopie ${opens}; reset kopie ${JSON.stringify([reset.ok, reset.error, reset.reason])}; daneben ${JSON.stringify(existsSync(join(w.envs, 'kopie', 'till.db-wal', 'x.db')))}`);
    refused(r, 'data_root_is_sidecar', 'inside till.db-wal');
  });
});
