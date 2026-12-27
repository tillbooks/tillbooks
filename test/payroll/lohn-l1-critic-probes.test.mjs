// Non-author code critic of Lohn slice L1 (`docs/planning/critics/lohn-l1-code-critic.md` on
// `claude/critic-lohn-l1-code`): the probe the critic left as `test.todo`, now a plain test because finding M2 is fixed.
//
// The fix is rulings R-L35 and R-L37: a stored `inhouse` row is history and stays stored and visible (`settings_get`
// and `settings_list` answer it unchanged, restore and copy carry it verbatim), but it is never in force: the engine
// reads the mode only through `effectivePayrollMode`, which answers `handoff` for it while the workspace has no switch
// record of its own (none in L1; L12 creates `payroll_promotions`). Kept from the critic's probe: the reopened
// file-backed book and "a stored inhouse is not in force". INVERTED by R-L37, and why: the critic asserted that
// `settings_get` does NOT answer `inhouse` and does NOT offer it; R-L37 rules that settings answer the STORED value
// unchanged (no new field) so every hand-off output stays byte-identical, so this probe asserts that `settings_get`
// answers `inhouse` (and the value stays offered while it is stored). The census of the one read is in
// `lohn-l1-effective-mode.test.mjs`.
//
// SYNTHETIC BY CONSTRUCTION: the fixture is guard-support.mjs's invented book; nothing here derives from a real book.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { effectivePayrollMode } from '../../dist/core/payroll/mode.js';
import { RECORD, buildHandoffFixture, rest, readGolden, renderHandoffOutputs, differingOutputs } from './guard-support.mjs';

// Finding M2: `payroll.mode = inhouse` was writable on develop and on main (no rule before L1), so a book upgraded
// from the released build may already hold it.
test('critic L1 probe (M2, under R-L35): a book that stored payroll.mode = inhouse under the released build is not in force as inhouse after the upgrade while PAYROLL_INHOUSE_READY is false', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-l1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'book.sqlite');
  const built = buildHandoffFixture({ location: path });
  // The row exactly as the released build's `settings_set` wrote it (develop 9eec60fd6 and main accept `inhouse`).
  built.fx.db
    .prepare(
      `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '"inhouse"', ?, 'studio')
       ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(built.fx.workspaceId, '2026-12-18T09:00:00.000Z');
  built.fx.store.close?.();
  // This build opens the same file (its open path is the upgrade).
  const store = new SqliteStore({ clock: built.fx.clock, location: path });
  try {
    const fx = { ...built.fx, store, db: store.db, deps: { ...built.fx.deps, store } };
    assert.equal(effectivePayrollMode(makeContext(store, { workspaceId: fx.workspaceId })), 'handoff', 'a stored inhouse is not in force before L12');
    const got = rest(fx, 'settings_get', { key: 'payroll.mode' });
    assert.equal(got.body.ok, true, JSON.stringify(got.body));
    // Inverted against the critic's probe by R-L37 (see the header): the stored value is answered unchanged.
    assert.equal(got.body.setting.value, 'inhouse', 'R-L37: the stored row stays and settings answers it unchanged');
    // A write back to inhouse is refused; a move to handoff is allowed and then inhouse is no longer offered.
    assert.equal(rest(fx, 'settings_set', { key: 'payroll.mode', value: 'inhouse', idempotencyKey: 'probe-in' }).body.error, 'payroll_inhouse_not_ready');
    if (!RECORD) assert.deepEqual(differingOutputs(readGolden('handoff-fixture').outputs, renderHandoffOutputs(fx)), []);
    assert.equal(rest(fx, 'settings_set', { key: 'payroll.mode', value: 'handoff', idempotencyKey: 'probe-handoff' }).body.ok, true);
    assert.ok(!rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting.schema.values.includes('inhouse'));
  } finally {
    store.close?.();
  }
});
