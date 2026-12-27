// @ts-nocheck
// Lohn L2 (R-L55): what the payroll test file does when the act around it goes wrong. Beside the critic's probes
// (`lohn-l2-critic*.test.mjs`): the store's after-commit step itself, the named warnings and the orphan sweep.
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowDeleteAllExcept, shadowPathOf, shadowTidy } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `l2-fault-${++keys}`;
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-fault-'));
  const bookPath = join(dir, 'till.db');
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const on = (ws) => (verb, input = {}) => getAction(verb).run(deps, { workspaceId: ws, idempotencyKey: key(), ...input });
  return { dir, bookPath, store, deps, wa, on };
}

/** Removing a file whose path `match` accepts fails, as in a folder that became read-only. */
function failRemoval(t, match) {
  const real = fs.rmSync;
  const restore = () => {
    fs.rmSync = real;
    syncBuiltinESMExports();
  };
  fs.rmSync = (p, o) => {
    if (match(String(p))) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  };
  syncBuiltinESMExports();
  t.after(restore);
  return restore;
}

test('L2 afterCommit: runs once, after the outermost commit; a rollback of the transaction or of a savepoint drops it; a throw never undoes the act', (t) => {
  const { store } = world(t);
  const seen = [];
  store.afterCommit(() => seen.push('at once'));
  assert.deepEqual(seen, ['at once']);
  store.tx(() => {
    store.tx(() => store.afterCommit(() => seen.push(`open ${store.db.inTransaction}`)));
    assert.deepEqual(seen, ['at once'], 'not while the outer transaction is open');
  });
  assert.deepEqual(seen, ['at once', 'open false']);
  assert.throws(() =>
    store.tx(() => {
      store.afterCommit(() => seen.push('rolled back'));
      throw new Error('no');
    }),
  );
  store.tx(() => {
    store.afterCommit(() => seen.push('kept'));
    assert.throws(() =>
      store.tx(() => {
        store.afterCommit(() => seen.push('savepoint rolled back'));
        throw new Error('no');
      }),
    );
  });
  assert.deepEqual(seen, ['at once', 'open false', 'kept']);
  assert.equal(store.tx(() => (store.afterCommit(() => { throw new Error('late'); }), 'done')), 'done');
  store.tx(() => undefined);
  assert.equal(seen.length, 3, 'nothing runs twice');
});

test('L2 discard: a payroll test file that could not be removed is named, the same call again removes it, and no other workspace loses its own', (t) => {
  const { bookPath, wa, on, deps } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const demo = () => {
    const ws = must(getAction('create_demo_workspace').run(deps, { idempotencyKey: key() })).workspaceId;
    must(on(ws)('payroll_wagetype_set', { number: '1000', name: 'Lohn Demo' }));
    return ws;
  };
  const [first, second] = [demo(), demo()];
  const files = () => [first, second, wa].map((ws) => existsSync(shadowPathOf(bookPath, ws)));
  const discard = (ws, idempotencyKey) => must(on(ws)('discard_demo_workspace', { confirmed: true, idempotencyKey })).warnings;
  const restore = failRemoval(t, (p) => p === shadowPathOf(bookPath, first));
  const left = [{ code: 'shadow_not_removed', workspaceIds: [first] }];
  assert.deepEqual(discard(first, 'gone-1'), left);
  assert.deepEqual(discard(first, 'gone-1'), left, 'a replay while it still fails says it too');
  assert.equal(discard(second, 'gone-2'), undefined);
  assert.deepEqual(files(), [true, false, true]);
  restore();
  assert.equal(discard(first, 'gone-1'), undefined);
  assert.deepEqual(files(), [false, false, true]);
});

test('L2 opening the book: a killed restore of a known workspace is finished, an old one of an unknown workspace is cleared, a fresh one and every finished file stay', (t) => {
  const { bookPath, store, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const at = (ws, staging) => `${shadowPathOf(bookPath, ws)}${staging ? '.staging' : ''}`;
  fs.renameSync(at(wa), at(wa, true));
  for (const p of [at('ws_old', true), at('ws_new', true), at('ws_other')]) writeFileSync(p, 'x');
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  for (const p of [at('ws_old', true), at('ws_other')]) fs.utimesSync(p, old, old);
  shadowTidy(store, 6 * 3600 * 1000);
  assert.deepEqual([at(wa), at(wa, true), at('ws_old', true), at('ws_new', true), at('ws_other')].map((p) => existsSync(p)), [true, false, false, true, true]);
  assert.equal(must(on(wa)('list_payroll_wagetypes')).wagetypes.find((w) => w.number === '1000').name, 'Lohn A');
});

test('L2 backup of a damaged payroll test file: the book is backed up, the answer and the history say the file is not in it, the payroll verbs say shadow_unreadable', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  writeFileSync(shadowPathOf(bookPath, wa), 'kein Datenbankinhalt, kein Datenbankinhalt, kein Datenbankinhalt');
  const made = must(on(wa)('create_backup'));
  assert.deepEqual(made.warnings.map((w) => [w.code, w.workspaceId]), [['shadow_not_carried', wa]]);
  assert.ok(!readdirSync(made.artifactRef).some((f) => f.includes('payroll-shadow')));
  assert.equal(must(on(wa)('list_backups')).backups[0].shadowCarried, false);
  assert.equal(on(wa)('list_payroll_wagetypes').error, 'shadow_unreadable');
  assert.equal(on(wa)('payroll_wagetype_set', { number: '1000', name: 'X' }).error, 'shadow_unreadable');
});

test('L2 sweep: files it cannot remove are named, the rest go', (t) => {
  const { bookPath, wa } = world(t);
  for (const ws of ['ws_x', 'ws_y', wa]) writeFileSync(shadowPathOf(bookPath, ws), '');
  failRemoval(t, (p) => p === shadowPathOf(bookPath, 'ws_x'));
  assert.deepEqual(shadowDeleteAllExcept(bookPath, [wa]), { removed: ['ws_y'], left: ['ws_x'] });
  assert.ok(existsSync(shadowPathOf(bookPath, wa)));
});
