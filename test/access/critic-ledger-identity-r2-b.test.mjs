/**
 * Independent critic, round 2, of the ledger identity repair (02e9d226c). Attacks on "are these two paths the same ledger
 * file?" through the real verbs: rights by another spelling, a file lost to another environment's act, and an ordinary
 * person refused. A probe that shows an open finding is a `todo` with its id; F1 (R2, R4) and L1 (D1) are repaired and
 * assert. The report is docs/planning/critics/ledger-identity-critic-r2.md. Invented books in one temporary folder per probe.
 */
// Part 2 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  asRoot, skip, seated, agentRestore, backup, restore, holder, env, listed, copySession, payrollKeptInMain, inWorld, WORK_FILES,
} from './critic-ledger-identity-r2-support.mjs';

for (const [file, what] of WORK_FILES) {
  test(`D1 an environment at ${file} beside another one's ledger (${what}) is refused, planned and confirmed`, () => {
    inWorld((w) => {
      w.copy('kopie');
      const at = join(w.envs, 'kopie', file);
      for (const policy of [{ policy: 'copy', source: 'main', sanitize: 'raw' }, { policy: 'synthetic', seed: 'minimal' }]) {
        for (const confirmed of [false, true]) {
          refused(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'daneben', ...policy, dbPath: at, tierRank: 20, confirmed, idempotencyKey: key('d') }), 'data_root_is_sidecar', `${policy.policy}, confirmed ${confirmed}`);
        }
      }
      assert.equal(existsSync(at), false, 'nothing written');
    });
  });
}
