/**
 * Whose book decides a restore when the session's ledger is hard to place: two registered environments share the file, the
 * session was opened before another book was adopted, or an environment's ledger cannot be looked at. The answer is main's
 * book wherever a record says so, and a refusal where nobody can tell (clause 5 re-cut 4.2, SR-C US-A24.85).
 *
 * Synthetic by construction: invented books in one temporary folder per test.
 */
// Part 1 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  RIGHTS, asRoot, seated, agentRestore, backup, restore, copySession, mainDecides, payrollKeptInMain, holder, listRefused, outOfReach,
} from './agent-restore-same-ledger-support.mjs';

test('two environments on one file, the first one a tier that is no copy: the record that holds the book decides', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w);
    w.share('develop', 'kopie');
    assert.equal(w.environments().develop.source_env, null);
    mainDecides(w, s, copyB, backup(s, copyB), 'develop beside kopie');
  } finally {
    w.done();
  }
});

test('two environments on one file, the first one a copy tier never filled: main still decides, and is not refused', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w);
    w.share('test', 'kopie');
    assert.equal(w.environments().test.copy_provenance, undefined);
    mainDecides(w, s, copyB, backup(s, copyB), 'test beside kopie');
  } finally {
    w.done();
  }
});

test('an agent copying ON from the tier that shares the file is judged in main too', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w);
    w.share('develop', 'kopie');
    for (const ws of [w.a, w.b]) w.at(w.mainDb, () => must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked'));
    for (const ws of Object.values(w.environments().kopie.copy_provenance)) must(run(s, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked in the copy');
    w.at(w.mainDb, () => must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('po') }), 'person_only in main'));
    const r = run(s, 'agent', 'env_create', { workspaceId: copyB, name: 'weiter', policy: 'copy', source: 'develop', sanitize: 'pseudonymize', tierRank: 5, confirmed: true, idempotencyKey: key('on') });
    refused(r, 'person_only', 'main says a person only');
  } finally {
    w.done();
  }
});

test('two records that name different sources for one book refuse: nobody can tell which one decides', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w);
    const source = backup(s, copyB);
    w.at(w.mainDb, () => agentRestore(w.deps, w.b, 'on'));
    agentRestore(s, copyB, 'on');
    must(restore(s, source), 'control: one record');
    w.share('develop', 'kopie');
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, source_env: 'main', copy_provenance: { [w.a]: copyB } } }));
    const r = refused(restore(s, source), 'copy_root_unresolved', 'two sources');
    assert.equal(r.reason, 'ambiguous_environment:develop,kopie');
  } finally {
    w.done();
  }
});

test('another book adopted since: the ledger the session HAS open is judged, not the one a new session would open', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w, w.envDb('kopie'), w.mainDb);
    mainDecides(w, s, copyB, backup(s, copyB), 'the copy still open, main adopted');
  } finally {
    w.done();
  }
});
