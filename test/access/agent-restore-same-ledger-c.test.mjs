/**
 * Whose book decides a restore when the session's ledger is hard to place: two registered environments share the file, the
 * session was opened before another book was adopted, or an environment's ledger cannot be looked at. The answer is main's
 * book wherever a record says so, and a refusal where nobody can tell (clause 5 re-cut 4.2, SR-C US-A24.85).
 *
 * Synthetic by construction: invented books in one temporary folder per test.
 */
// Part 3 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  RIGHTS, asRoot, seated, agentRestore, backup, restore, copySession, mainDecides, payrollKeptInMain, holder, listRefused, outOfReach,
} from './agent-restore-same-ledger-support.mjs';

test('an undecided root: main lists payroll while the snapshot and the open copy list nothing; the restore is refused', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    const { s, copyB } = copySession(w);
    const source = backup(s, copyB);
    back = outOfReach(w, 'kopie');
    must(restore(holder(w, s), source, 'studio'), 'control (D278): nothing listed in any ledger that could be the root');
    payrollKeptInMain(w);
    const r = listRefused(restore(holder(w, s), source, 'studio'), 'two empty local lists prove nothing');
    assert.equal(r.reason, 'member_list_unresolved');
  } finally {
    back();
    w.done();
  }
});

test('an undecided root: a ledger that could hold it and cannot be read refuses the agent; to the person who holds the file it lists nothing', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    const { s, copyB } = copySession(w);
    w.empty('quelle', 40);
    const source = backup(s, copyB);
    back = outOfReach(w, 'kopie', 'quelle');
    must(restore(holder(w, s), source, 'studio'), 'nothing that can be read lists anything (D278)');
    agentRestore(s, copyB, 'on');
    w.at(w.mainDb, () => agentRestore(w.deps, w.b, 'on'));
    assert.equal(listRefused(restore(s, source), 'quelle is no copy and cannot be read').reason, 'member_list_unresolved');
    // What CAN be read still counts, although quelle cannot.
    payrollKeptInMain(w);
    assert.equal(listRefused(restore(holder(w, s), source, 'studio'), 'main lists payroll').reason, 'member_list_unresolved');
  } finally {
    back();
    w.done();
  }
});

test('an undecided root: a missing main is not read as empty for the agent (M9)', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    const { s, copyB } = copySession(w);
    const source = backup(s, copyB);
    agentRestore(s, copyB, 'on');
    back = outOfReach(w, 'kopie');
    refused(restore(s, source), 'copy_root_unresolved', 'control: main is there and lists nothing');
    renameSync(w.mainDb, `${w.mainDb}.weg`);
    assert.equal(listRefused(restore(s, source), 'main is missing').reason, 'member_list_unresolved');
    must(restore(holder(w, s), source, 'studio'), 'the person: nothing says that main listed anything');
  } finally {
    back();
    w.done();
  }
});

test('an undecided root: a copy that others were copied from can be the root, so its payroll list counts (M10)', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    w.copy('kopie');
    const k = w.session(w.envDb('kopie'));
    const eigen = must(run(k, 'studio', 'create_workspace', { name: 'Eigene GmbH', idempotencyKey: key('w') }), 'a book made in the copy').workspaceId;
    process.env.TILL_DB_PATH = w.mainDb;
    w.copy('zweite', 'kopie', 20);
    const there = w.environments().zweite.copy_provenance[eigen];
    const s = w.session(w.envDb('zweite'));
    const source = backup(s, there);
    back = outOfReach(w, 'zweite');
    must(restore(holder(w, s), source, 'studio'), 'control: nothing listed');
    must(run(k, 'studio', 'settings_set', { workspaceId: eigen, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'listed in the first copy');
    assert.equal(listRefused(restore(holder(w, s), source, 'studio'), 'the first copy lists payroll').reason, 'member_list_unresolved');
  } finally {
    back();
    w.done();
  }
});

test('a copy environment without a map that cannot be looked at: the agent is refused although another record has the file (M14); the person is not', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  let back = () => {};
  try {
    const { s, copyB } = copySession(w);
    w.share('develop', 'kopie');
    const source = backup(s, copyB);
    agentRestore(s, copyB, 'on');
    // An install from before the map was recorded: `develop`, no copy, is the only record that can be seen on this file.
    w.rewrite((e) => ({ ...e, kopie: { ...e.kopie, copy_provenance: undefined } }));
    back = outOfReach(w, 'kopie');
    assert.equal(refused(restore(s, source), 'copy_root_unresolved', 'the agent').reason, 'ledger_unreadable:kopie');
    must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.a, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('gl') }), 'an unrelated book lists payroll');
    must(restore(holder(w, s), source, 'studio'), 'the person: no map, no evidence');
  } finally {
    back();
    w.done();
  }
});
