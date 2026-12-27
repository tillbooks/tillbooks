/**
 * Non-author probe of «Zugriff A»: `set_role_area` and `copy_role` against a second writer on the same file (D12: the
 * Studio's server and an agent's stdio process share one ledger). The other writer holds the write lock and withdraws
 * `pay`; this call waits for the lock, as every write does, and then stores. REPAIRED names a finding of the report, red on e250302c6. Invented data.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { AT, mintWorkspace } from '../api/support.mjs';

function open(location, prefix) {
  const clock = fixedClock(AT);
  const seq = sequenceIdGen();
  return { store: new SqliteStore({ location, clock }), clock, ids: { next: (kind) => `${prefix}${seq.next(kind)}` }, actor: 'studio', embedder: true };
}

if (!isMainThread) {
  const { location, workspaceId, roleId } = workerData;
  const deps = open(location, 'b');
  deps.store.tx(() => {
    const r = getAction('set_role_area').run(deps, { workspaceId, roleId, area: 'zahlungen', word: 'lesen' });
    parentPort.postMessage(r);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  });
  deps.store.db.close();
} else {
  const against = async (act) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-critic-race-'));
    const deps = open(join(dir, 'book.db'), 'a');
    try {
      const { workspaceId } = mintWorkspace(deps);
      const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
      const roleId = run('define_role', { name: 'Zahlen', capabilities: ['read_books', 'read_sales', 'pay'], idempotencyKey: 'r' }).roleId;
      const worker = new Worker(new URL(import.meta.url), { workerData: { location: join(dir, 'book.db'), workspaceId, roleId } });
      const theirs = await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject));
      assert.deepEqual(theirs.taken, ['pay'], 'the other writer withdrew the right to pay');
      const mine = act(run, roleId);
      await new Promise((resolve) => worker.once('exit', resolve));
      assert.equal(mine.ok, true, JSON.stringify(mine));
      const stored = (id) => JSON.parse(deps.store.db.prepare('SELECT capabilities_json AS j FROM role_def WHERE workspace_id = ? AND id = ?').get(workspaceId, id).j).sort();
      return { mine, roleId, stored };
    } finally {
      deps.store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('HELD the rename of define_role reads the rights under the lock: the withdrawn right stays withdrawn', async () => {
    await against((run, roleId) => {
      const r = run('define_role', { roleId, name: 'Neu', idempotencyKey: 'n' });
      assert.ok(!r.capabilities.includes('pay'), JSON.stringify(r));
      return r;
    });
  });

  test('REPAIRED M1: «MWST: lesen» gives exactly the VAT reading, and never `pay` back', async () => {
    await against((run, roleId) => {
      const r = run('set_role_area', { roleId, area: 'mwst', word: 'lesen' });
      const now = run('list_roles', {}).roles.find((x) => x.id === roleId).capabilities;
      assert.deepEqual(r.given, ['read_vat']);
      assert.deepEqual([...now].sort(), ['read_books', 'read_sales', 'read_vat'], '`pay` is back, and the answer does not say so');
      return r;
    });
  });

  test('REPAIRED M1: a copy made while the source is narrowed holds no more than its source', async () => {
    await against((run, roleId) => {
      const r = run('copy_role', { fromRoleId: roleId, name: 'Zahlen 2', idempotencyKey: 'c' });
      assert.ok(!r.capabilities.includes('pay'), `the copy holds ${r.capabilities}`);
      return r;
    });
  });
}
