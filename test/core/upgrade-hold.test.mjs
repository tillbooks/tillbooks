// D263 unit 3: the upgrade hold at the store's write chokepoint (src/core/store/hold.ts). While the
// hold file exists every write is refused before it runs and nothing of it lands; reads work; the
// refusal is `held` (retryable, not partial) on every surface and 503 on REST; /healthz says held.
// Design: docs/planning/2026-12-08-selfhost-install-upgrade-design.md (round 4, critic PASS).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { BookHeldError, isHeldAt, holdFileFromEnv } from '../../dist/core/store/hold.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { serveHealthz } from '../../dist/api/healthz.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function holdDir() {
  const dir = mkdtempSync(join(tmpdir(), 'till-hold-'));
  return { dir, file: join(dir, '.till-hold'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A fresh deps whose store honours `file` as its hold. */
function heldDeps(file) {
  const deps = freshDeps();
  deps.store.close();
  return { ...deps, store: new SqliteStore({ clock: deps.clock, holdFile: file }) };
}

const workspaces = (deps) => deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;

test('the setting: unset or empty means no hold', () => {
  assert.equal(holdFileFromEnv({}), null);
  assert.equal(holdFileFromEnv({ TILL_HOLD_FILE: '  ' }), null);
  assert.equal(holdFileFromEnv({ TILL_HOLD_FILE: '/data/.till-hold' }), '/data/.till-hold');
  assert.equal(isHeldAt(null), false);
});

test('held: a write verb is refused `held`, nothing lands, reads work; released: it writes', () => {
  const h = holdDir();
  try {
    const deps = heldDeps(h.file);
    mintWorkspace(deps);
    const before = workspaces(deps);
    writeFileSync(h.file, '');
    assert.equal(deps.store.isHeld(), true);

    const refused = getAction('create_workspace').run(deps, { name: 'Zweite AG', idempotencyKey: 'ws-2' });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'held');
    assert.equal(refused.retryable, true);
    assert.equal(refused.partial, false);
    assert.equal(workspaces(deps), before, 'a held write landed');

    const rest = handleRest('create_workspace', { name: 'Zweite AG', idempotencyKey: 'ws-2' }, deps);
    assert.equal(rest.status, 503);
    assert.equal(rest.body.error, 'held');

    // Reads still work.
    assert.equal(getAction('list_workspaces').run(deps, {}).ok, true);

    rmSync(h.file);
    const after = getAction('create_workspace').run(deps, { name: 'Zweite AG', idempotencyKey: 'ws-2' });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(workspaces(deps), before + 1);
    deps.store.close();
  } finally {
    h.done();
  }
});

test('held: raw statements, DDL and a foreign transaction are refused before they run', () => {
  const h = holdDir();
  try {
    const deps = heldDeps(h.file);
    writeFileSync(h.file, '');
    const db = deps.store.db;
    assert.throws(() => db.prepare("INSERT INTO workspace (id, name, created_at) VALUES ('x', 'x', 'x')").run(), BookHeldError);
    // DDL and a writing pragma: total_changes() is blind to them, the statement check is not.
    assert.throws(() => db.exec('CREATE TABLE held_probe (a)'), BookHeldError);
    assert.throws(() => db.pragma('user_version = 7'), BookHeldError);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'held_probe'").get().n, 0);
    // A transaction the store did not open: rolled back by the store, so nothing is left to commit.
    db.exec('BEGIN');
    assert.throws(() => db.prepare('DELETE FROM account').run(), BookHeldError);
    assert.equal(db.inTransaction, false, 'the foreign transaction was left open');
    // The store's own transaction: the throw rolls it back.
    assert.throws(() => deps.store.tx(() => db.prepare('DELETE FROM account').run()), BookHeldError);
    deps.store.close();
  } finally {
    h.done();
  }
});

test('fails closed: a hold path stat cannot answer counts as held; a missing one does not', { skip: process.getuid?.() === 0 }, () => {
  const h = holdDir();
  try {
    assert.equal(isHeldAt(h.file), false, 'ENOENT is not held');
    writeFileSync(join(h.dir, 'plain'), '');
    assert.equal(isHeldAt(join(h.dir, 'plain', '.till-hold')), false, 'ENOTDIR is not held');
    const locked = join(h.dir, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      assert.equal(isHeldAt(join(locked, '.till-hold')), true, 'EACCES must count as held');
    } finally {
      chmodSync(locked, 0o700);
    }
  } finally {
    h.done();
  }
});

test('/healthz says held, and the scheduler runs no cadence while held', () => {
  const h = holdDir();
  try {
    const deps = heldDeps(h.file);
    mintWorkspace(deps);
    const probe = () => {
      let status = 0;
      let body = '';
      serveHealthz(
        { method: 'GET', resume() {} },
        { writeHead: (s) => (status = s), end: (b) => (body = b ?? '') },
        deps.store,
      );
      return { status, body: JSON.parse(body) };
    };
    assert.deepEqual(probe(), { status: 200, body: { ok: true } });
    writeFileSync(h.file, '');
    assert.deepEqual(probe(), { status: 200, body: { ok: true, held: true } });

    const scheduler = createScheduler(deps, { bankAutoSync: false });
    assert.equal(scheduler.tickOnce(), 0, 'a held tick ran');
    rmSync(h.file);
    assert.equal(scheduler.tickOnce() > 0, true);
    deps.store.close();
  } finally {
    h.done();
  }
});

test('no hold file configured: nothing changes (the default)', () => {
  const deps = freshDeps();
  assert.equal(deps.store.honoursHold(), false);
  assert.equal(deps.store.isHeld(), false);
  mintWorkspace(deps);
  deps.store.close();
});

// The probe `till-server` runs inside the container while the book is held (ops/instance/till-server,
// `api_probe_ok`): a served subject nobody knows, POST /api/delivery_status with an empty body, on the
// real router. It must answer ok:true while held (a read with no workspace), so the held check proves
// the served API is up. `whoami` with `{}` is the probe the critic caught: it needs a workspaceId.
test('the held probe: served delivery_status answers ok:true while held; whoami {} does not', async () => {
  const { createLocalHttpRouter } = await import('../../dist/api/local-http.js');
  const { createServer } = await import('node:http');
  const h = holdDir();
  const deps = heldDeps(h.file);
  mintWorkspace(deps);
  writeFileSync(h.file, '');
  const router = createLocalHttpRouter(deps, { rest: true, servedMode: { enabled: true, headerName: 'till-authenticated-subject' } });
  const http = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
  const call = async (verb) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${verb}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'till-authenticated-subject': 'till-server-check@localhost' },
      body: '{}',
    });
    return res.json();
  };
  try {
    const before = workspaces(deps);
    const probe = await call('delivery_status');
    assert.equal(probe.ok, true, JSON.stringify(probe));
    assert.equal((await call('whoami')).ok, false);
    assert.equal(workspaces(deps), before, 'the probe wrote');
  } finally {
    await router.closeAll();
    await new Promise((resolve) => http.close(resolve));
    deps.store.close();
    h.done();
  }
});
