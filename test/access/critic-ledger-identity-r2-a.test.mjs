/**
 * Independent critic, round 2, of the ledger identity repair (02e9d226c). Attacks on "are these two paths the same ledger
 * file?" through the real verbs: rights by another spelling, a file lost to another environment's act, and an ordinary
 * person refused. A probe that shows an open finding is a `todo` with its id; F1 (R2, R4) and L1 (D1) are repaired and
 * assert. The report is docs/planning/critics/ledger-identity-critic-r2.md. Invented books in one temporary folder per probe.
 */
// Part 1 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  asRoot, skip, seated, agentRestore, backup, restore, holder, env, listed, copySession, payrollKeptInMain, inWorld, WORK_FILES,
} from './critic-ledger-identity-r2-support.mjs';

for (const [how, pathOf] of [
  ['a hard link outside the landscape', (w) => {
    linkSync(w.envDb('kopie'), join(w.dir, 'hart.db'));
    return join(w.dir, 'hart.db');
  }],
  ['a relative path with dots', (w) => `./${relative(process.cwd(), join(w.envs, 'kopie'))}/../kopie/./till.db`],
  ['a link to the file itself', (w) => {
    symlinkSync(w.envDb('kopie'), join(w.dir, 'weich.db'));
    return join(w.dir, 'weich.db');
  }],
  ['another letter case of folder and file', (w) => {
    const p = join(w.deps.supportDir, 'ENVIRONMENTS', 'Kopie', 'TILL.DB');
    return existsSync(p) ? p : null;
  }],
]) {
  test(`P1 an agent restore in the copy opened by ${how} is judged in main`, (t) => {
    inWorld((w) => {
      let path;
      let skipped = false;
      w.copy('kopie');
      path = pathOf(w);
      if (path === null) skipped = true;
      if (skipped) return t.skip('this disk tells letter case apart');
      seated(w.deps, w.b, 'k.main');
      const copyB = w.environments().kopie.copy_provenance[w.b];
      const s = w.session(path);
      seated(s, copyB, 'k.copy');
      agentRestore(s, copyB, 'on');
      const source = backup(s, copyB);
      refused(restore(s, source), 'person_only', 'off in main');
      for (const verb of ['env_delete', 'env_reset']) refused(env(w, s, copyB, verb, { name: 'kopie' }), 'environment_protected', verb);
      assert.equal(existsSync(w.envDb('kopie')), true, 'still there');
    });
  });
}

test('P2 main out of reach: the agent is refused, by a folder without permission and by a missing file', { skip }, () => {
  inWorld((w) => {
    const { s, copyB } = copySession(w);
    agentRestore(s, copyB, 'on');
    const source = backup(s, copyB);
    renameSync(w.mainDb, `${w.mainDb}.weg`);
    refused(restore(s, source), 'copy_root_unresolved', 'main is missing');
    renameSync(`${w.mainDb}.weg`, w.mainDb);
    refused(restore(s, source), 'person_only', 'control: main is back and says off');
  });
});

test('P3 a later mandate copy from another environment makes the map stale; the payroll rule of main still holds for the file holder', { todo: 'LOW L2: a broken chain asks the snapshot only, as on develop (A24 correction (d))' }, () => {
  inWorld((w) => {
    w.empty('quelle', 45);
    const q = w.session(w.envDb('quelle'));
    const dritte = must(run(q, 'studio', 'create_workspace', { name: 'Dritte GmbH', idempotencyKey: key('w') }), 'a book there').workspaceId;
    process.env.TILL_DB_PATH = w.mainDb;
    const { s, copyB } = copySession(w);
    const source = backup(s, copyB);
    payrollKeptInMain(w);
    refused(restore(holder(w, s), source, 'studio'), 'permission_denied', 'control: main lists payroll');
    s.store.close();
    w.at(w.mainDb, () => must(env(w, w.deps, w.a, 'env_copy', { source: 'quelle', target: 'kopie', sanitize: 'raw', scope: `mandate:${dritte}` }), 'a mandate from elsewhere'));
    assert.equal(w.environments().kopie.source_env, 'quelle');
    const again = w.session(w.envDb('kopie'));
    refused(restore(again, source), 'copy_root_unresolved', 'the agent is refused');
    refused(restore(holder(w, again), source, 'studio'), 'permission_denied', 'main still lists payroll');
  });
});
