/**
 * Whose book decides a restore when the session's ledger is hard to place: two registered environments share the file, the
 * session was opened before another book was adopted, or an environment's ledger cannot be looked at. The answer is main's
 * book wherever a record says so, and a refusal where nobody can tell (clause 5 re-cut 4.2, SR-C US-A24.85).
 *
 * Synthetic by construction: invented books in one temporary folder per test.
 */
// Part 2 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  RIGHTS, asRoot, seated, agentRestore, backup, restore, copySession, mainDecides, payrollKeptInMain, holder, listRefused, outOfReach,
} from './agent-restore-same-ledger-support.mjs';

test('a copy environment whose ledger cannot be looked at refuses; tiers with no ledger yet do not', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  const locked = join(w.dir, 'locked');
  try {
    const { s, copyB } = copySession(w);
    const source = backup(s, copyB);
    agentRestore(s, copyB, 'on');
    mkdirSync(locked);
    symlinkSync(w.envs, join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, kopie: { ...e.kopie, db_path: join(locked, 'umweg', 'kopie', 'till.db') } }));
    refused(restore(s, source), 'person_only', 'control: while it can be looked at, main decides (off)');
    chmodSync(locked, 0o000);
    const r = refused(restore(s, source), 'copy_root_unresolved', 'the record of this file is out of reach');
    assert.equal(r.reason, 'ledger_unreadable:kopie');
    // The same for an environment that is no part of it: with main on, `test` and `develop` have no ledger and do not refuse.
    chmodSync(locked, 0o700);
    w.at(w.mainDb, () => agentRestore(w.deps, w.b, 'on'));
    must(restore(s, source), 'absent tiers are normal');
  } finally {
    chmodSync(locked, 0o700);
    w.done();
  }
});

for (const [how, prepare] of [
  ['two environments share the file', (w) => {
    const c = copySession(w);
    w.share('develop', 'kopie');
    return c;
  }],
  ['another book was adopted since', (w) => copySession(w, w.envDb('kopie'), w.mainDb)],
]) {
  test(`a person's restore in a copy needs the payroll rights of main's book although ${how}`, () => {
    const w = world();
    try {
      const { s, copyB } = prepare(w);
      const source = backup(s, copyB);
      must(restore(holder(w, s), source, 'studio'), 'control: nothing listed, as today');
      payrollKeptInMain(w);
      listRefused(restore(holder(w, s), source, 'studio'), 'the live list of main, judged there');
    } finally {
      w.done();
    }
  });
}

test('a listed book whose member list cannot be told is refused to the file holder too; an unlisted one restores as today', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  const locked = join(w.dir, 'locked');
  try {
    const { s, copyB } = copySession(w);
    mkdirSync(locked);
    symlinkSync(w.envs, join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, kopie: { ...e.kopie, db_path: join(locked, 'umweg', 'kopie', 'till.db') } }));
    chmodSync(locked, 0o000);
    const plain = backup(s, copyB);
    must(restore(holder(w, s), plain, 'studio'), 'nothing listed (D278)');
    must(run(s, 'studio', 'settings_set', { workspaceId: copyB, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'listed in the copy');
    const r = listRefused(restore(holder(w, s), plain, 'studio'), 'listed, and nobody can say whose members decide');
    assert.equal(r.reason, 'member_list_unresolved');
  } finally {
    chmodSync(locked, 0o700);
    w.done();
  }
});

test('a copy out of main from a session on another ledger is judged in main, whatever book a new session would open', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w, w.envDb('kopie'), w.mainDb);
    for (const ws of [w.a, w.b]) w.at(w.mainDb, () => must(run(w.deps, 'studio', 'settings_set', { workspaceId: ws, key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked'));
    payrollKeptInMain(w);
    const r = run(holder(w, s), 'studio', 'env_create', { workspaceId: copyB, name: 'weiter', policy: 'copy', source: 'main', sanitize: 'pseudonymize', tierRank: 5, confirmed: true, idempotencyKey: key('out') });
    assert.equal(listRefused(r, 'the rights are asked in main, not in the ledger that is open').workspaceId, w.b);
    assert.equal(books(w.envDb('weiter')), null, 'nothing written');
  } finally {
    w.done();
  }
});
