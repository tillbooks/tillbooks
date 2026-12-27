/**
 * Independent critic, round 2, of the ledger identity repair (02e9d226c). Attacks on "are these two paths the same ledger
 * file?" through the real verbs: rights by another spelling, a file lost to another environment's act, and an ordinary
 * person refused. A probe that shows an open finding is a `todo` with its id; F1 (R2, R4) and L1 (D1) are repaired and
 * assert. The report is docs/planning/critics/ledger-identity-critic-r2.md. Invented books in one temporary folder per probe.
 */
// Part 4 of 4: one file ran close to the ten minutes a test file may take (split 26.12.2026, tests moved only).

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fixtureDb } from '../support/access-fixture.mjs';
import { books, key, must, refused, run, world } from '../landscape/shared-ledger-support.mjs';

import {
  asRoot, skip, seated, agentRestore, backup, restore, holder, env, listed, copySession, payrollKeptInMain, inWorld, WORK_FILES,
} from './critic-ledger-identity-r2-support.mjs';

test('R2 a tier folder nobody may read and never filled: a person still restores a book of main', { skip }, () => {
  inWorld((w) => {
    w.empty('leer');
    const source = backup(w.deps, w.b);
    listed(w.deps, w.a);
    must(restore(holder(w, w.deps), source, 'studio'), 'control');
    mkdirSync(join(w.dir, 'locked'));
    w.rewrite((e) => ({ ...e, test: { ...e.test, db_path: join(w.dir, 'locked', 'test', 'till.db') } }));
    chmodSync(join(w.dir, 'locked'), 0o000);
    const r = restore(holder(w, w.deps), source, 'studio');
    must(r, 'B lists nothing, the person owns both books');
  });
});

test('R3 one environment nobody may read: the others can still be made, reset and deleted', { skip, todo: 'LOW L3: one unreadable record stops every act on every environment' }, () => {
  inWorld((w) => {
    w.empty('leer');
    mkdirSync(join(w.dir, 'locked'));
    w.rewrite((e) => ({ ...e, test: { ...e.test, db_path: join(w.dir, 'locked', 'test', 'till.db') } }));
    chmodSync(join(w.dir, 'locked'), 0o000);
    const out = [
      env(w, w.deps, w.a, 'env_create', { name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 20 }),
      env(w, w.deps, w.a, 'env_reset', { name: 'leer', seed: 'minimal' }),
      env(w, w.deps, w.a, 'env_delete', { name: 'leer' }),
      env(w, w.deps, w.a, 'env_delete', { name: 'test' }),
    ];
    assert.deepEqual(out.map((r) => r.ok), [true, true, true, true]);
  });
});

/**
 * An install moved to another account: the folder is copied, the control file keeps the old account's paths, and the old
 * account's home is closed to the new one (0700, or 0750 with a group of its own, as on Linux; `/root` always).
 */
test('R4 an install copied from another account whose home is closed: a person restores their own book', { skip }, () => {
  inWorld((w) => {
    const alt = join(w.dir, 'locked');
    const neu = join(w.dir, 'neu');
    // The old account: a book, and the page «Umgebungen» opened once, which writes the control file.
    mkdirSync(alt);
    const old = { ...w.deps, supportDir: join(alt, '.till'), backupDir: join(alt, '.till', 'backups') };
    mkdirSync(old.supportDir);
    process.env.TILL_SUPPORT_DIR = old.supportDir;
    const first = { ...old, store: w.session(join(old.supportDir, 'till.db')).store };
    const book = must(run(first, 'studio', 'create_workspace', { name: 'Umzug GmbH', idempotencyKey: key('w') }), 'the book').workspaceId;
    must(run(first, 'studio', 'env_list', { workspaceId: book }), 'the page Umgebungen');
    first.store.close();
    mkdirSync(neu);
    cpSync(join(alt, '.till'), join(neu, '.till'), { recursive: true });
    const d = { ...w.deps, supportDir: join(neu, '.till'), backupDir: join(neu, '.till', 'backups') };
    process.env.TILL_SUPPORT_DIR = d.supportDir;
    const now = { ...d, store: w.session(join(d.supportDir, 'till.db')).store };
    const source = backup(now, book);
    must(restore(holder(w, now), source, 'studio'), 'control: while the old home can be read');
    chmodSync(alt, 0o000);
    const r = restore(holder(w, now), source, 'studio');
    must(r, 'nothing is listed anywhere and the person owns the book');
    listed(now, book);
    must(restore(holder(w, now), source, 'studio'), 'the book lists payroll; its owner holds the rights');
    // The agent stays out while nobody can tell whose book decides, and so does its new environment.
    seated(now, book, 'k.umzug');
    agentRestore(now, book, 'on');
    assert.equal(refused(restore(now, source), 'permission_denied', 'the agent').reason, 'member_list_unresolved');
    const make = (actor, name, policy) => run(actor === 'agent' ? now : holder(w, now), actor, 'env_create', { workspaceId: book, name, tierRank: 20, ...policy, confirmed: true, idempotencyKey: key('n') });
    assert.equal(refused(make('agent', 'agent', { policy: 'synthetic', seed: 'minimal' }), 'data_root_collision', 'the agent').reason, 'ledger_unreadable');
    must(make('studio', 'uebung', { policy: 'synthetic', seed: 'minimal' }), 'a new environment');
  });
});
