/**
 * Whose book decides a restore when the session's ledger is hard to place: two registered environments share the file, the
 * session was opened before another book was adopted, or an environment's ledger cannot be looked at. The answer is main's
 * book wherever a record says so, and a refusal where nobody can tell (clause 5 re-cut 4.2, SR-C US-A24.85).
 *
 * Synthetic by construction: invented books in one temporary folder per test.
 */
// Part 4 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  RIGHTS, asRoot, seated, agentRestore, backup, restore, copySession, mainDecides, payrollKeptInMain, holder, listRefused, outOfReach,
} from './agent-restore-same-ledger-support.mjs';

test('a person copies ON a book made in an environment although the never filled tier test cannot be looked at; the agent does not', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    w.empty('quelle', 40);
    const q = w.session(w.envDb('quelle'));
    const own = must(run(q, 'studio', 'create_workspace', { name: 'Eigene GmbH', idempotencyKey: key('w') }), 'a book there').workspaceId;
    process.env.TILL_DB_PATH = w.mainDb;
    w.copy('kopie');
    w.at(w.mainDb, () => must(run(w.deps, 'studio', 'env_copy', { workspaceId: w.a, source: 'quelle', target: 'kopie', sanitize: 'raw', confirmed: true, idempotencyKey: key('c') }), 'kopie is a copy of quelle'));
    const k = w.session(w.envDb('kopie'));
    const made = must(run(k, 'studio', 'create_workspace', { name: 'Neu GmbH', idempotencyKey: key('w') }), 'made in the copy').workspaceId;
    must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.a, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'an unrelated book of main lists payroll');
    back = outOfReach(w, 'test');
    const on = (d, actor, name) => run(d, actor, 'env_create', { workspaceId: made, name, policy: 'copy', source: 'kopie', scope: `mandate:${made}`, sanitize: 'raw', tierRank: 5, confirmed: true, idempotencyKey: key('on') });
    must(on(holder(w, k), 'studio', 'weiter'), 'the person');
    assert.deepEqual(books(w.envDb('weiter')), ['Neu GmbH']);
    refused(on(k, 'agent', 'agent'), 'data_root_collision', 'the agent');
    assert.ok(own);
  } finally {
    back();
    w.done();
  }
});

test('an undecided root: a copy ON from the environment is refused too when main lists payroll', () => {
  const w = world();
  try {
    const { s, copyB } = copySession(w);
    w.share('develop', 'kopie');
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, source_env: 'main', copy_provenance: { [w.a]: copyB } } }));
    const on = (name) => run(holder(w, s), 'studio', 'env_create', { workspaceId: copyB, name, policy: 'copy', source: 'kopie', sanitize: 'raw', tierRank: 5, confirmed: true, idempotencyKey: key('on') });
    must(on('vorher'), 'control (D278): nothing listed');
    payrollKeptInMain(w);
    assert.equal(refused(on('nachher'), 'copy_root_unresolved', 'main lists payroll').clause, 'list');
    assert.equal(books(w.envDb('nachher')), null, 'nothing written');
  } finally {
    w.done();
  }
});

test('an unrelated copy environment that cannot be read does not stand in the way: the walk still ends in main', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    const { s, copyB } = copySession(w);
    w.copy('fremd', 'main', 20);
    const source = backup(s, copyB);
    const inMain = w.at(w.mainDb, () => backup(w.deps, w.b));
    back = outOfReach(w, 'fremd');
    mainDecides(w, s, copyB, source, 'from the copy');
    w.at(w.mainDb, () => must(restore(w.deps, inMain), 'from main itself'));
    payrollKeptInMain(w);
    assert.notEqual(listRefused(restore(holder(w, s), source, 'studio'), 'judged in main').reason, 'member_list_unresolved', 'by its member list, not by a guess');
  } finally {
    back();
    w.done();
  }
});

test('a plain one-person book without any landscape restores as before, listed or not', () => {
  const w = world();
  try {
    for (const listed of [false, true]) {
      if (listed) must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'listed');
      const source = backup(w.deps, w.b);
      must(restore(holder(w, w.deps), source, 'studio'), `the person who holds the file, listed ${listed}`);
      must(restore(w.deps, source, 'studio'), `in process, listed ${listed}`);
    }
    assert.equal(existsSync(join(w.deps.supportDir, 'environments.json')), false, 'no landscape was made on the way');
  } finally {
    w.done();
  }
});
