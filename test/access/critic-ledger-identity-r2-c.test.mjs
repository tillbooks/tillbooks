/**
 * Independent critic, round 2, of the ledger identity repair (02e9d226c). Attacks on "are these two paths the same ledger
 * file?" through the real verbs: rights by another spelling, a file lost to another environment's act, and an ordinary
 * person refused. A probe that shows an open finding is a `todo` with its id; F1 (R2, R4) and L1 (D1) are repaired and
 * assert. The report is docs/planning/critics/ledger-identity-critic-r2.md. Invented books in one temporary folder per probe.
 */
// Part 3 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  asRoot, skip, seated, agentRestore, backup, restore, holder, env, listed, copySession, payrollKeptInMain, inWorld, WORK_FILES,
} from './critic-ledger-identity-r2-support.mjs';

test('D2 a dangling link, an empty folder and a file made later: no act lands on another ledger', () => {
  inWorld((w) => {
    w.copy('kopie');
    // `test` is registered and has no ledger; its folder is a link to a folder that is not there yet.
    symlinkSync(join(w.envs, 'zweite'), join(w.envs, 'test'));
    const r = run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'zweite', policy: 'synthetic', seed: 'minimal', tierRank: 20, confirmed: true, idempotencyKey: key('d') });
    refused(r, 'data_root_collision', 'the folder test points to');
    assert.equal(r.collidesWith, 'test');
  });
});

test('R1 ordinary installs: dev, test and a copy; every act a person does today still goes through', () => {
  inWorld((w) => {
    must(env(w, w.deps, w.a, 'env_reset', { name: 'develop', seed: 'minimal' }), 'fill develop');
    must(env(w, w.deps, w.a, 'env_copy', { source: 'main', target: 'test', sanitize: 'raw' }), 'fill test');
    w.copy('kopie');
    must(env(w, w.deps, w.a, 'env_copy', { source: 'main', target: 'kopie', sanitize: 'raw', scope: `mandate:${w.b}` }), 'refresh one mandate');
    must(env(w, w.deps, w.a, 'env_reset', { name: 'kopie' }), 'reset the copy');
    const inMain = backup(w.deps, w.b);
    listed(w.deps, w.a);
    must(restore(holder(w, w.deps), inMain, 'studio'), 'the unrelated book A lists rights; B restores');
    const s = w.session(w.envDb('test'));
    const b = w.environments().test.copy_provenance[w.b];
    must(restore(holder(w, s), backup(s, b), 'studio'), 'a restore in test');
    must(restore(holder(w, s), inMain, 'studio'), 'a backup of main restored into test');
    must(env(w, w.deps, w.a, 'env_delete', { name: 'kopie' }), 'delete the copy');
  });
});
