// K0 fix-apply-key (configuration benchmark): a config_apply key names ONE package. The identical replay answers
// the stored result; a DIFFERENT package under a spent key is refused idempotency_key_conflict and applies
// nothing. The registry's argument record (N01) already refuses the second case for keys it recorded, so the
// engine is tested on its own (a caller below the registry) and through the registry for a key spent before
// that record existed (its row absent), which used to answer the first package's result as if the second had
// been applied.
//
// SYNTHETIC BY CONSTRUCTION: the workspace and every value here are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { configApply } from '../../dist/core/customization/package/package.js';
import { fixture } from '../api/conformance-contract.mjs';

const pkgOf = (layers) => ({ format: 'till.config', formatVersion: 1, layers });
const P1 = pkgOf({ settings: { 'checklists.attention_window_days': 20 } });
const P2 = pkgOf({ settings: { 'checklists.attention_window_days': 25 } });

function world() {
  const fx = fixture();
  const run = (name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
  const windowDays = () => fx.deps.store.db
    .prepare("SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = 'checklists.attention_window_days'")
    .get(fx.workspaceId)?.v;
  const logRows = () => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_apply_log WHERE workspace_id = ?').get(fx.workspaceId).n;
  return { fx, run, ctx, windowDays, logRows };
}

test('engine: the identical replay answers the stored result', () => {
  const { run, ctx, logRows } = world();
  const d1 = run('config_diff', { package: P1 });
  const a1 = configApply(ctx, { package: P1, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k1' });
  assert.equal(a1.ok, true, JSON.stringify(a1));
  assert.equal(a1.applied, 1);
  // Key order inside the package does not make it another package: the digest is canonical.
  const reordered = { layers: P1.layers, formatVersion: 1, format: 'till.config' };
  assert.deepEqual(configApply(ctx, { package: reordered, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k1' }), a1);
  assert.equal(logRows(), 1);
});

test('engine: a different package under a spent key is refused idempotency_key_conflict and applies nothing', () => {
  const { run, ctx, windowDays, logRows } = world();
  const d1 = run('config_diff', { package: P1 });
  assert.equal(configApply(ctx, { package: P1, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k2' }).ok, true);
  const before = windowDays();
  const d2 = run('config_diff', { package: P2 });
  const a2 = configApply(ctx, { package: P2, expectPreviewSha256: d2.previewSha256, idempotencyKey: 'k2' });
  assert.equal(a2.ok, false, JSON.stringify(a2));
  assert.equal(a2.error, 'idempotency_key_conflict');
  assert.deepEqual(a2.fields, ['package']);
  assert.equal(a2.idempotencyKey, 'k2');
  assert.equal(windowDays(), before, 'the second package was not applied');
  assert.equal(logRows(), 1);
  // A malformed package under the spent key is not the applied package either.
  const bad = configApply(ctx, { package: { format: 'till.config' }, expectPreviewSha256: d2.previewSha256, idempotencyKey: 'k2' });
  assert.equal(bad.error, 'idempotency_key_conflict');
  // The original package still replays.
  assert.equal(configApply(ctx, { package: P1, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k2' }).ok, true);
});

test('registry: a key spent before the argument record existed refuses a different package too', () => {
  const { fx, run, windowDays } = world();
  const d1 = run('config_diff', { package: P1 });
  assert.equal(run('config_apply', { package: P1, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k3' }).ok, true);
  // The key's argument record is absent, as for a key spent by a build older than N01.
  fx.deps.store.db.prepare("DELETE FROM idempotency_args WHERE workspace_id = ? AND caller_key = 'k3'").run(fx.workspaceId);
  const before = windowDays();
  const d2 = run('config_diff', { package: P2 });
  const a2 = run('config_apply', { package: P2, expectPreviewSha256: d2.previewSha256, idempotencyKey: 'k3' });
  assert.equal(a2.error, 'idempotency_key_conflict', JSON.stringify(a2));
  assert.equal(windowDays(), before);
  // And the identical replay still answers the stored result.
  const again = run('config_apply', { package: P1, expectPreviewSha256: d1.previewSha256, idempotencyKey: 'k3' });
  assert.equal(again.ok, true);
  assert.equal(again.applied, 1);
});
