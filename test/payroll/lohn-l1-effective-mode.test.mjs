// Lohn slice L1, ruling R-L35 (critic L1 code M2): develop and main documented `payroll.mode = inhouse` as "being
// built; until then as handoff" and accepted it, so a book may already store it. That row stays stored (restore and
// copy carry history verbatim, `settings_list` keeps showing it), but the engine reads the mode ONLY through
// `effectivePayrollMode` (`src/core/payroll/mode.ts`): `off` when stored `off`, else `handoff` while no completed switch
// exists. In L1 there is no switch record at all, so a stored `inhouse` always reads `handoff`; slice L12 makes
// `inhouse` effective only through its own completed switch record, never from a stored value.
//
//  - the accessor: default, `off`, and a stored `inhouse` written directly into `workspace_setting`;
//  - (the critic's probe, a file-backed book reopened by this build, is `lohn-l1-critic-probes.test.mjs`);
//  - `settings_set` may move a stored `inhouse` to `off` or `handoff`, never back to `inhouse`;
//  - `restore_backup` and `env_copy` keep the row verbatim and the copy still reads `handoff`;
//  - the hand-off goldens are unchanged on a book that stores `inhouse`;
//  - the census: `payroll.mode` is read under `src/` only by `mode.ts` (its definition files excepted), proven to bite.
//
// SYNTHETIC BY CONSTRUCTION: guard-support.mjs's invented book, and invented workspaces for the copy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { envCreate, envCopy } from '../../dist/core/landscape/index.js';
import { effectivePayrollMode } from '../../dist/core/payroll/mode.js';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';
import { recordPromotion } from './promotions-support.mjs';
import {
  RECORD,
  buildHandoffFixture,
  rest,
  readGolden,
  renderHandoffOutputs,
  referenceChecks,
  differingOutputs,
  readSources,
  modeReadCensus,
  MODE_KEY_FILES,
  MODE_KEY_SITES,
} from './guard-support.mjs';

const STORED_AT = '2026-12-18T09:00:00.000Z';

/** The row exactly as the released build's `settings_set` wrote it (develop 9eec60fd6 and main accept `inhouse`). */
function storeInhouseRow(db, workspaceId) {
  db.prepare(
    `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '"inhouse"', ?, 'studio')
     ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(workspaceId, STORED_AT);
}

const modeRow = (db, workspaceId) =>
  db.prepare("SELECT value_json, updated_at, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.mode'").get(workspaceId) ?? null;

const ctxOf = (store, workspaceId) => makeContext(store, { workspaceId });

test('R-L35: effectivePayrollMode reads handoff by default, off when stored off, and handoff for a stored inhouse', () => {
  const { fx } = buildHandoffFixture();
  const ctx = ctxOf(fx.store, fx.workspaceId);
  assert.equal(effectivePayrollMode(ctx), 'handoff');
  assert.equal(rest(fx, 'settings_set', { key: 'payroll.mode', value: 'off', idempotencyKey: 'eff-off' }).body.ok, true);
  assert.equal(effectivePayrollMode(ctx), 'off');
  storeInhouseRow(fx.db, fx.workspaceId);
  assert.equal(effectivePayrollMode(ctx), 'handoff', 'a stored inhouse is never in force in L1 (no completed switch exists)');
  // The row stays stored and settings_list keeps showing it, with the value it holds offered so the Select can show it.
  const view = rest(fx, 'settings_list', {}).body.settings.find((s) => s.key === 'payroll.mode');
  assert.equal(view.value, 'inhouse');
  assert.ok(view.schema.values.includes('inhouse'));
});

test('R-L37, R-L41: with no payroll_promotions table (L1 creates none) a stored inhouse reads handoff; no engine code creates it', () => {
  const { fx } = buildHandoffFixture();
  storeInhouseRow(fx.db, fx.workspaceId);
  assert.equal(fx.db.prepare("SELECT name FROM sqlite_master WHERE name = 'payroll_promotions'").get(), undefined, 'L1 creates no switch table');
  assert.equal(effectivePayrollMode(ctxOf(fx.store, fx.workspaceId)), 'handoff', 'a missing table reads as no switch');
  // R-L44: the DDL is named under src/ only where it is defined; no engine path executes it in L1.
  assert.deepEqual(readSources().filter((x) => /PAYROLL_PROMOTIONS_DDL|CREATE TABLE[^`'"]*payroll_promotions/i.test(x.text)).map((x) => x.path), ['src/core/payroll/mode.ts']);
});

test('R-L37, R-L44: a stored inhouse is in force only with the workspace\'s own newest switch record to_inhouse', () => {
  const { fx } = buildHandoffFixture();
  const ctx = ctxOf(fx.store, fx.workspaceId);
  storeInhouseRow(fx.db, fx.workspaceId);
  assert.equal(effectivePayrollMode(ctx), 'handoff', 'missing table: no switch');
  // Another workspace's record is not this one's (§H-TENANT).
  const other = rest(fx, 'create_workspace', { name: 'Andere Muster AG', idempotencyKey: 'eff-other-ws' }).body.workspaceId;
  recordPromotion(fx.db, other, { createdAt: '2026-12-19T09:00:00.000Z' });
  assert.equal(effectivePayrollMode(ctx), 'handoff', "another workspace's switch");
  recordPromotion(fx.db, fx.workspaceId, { direction: 'to_inhouse', createdAt: '2026-12-19T10:00:00.000Z' });
  assert.equal(effectivePayrollMode(ctx), 'inhouse', 'stored inhouse and its own to_inhouse record');
  recordPromotion(fx.db, fx.workspaceId, { direction: 'to_handoff', createdAt: '2026-12-19T11:00:00.000Z' });
  assert.equal(effectivePayrollMode(ctx), 'handoff', 'a newer to_handoff ends it');
  // Newest by created_at, then rowid: an older to_inhouse written later does not win; the same instant goes by rowid.
  recordPromotion(fx.db, fx.workspaceId, { direction: 'to_inhouse', createdAt: '2026-12-19T09:30:00.000Z' });
  assert.equal(effectivePayrollMode(ctx), 'handoff', 'created_at decides before rowid');
  // The later row's id sorts FIRST (critic r2 N3): an accessor that breaks the tie by `id DESC` reads the to_handoff
  // row and fails here; R-L45 a orders by rowid, never by id.
  recordPromotion(fx.db, fx.workspaceId, { direction: 'to_inhouse', createdAt: '2026-12-19T11:00:00.000Z', id: 'pp_a' });
  assert.equal(effectivePayrollMode(ctx), 'inhouse', 'same instant: the later rowid, whatever its id');
  // The record is not the mode: a stored handoff or off with a to_inhouse record reads as stored.
  fx.db.prepare(`UPDATE workspace_setting SET value_json = '"handoff"' WHERE workspace_id = ? AND key = 'payroll.mode'`).run(fx.workspaceId);
  assert.equal(effectivePayrollMode(ctx), 'handoff');
  fx.db.prepare(`UPDATE workspace_setting SET value_json = '"off"' WHERE workspace_id = ? AND key = 'payroll.mode'`).run(fx.workspaceId);
  assert.equal(effectivePayrollMode(ctx), 'off');
});

test('R-L37: settings_get and settings_list answer a stored inhouse unchanged, with no new field', () => {
  const { fx } = buildHandoffFixture();
  const plain = rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting;
  storeInhouseRow(fx.db, fx.workspaceId);
  const held = rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting;
  assert.equal(held.value, 'inhouse');
  assert.deepEqual(Object.keys(held).sort(), Object.keys(plain).sort(), 'the same fields as for any stored value');
});

test('R-L35: settings_set moves a stored inhouse to off or handoff, never back to inhouse', () => {
  const { fx } = buildHandoffFixture();
  storeInhouseRow(fx.db, fx.workspaceId);
  const ctx = ctxOf(fx.store, fx.workspaceId);
  const again = rest(fx, 'settings_set', { key: 'payroll.mode', value: 'inhouse', idempotencyKey: 'eff-in-again' });
  assert.equal(again.body.error, 'payroll_inhouse_not_ready');
  assert.equal(rest(fx, 'settings_set', { key: 'payroll.mode', value: 'off', idempotencyKey: 'eff-to-off' }).body.ok, true);
  assert.equal(effectivePayrollMode(ctx), 'off');
  assert.equal(rest(fx, 'settings_set', { key: 'payroll.mode', value: 'handoff', idempotencyKey: 'eff-to-handoff' }).body.ok, true);
  assert.equal(effectivePayrollMode(ctx), 'handoff');
  const back = rest(fx, 'settings_set', { key: 'payroll.mode', value: 'inhouse', idempotencyKey: 'eff-back' });
  assert.equal(back.body.error, 'payroll_inhouse_not_ready');
  // Once moved away, inhouse is no longer offered.
  assert.ok(!rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting.schema.values.includes('inhouse'));
});

test('R-L35: the hand-off goldens are unchanged on a book that stores inhouse (outputs and reference checks)', () => {
  const { fx } = buildHandoffFixture();
  storeInhouseRow(fx.db, fx.workspaceId);
  if (RECORD) return;
  const golden = readGolden('handoff-fixture');
  assert.deepEqual(differingOutputs(golden.outputs, renderHandoffOutputs(fx)), []);
  assert.deepEqual(differingOutputs(golden.references, referenceChecks(fx)), []);
});

test('R-L35: restore_backup carries a stored inhouse verbatim into the new workspace, which still reads handoff', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-l1-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fx } = buildHandoffFixture();
  storeInhouseRow(fx.db, fx.workspaceId);
  const deps = { ...fx.deps, backupDir: dir };
  const call = (verb, input) => rest({ ...fx, deps }, verb, input).body;
  const backup = call('create_backup', { idempotencyKey: 'eff-bk' });
  assert.equal(backup.ok, true, JSON.stringify(backup));
  const restored = call('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Wächter Kopie', confirmed: true, idempotencyKey: 'eff-rs' });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.notEqual(restored.workspaceId, fx.workspaceId);
  assert.equal(modeRow(fx.db, restored.workspaceId)?.value_json, '"inhouse"', 'restore carries the stored row verbatim');
  assert.equal(effectivePayrollMode(ctxOf(fx.store, restored.workspaceId)), 'handoff');
  assert.equal(effectivePayrollMode(ctxOf(fx.store, fx.workspaceId)), 'handoff');
});

test('R-L35: env_copy (raw, instance) carries a stored inhouse verbatim into the copy, which still reads handoff', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-l1-copy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = '2026-12-15T09:00:00.000Z';
  const seeders = {
    inhouse: (p) => {
      const store = new SqliteStore({ location: p });
      const made = createWorkspace({ store, clock: { now: () => at }, ids: systemIdGen, actor: 'seed' }, { name: 'Kopier Muster GmbH' });
      if (!made.ok) throw new Error('seed: createWorkspace failed');
      storeInhouseRow(store.db, made.workspaceId);
      store.close();
    },
    minimal: (p) => new SqliteStore({ location: p }).close(),
  };
  const deps = withMaskedCopiesOn({
    supportDir: dir,
    environmentsRoot: join(dir, 'environments'),
    mainDbPath: join(dir, 'main', 'till.db'),
    actor: 'owner',
    now: () => at,
    seeders,
    ids: systemIdGen,
    clock: { now: () => at },
  });
  assert.equal(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'inhouse', tierRank: 250, confirmed: true }).ok, true);
  assert.equal(envCreate(deps, { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }).ok, true);
  const copied = envCopy(deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true });
  assert.equal(copied.ok, true, JSON.stringify(copied));
  const store = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db') });
  try {
    const rows = store.db.prepare("SELECT workspace_id, value_json FROM workspace_setting WHERE key = 'payroll.mode'").all();
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].value_json, '"inhouse"', 'the copy carries the stored row verbatim');
    assert.equal(effectivePayrollMode(ctxOf(store, rows[0].workspace_id)), 'handoff');
  } finally {
    store.close();
  }
});

// --- The census: one read of payroll.mode under src/ -----------------------------------------------------------------

test('R-L35 census: payroll.mode is read under src/ only by mode.ts (its registry, presentation and rule binding excepted)', () => {
  assert.deepEqual(modeReadCensus(readSources()), []);
  assert.deepEqual(Object.keys(MODE_KEY_FILES).sort(), [
    'src/core/payroll/mode.ts', 'src/core/settings/presentation.ts', 'src/core/settings/registry.ts', 'src/core/settings/settings.ts',
  ]);
});

test('R-L35 census bites: a read of payroll.mode outside mode.ts is red in any read shape; mode.ts and the definitions are green', () => {
  const src = (path, text) => ({ path, text });
  const red = [
    src('src/core/payroll/payout.ts', "if (getSetting(ctx, 'payroll.mode') === 'inhouse') return live();"),
    src('src/core/payroll/inhouse/compute.ts', "const m = settingInForce(ctx, 'payroll.mode').value;"),
    src('src/api/payroll-inhouse-actions.ts', 'const K = `payroll.mode`;\nconst m = getSetting(ctx, K);'),
    src('src/core/reports/r.ts', "db.prepare(\"SELECT value_json FROM workspace_setting WHERE key = 'payroll.mode'\").get();"),
    src('src/core/payroll/x.ts', "const m = getSetting(ctx, 'payroll.' + 'mode');"),
    src('src/core/payroll/x.ts', "const m = getSetting(ctx, ['payroll', 'mode'].join('.'));"),
  ];
  for (const m of red) assert.ok(modeReadCensus([m]).length >= 1, m.text);
  const green = [
    src('src/core/payroll/mode.ts', "const stored = getSetting(ctx, 'payroll.mode');"),
    src('src/core/settings/registry.ts', "{ key: 'payroll.mode' }"),
    src('src/core/payroll/payout.ts', "// the mode is read through effectivePayrollMode, never `payroll.mode` directly\nconst m = effectivePayrollMode(ctx);"),
  ];
  for (const m of green) assert.deepEqual(modeReadCensus([m]), [], m.text);
});

test('R-L35 census (critic r2 N2): settings.ts is excepted site by site, not as a whole file', () => {
  const path = 'src/core/settings/settings.ts';
  assert.deepEqual(MODE_KEY_SITES[path], { offeredSchema: 1, SETTING_RULES: 1 });
  const real = readSources().find((s) => s.path === path);
  assert.ok(real, path);
  assert.deepEqual(modeReadCensus([real]), [], 'the pinned sites are exactly the ones in the file');
  const added = [
    "\nexport function payrollIsInhouse(ctx) {\n  return getSetting(ctx, 'payroll.mode') === 'inhouse';\n}\n",
    "\nconst MODE_KEY = 'payroll.mode';\n",
  ];
  for (const extra of added) assert.equal(modeReadCensus([{ path, text: real.text + extra }]).length, 1, extra);
  // A second site inside a pinned declaration is beyond its count.
  const doubled = real.text.replace("if (def.key !== 'payroll.mode'", "if (def.key === 'payroll.mode' && getSetting(ctx, 'payroll.mode')) {}\n  if (def.key !== 'payroll.mode'");
  assert.notEqual(doubled, real.text);
  assert.ok(modeReadCensus([{ path, text: doubled }]).length >= 1, 'a second read inside offeredSchema');
});
