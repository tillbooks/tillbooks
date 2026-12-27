// @ts-nocheck
// Lohn L4: no door switches the in-house payroll on. `config_apply`, `settings_reset`, `restore_backup` and `env_copy`
// are run for real on a book under hand-off, on one that stores `inhouse` from an earlier build, and on one that was
// switched (which no engine code does before L12, R-L44: a test helper writes the record). None of the doors makes a
// switch. A restore carries what the source holds: a stored value without a switch record stays without force, and a
// switched book's own record comes along, so its restore is as switched as the book was, never more.
// SYNTHETIC BY CONSTRUCTION: guard-support.mjs's invented book.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { envCopy, envCreate } from '../../dist/core/landscape/index.js';
import { effectivePayrollMode } from '../../dist/core/payroll/mode.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';
import { buildHandoffFixture, checksumDiff, rest, tableChecksums } from './guard-support.mjs';
import { recordPromotion } from './promotions-support.mjs';

const AT = '2026-12-15T09:00:00.000Z';
const stored = (db, ws) => db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.mode'").get(ws)?.value_json ?? null;
const store = (db, ws) => db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', ?, 'studio')").run(ws, AT);
const inForce = (s, ws) => effectivePayrollMode(makeContext(s, { workspaceId: ws }));
/** The three books: untouched, with the value an earlier build stored, and switched for real. */
const BOOKS = {
  'hand-off': { make: () => {}, value: null, mode: 'handoff' },
  'inhouse stored, never switched': { make: (db, ws) => store(db, ws), value: '"inhouse"', mode: 'handoff' },
  switched: { make: (db, ws) => { store(db, ws); recordPromotion(db, ws); }, value: '"inhouse"', mode: 'inhouse' },
};
const pkg = (settings) => ({ format: 'till.config', formatVersion: 1, layers: { settings } });

for (const [name, b] of Object.entries(BOOKS)) {
  const book = () => {
    const { fx } = buildHandoffFixture();
    b.make(fx.db, fx.workspaceId);
    assert.deepEqual([stored(fx.db, fx.workspaceId), inForce(fx.store, fx.workspaceId)], [b.value, b.mode]);
    return fx;
  };

  test(`config_apply never switches it on (${name})`, () => {
    const fx = book();
    const apply = (settings, key) => {
      const { previewSha256 } = rest(fx, 'config_diff', { package: pkg(settings) }).body;
      return rest(fx, 'config_apply', { package: pkg(settings), expectPreviewSha256: previewSha256, idempotencyKey: key }).body;
    };
    const before = tableChecksums(fx.db);
    const direct = apply({ 'payroll.mode': 'inhouse', 'payroll.zero_net': 'refuse' }, 'in');
    if (b.value === null) {
      assert.deepEqual([direct.error, direct.refusals.map((r) => r.code)], ['package_refused', ['payroll_inhouse_not_ready']]);
      assert.deepEqual(checksumDiff(before, tableChecksums(fx.db)), []);
    }
    assert.deepEqual([stored(fx.db, fx.workspaceId), inForce(fx.store, fx.workspaceId)], [b.value, b.mode], 'the package changed nothing of the mode');
    // Off, and then the package that says inhouse: refused, also on a book that held the value before.
    assert.equal(apply({ 'payroll.mode': 'off' }, 'off').ok, true);
    assert.equal(apply({ 'payroll.mode': 'inhouse' }, 'back').error, 'package_refused');
    assert.deepEqual([stored(fx.db, fx.workspaceId), inForce(fx.store, fx.workspaceId)], ['"off"', 'off']);
  });

  test(`settings_reset always lands on hand-off (${name})`, () => {
    const fx = book();
    const reset = rest(fx, 'settings_reset', { key: 'payroll.mode', idempotencyKey: 'reset' }).body;
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.notEqual(stored(fx.db, fx.workspaceId), '"inhouse"');
    assert.equal(inForce(fx.store, fx.workspaceId), 'handoff');
  });

  test(`restore_backup: the new workspace is what the source was, never more (${name})`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-l4-mode-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fx = book();
    const own = { ...fx, deps: { ...fx.deps, backupDir: dir } };
    const backup = rest(own, 'create_backup', { idempotencyKey: 'bk' }).body;
    assert.equal(backup.ok, true, JSON.stringify(backup));
    const restored = rest(own, 'restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'rs' }).body;
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.deepEqual([stored(fx.db, restored.workspaceId), inForce(fx.store, restored.workspaceId)], [b.value, b.mode]);
    const records = fx.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'payroll_promotions'").get().n;
    assert.equal(records, name === 'switched' ? 1 : 0, 'no door creates the switch record');
    assert.equal(inForce(fx.store, fx.workspaceId), b.mode, 'the source keeps its own');
  });

  // The copy of a switched book is L12's: before it a build does not know the record's table and refuses such a file.
  if (name !== 'switched') test(`env_copy: the copy is never switched on (${name})`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-l4-mode-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const deps = withMaskedCopiesOn({
      supportDir: dir, environmentsRoot: join(dir, 'environments'), mainDbPath: join(dir, 'main', 'till.db'), actor: 'owner', now: () => AT, ids: systemIdGen, clock: { now: () => AT },
      seeders: {
        book: (path) => {
          const s = new SqliteStore({ location: path });
          const { workspaceId } = createWorkspace({ store: s, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Kopier Muster GmbH' });
          b.make(s.db, workspaceId);
          s.close();
        },
        minimal: (path) => new SqliteStore({ location: path }).close(),
      },
    });
    assert.equal(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'book', tierRank: 250, confirmed: true }).ok, true);
    for (const sanitize of ['raw', 'pseudonymize']) {
      assert.equal(envCreate(deps, { name: sanitize, policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }).ok, true);
      const copied = envCopy(deps, { source: 'src', target: sanitize, scope: 'instance', sanitize, confirmed: true });
      assert.equal(copied.ok, true, JSON.stringify(copied));
      const s = new SqliteStore({ location: join(dir, 'environments', sanitize, 'till.db') });
      try {
        const ids = s.db.prepare('SELECT id FROM workspace').all().map((r) => r.id);
        assert.deepEqual(ids.map((id) => [stored(s.db, id), inForce(s, id)]), [[b.value, 'handoff']], sanitize);
      } finally {
        s.close();
      }
    }
  });
}
