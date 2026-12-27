// Lohn slice L1 (US-Q04.22, Q00 row L1 "inhouse cannot be written by any of the three paths"), the third path end to
// end: a configuration package carrying `payroll.mode = inhouse` through `config_diff` and `config_apply` on the REST
// door (critic L1 code M1, lane ruling R-L34). The package is refused as a whole with `payroll_inhouse_not_ready`
// naming the key, and nothing is written: every table checksum of the book is equal before and after, the
// `payroll.mode` row is unchanged, and the other keys the package carries are not written either.
//
// Proven to bite (critic mutant M03): with the rule skipped in the package plan (`planPackage` in
// `dist/core/customization/package/package.js`), the diff shows no refusal and the apply writes `inhouse`; this suite
// turns red.
//
// SYNTHETIC BY CONSTRUCTION: the book is guard-support.mjs's invented fixture.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildHandoffFixture, rest, tableChecksums, checksumDiff } from './guard-support.mjs';

/** A package that a released build could have exported: `inhouse` beside two keys L1 accepts. */
function inhousePackage() {
  return {
    format: 'till.config',
    formatVersion: 1,
    layers: { settings: { 'payroll.mode': 'inhouse', 'payroll.zero_net': 'refuse', 'payroll.rounding': 'one_rappen' } },
  };
}

const modeRow = (fx) =>
  fx.db.prepare("SELECT value_json, updated_at, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.mode'").get(fx.workspaceId) ?? null;
const changeRows = (fx) => fx.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?').get(fx.workspaceId).n;

for (const mode of [undefined, 'off']) {
  test(`L1 gate (R-L34): config_diff shows the refusal of a package carrying inhouse, and config_apply refuses it whole and writes nothing (book ${mode ?? 'handoff by default'})`, () => {
    const { fx } = buildHandoffFixture(mode === undefined ? {} : { mode });
    const before = tableChecksums(fx.db);
    const rowBefore = modeRow(fx);
    const changesBefore = changeRows(fx);

    const diff = rest(fx, 'config_diff', { package: inhousePackage() });
    assert.equal(diff.status, 200, JSON.stringify(diff.body));
    assert.equal(diff.body.ok, true, JSON.stringify(diff.body));
    assert.deepEqual(diff.body.refusals, [{ path: 'settings.payroll.mode', code: 'payroll_inhouse_not_ready', detail: { key: 'payroll.mode' } }]);
    assert.ok(diff.body.items.some((i) => i.path === 'settings.payroll.mode' && i.to === 'inhouse'), 'the diff still lists the item it refuses');
    assert.equal(typeof diff.body.previewSha256, 'string');

    const applied = rest(fx, 'config_apply', { package: inhousePackage(), expectPreviewSha256: diff.body.previewSha256, idempotencyKey: 'l1-pkg-inhouse' });
    assert.equal(applied.body.ok, false, JSON.stringify(applied.body));
    assert.equal(applied.body.error, 'package_refused');
    assert.deepEqual(applied.body.refusals, [{ path: 'settings.payroll.mode', code: 'payroll_inhouse_not_ready', detail: { key: 'payroll.mode' } }]);

    // Nothing written: the mode row, the other two keys, the change log and every table of the book.
    assert.deepEqual(modeRow(fx), rowBefore);
    assert.equal(rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting.value, mode ?? 'handoff');
    assert.equal(rest(fx, 'settings_get', { key: 'payroll.zero_net' }).body.setting.value, 'skip');
    assert.equal(rest(fx, 'settings_get', { key: 'payroll.rounding' }).body.setting.value, 'five_rappen');
    assert.equal(changeRows(fx), changesBefore);
    assert.deepEqual(checksumDiff(before, tableChecksums(fx.db)), [], 'every table checksum is equal');
  });
}

test('L1 gate (R-L34): the same package with handoff instead of inhouse applies, so the refusal is the mode rule and nothing else', () => {
  const { fx } = buildHandoffFixture({ mode: 'off' });
  const pkg = inhousePackage();
  pkg.layers.settings['payroll.mode'] = 'handoff';
  const diff = rest(fx, 'config_diff', { package: pkg });
  assert.deepEqual(diff.body.refusals, [], JSON.stringify(diff.body.refusals));
  const applied = rest(fx, 'config_apply', { package: pkg, expectPreviewSha256: diff.body.previewSha256, idempotencyKey: 'l1-pkg-handoff' });
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body));
  assert.equal(rest(fx, 'settings_get', { key: 'payroll.mode' }).body.setting.value, 'handoff');
  assert.equal(rest(fx, 'settings_get', { key: 'payroll.rounding' }).body.setting.value, 'one_rappen');
});

test('L1 gate (R-L36): a package item equal to a stored inhouse counts as same before the rule is asked, and writes nothing', () => {
  const { fx } = buildHandoffFixture();
  // The row as the released build wrote it (develop accepted inhouse).
  fx.db
    .prepare(`INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '"inhouse"', ?, 'studio')`)
    .run(fx.workspaceId, '2026-12-18T09:00:00.000Z');
  const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { 'payroll.mode': 'inhouse' } } };
  const before = tableChecksums(fx.db);
  const rowBefore = modeRow(fx);
  const diff = rest(fx, 'config_diff', { package: pkg });
  assert.equal(diff.body.ok, true, JSON.stringify(diff.body));
  assert.deepEqual(diff.body.refusals, []);
  assert.deepEqual(diff.body.items, []);
  assert.equal(diff.body.same, 1);
  const applied = rest(fx, 'config_apply', { package: pkg, expectPreviewSha256: diff.body.previewSha256, idempotencyKey: 'l1-pkg-same' });
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body));
  assert.deepEqual(modeRow(fx), rowBefore);
  // Only the replay memory of the call itself moves; no setting, change row or apply log is written.
  const changed = checksumDiff(before, tableChecksums(fx.db));
  assert.deepEqual(changed.filter((t) => !/^idempotency/.test(t)), [], JSON.stringify(changed));
});
