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
// Part 1 of 3: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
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

import {
  keys, key, run, must, distinctIds, landscape, names, maskedOn, provision, personOnlyInB, demoteInB, servedFrom, refused, served, servedOwner,
} from './clause5-recut-support.mjs';

test('T1 (V3-P1 for served): a served subject cannot make a copy environment; no ledger is written', () => {
  const w = landscape();
  try {
    maskedOn(w);
    const o = servedOwner(w, w.a, 'eva@muster.example');
    const r = run(o.deps, o.actor, 'env_create', { workspaceId: w.a, name: 'cp3', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 70, confirmed: true, idempotencyKey: key('c3') });
    refused(r, 'permission_denied', 'served env_create copy');
    assert.equal(r.reason, 'landscape_is_host_scoped');
    assert.equal(existsSync(w.envDb('cp3')), false, 'no cp3 ledger');
  } finally {
    w.done();
  }
});

test('T2 (V3-P2 for served): a served manager backs B up, the restore is refused and nothing is minted', () => {
  const w = landscape();
  try {
    provision(w);
    demoteInB(w);
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup by the holder');
    const before = names(w.mainDb);
    refused(run(served(w.deps), 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true }), 'permission_denied', 'served restore');
    assert.deepEqual(names(w.mainDb), before, 'nothing minted');
  } finally {
    w.done();
  }
});

test('T12 (served contract, re-cut section 6): every env_* write and restore_backup stays refused to a served subject', () => {
  const w = landscape();
  try {
    const sixth = 'a served copy path opens only with the provenance of docs/ux/verwaltung-clause5-recut.md section 6 (bundle origin, hop history)';
    const asks = [
      ['env_switch', { name: 'main', confirmed: true }],
      ['env_create', { name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }],
      ['env_create', { name: 'neu2', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 40, confirmed: true }],
      ['env_reset', { name: 'test', confirmed: true }],
      ['env_delete', { name: 'test', confirmed: true }],
      ['env_copy', { source: 'main', target: 'test', sanitize: 'raw', confirmed: true }],
    ];
    const o = servedOwner(w, w.a, 'eva@muster.example');
    for (const [verb, input] of asks) {
      const r = run(o.deps, o.actor, verb, { workspaceId: w.a, idempotencyKey: key(verb), ...input });
      assert.equal(r.ok, false, `${verb} opened to a served subject: ${sixth}`);
      assert.equal(r.error, 'permission_denied', `${verb}: ${sixth}`);
      assert.equal(r.reason, 'landscape_is_host_scoped', `${verb}: ${sixth}`);
    }
    const r = run(o.deps, o.actor, 'restore_backup', { source: join(w.dir, 'nope.tillbackup'), newWorkspaceName: 'X', confirmed: true });
    assert.equal(r.error, 'permission_denied', `restore_backup opened to a served subject: ${sixth}`);
  } finally {
    w.done();
  }
});

test('T3 (V3-P1 local, stated): the file holder copies main from a copy environment\'s Studio and from main alike', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    provision(w);
    demoteInB(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp2', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 60, confirmed: true, idempotencyKey: key('c2') }), 'holder from main');
    const s = servedFrom(w, 'cp');
    must(run(w.holder(s.deps), 'studio', 'env_create', { workspaceId: s.session, name: 'cp3', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 70, confirmed: true, idempotencyKey: key('c3') }), 'holder from cp');
    assert.ok(names(w.envDb('cp2')).length === 2 && names(w.envDb('cp3')).length === 2, 'both copies carry both books');
  } finally {
    w.done();
  }
});

test('T4 (V3-P2 local, stated): the file holder restores a manager\'s bundle in main and in the copy environment alike', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    provision(w);
    demoteInB(w);
    const bk = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.b, idempotencyKey: key('bk') }), 'backup');
    must(run(w.holder(w.deps), 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true }), 'holder restore in main');
    const s = servedFrom(w, 'cp');
    must(run(w.holder(s.deps), 'studio', 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie Beispiel', confirmed: true }), 'holder restore in cp');
  } finally {
    w.done();
  }
});

test('T7 (decision): V3-P3 and V2-P1 now PASS for the local file holder, stated, not accidental', () => {
  const w = landscape();
  try {
    maskedOn(w);
    provision(w);
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, idempotencyKey: key('plan') }), 'plan');
    demoteInB(w);
    // V3-P3: the plan passed, she is demoted, the confirmed copy passes the file holder.
    must(run(w.holder(w.deps), 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('go') }), 'V3-P3 for the holder');
    // V2-P1: the holder re-copies B through env_reset.
    must(run(w.holder(w.deps), 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'V2-P1 for the holder');
    assert.deepEqual(names(w.envDb('cp')).length, 2);
    // The same person without the grant (no file holder) is still refused: the decision is the holder's, not hers.
    refused(run(w.deps, 'studio', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset2') }), 'owner_only', 'non-holder reset');
  } finally {
    w.done();
  }
});

test('T5 (V3-P3 recast for the agent): the agent plans, person_only is set in between, the confirmed copy is refused at the load', () => {
  const w = landscape();
  try {
    maskedOn(w);
    provision(w);
    must(run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, idempotencyKey: key('plan') }), 'agent plan under as_today');
    personOnlyInB(w);
    const r = run(w.deps, 'agent', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('go') });
    refused(r, 'person_only', 'agent confirm after person_only');
    assert.equal(r.clause, 'env_create_copy');
    assert.deepEqual(names(w.envDb('cp')), [], 'no ledger written');
  } finally {
    w.done();
  }
});

test('T6 (V2-P1 recast for the agent): the agent re-copies B through env_reset under person_only: refused', () => {
  const w = landscape();
  try {
    maskedOn(w);
    must(run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name: 'cp', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'create cp');
    provision(w);
    personOnlyInB(w);
    const r = run(w.deps, 'agent', 'env_reset', { workspaceId: w.a, name: 'cp', confirmed: true, idempotencyKey: key('reset') });
    refused(r, 'person_only', 'agent reset under person_only');
    assert.equal(r.clause, 'env_reset');
  } finally {
    w.done();
  }
});
