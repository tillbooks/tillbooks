// @ts-nocheck
/**
 * D234 W1, B04 US-B04.13 (row ret-auto) and US-B04.14 (row ret-runlog): due Mandat periods draft by themselves
 * under `retainers.auto_generate` = `draft` (the scheduler step, as the owner seat), once over any number of
 * ticks; `off` drafts nothing; an upgraded book with an active Mandat reads `off` (generation 25); 30 missed
 * periods draft 24, then 6 (the catch-up cap); a failed period stays on the run log until it drafts.
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createScheduler } from '../../dist/api/scheduler.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { getSetting, settingsSet } from '../../dist/core/settings/settings.js';
import { w0World, mandat, approvedEntry, invoiceCount } from './w0-support.mjs';

const tick = (w) => {
  const deps = { store: w.store, clock: { now: () => w.state.t }, ids: w.ids };
  const scheduler = createScheduler(deps, {
    listWorkspaceIds: () => [w.workspaceId],
    runDue: () => undefined,
    bankAutoSync: false,
    ruleMiner: false,
    belegeingang: false,
    autobook: false,
    dauerbuchungen: false,
    recurringInvoices: false,
    settlementPull: false,
  });
  scheduler.autopilotTickOnce(w.workspaceId);
};

const feeDraws = (w, id) =>
  w.store.db.prepare("SELECT period_key FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee' ORDER BY period_key").all(w.workspaceId, id).map((r) => r.period_key);

test('with draft (the default for a new book) a closed period drafts once over two ticks', () => {
  const w = w0World({ tag: 'ss1' });
  assert.equal(getSetting(w.ctx, 'retainers.auto_generate'), 'draft');
  const id = mandat(w);
  approvedEntry(w, 90, '2026-06-10');
  tick(w);
  tick(w);
  assert.deepEqual(feeDraws(w, id), ['2026-06'], 'June once, July still runs');
  assert.equal(invoiceCount(w), 1);
  const doc = w.store.db.prepare("SELECT status FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.workspaceId);
  assert.equal(doc.status, 'draft', 'drafted, never issued');
});

test('off drafts nothing by itself', () => {
  const w = w0World({ tag: 'ss2' });
  mandat(w);
  const set = settingsSet(w.ctx, { key: 'retainers.auto_generate', value: 'off', idempotencyKey: 'ss2-off' });
  assert.equal(set.ok, true, JSON.stringify(set));
  tick(w);
  assert.equal(invoiceCount(w), 0);
});

test('an upgraded book with an active Mandat reads off (generation 25); a book without one follows draft', () => {
  const migration = DATA_MIGRATIONS.find((m) => m.generation === 25);
  assert.ok(migration, 'generation 25 exists');
  const withMandat = w0World({ tag: 'ss3a' });
  mandat(withMandat);
  migration.apply(withMandat.store.db);
  assert.equal(getSetting(withMandat.ctx, 'retainers.auto_generate'), 'off');
  const history = withMandat.store.db.prepare("SELECT actor, new_value_json FROM workspace_setting_change WHERE workspace_id = ? AND key = 'retainers.auto_generate'").all(withMandat.workspaceId);
  assert.deepEqual(history, [{ actor: 'system', new_value_json: '"off"' }]);
  tick(withMandat);
  assert.equal(invoiceCount(withMandat), 0, 'no backlog of drafts after the upgrade');
  migration.apply(withMandat.store.db); // a second run writes nothing twice
  assert.equal(withMandat.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = 'retainers.auto_generate'").get(withMandat.workspaceId).n, 1);

  const without = w0World({ tag: 'ss3b' });
  migration.apply(without.store.db);
  assert.equal(getSetting(without.ctx, 'retainers.auto_generate'), 'draft');
});

test('30 missed periods draft 24, then 6, then nothing (the catch-up cap)', () => {
  const w = w0World({ tag: 'ss4' });
  const id = mandat(w, { startsOn: '2024-01-01' });
  const first = w.call('retainer_run_due', {});
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.generated.length, 24);
  const second = w.call('retainer_run_due', {});
  assert.equal(second.generated.length, 6);
  const third = w.call('retainer_run_due', {});
  assert.equal(third.generated.length, 0);
  assert.equal(feeDraws(w, id).length, 30, '2024-01 to 2026-06, each once');
  assert.equal(new Set(feeDraws(w, id)).size, 30);
});

test('a failed period stays on the run log until it drafts, and never stops another Mandat', () => {
  const w = w0World({ tag: 'ss5' });
  const broken = mandat(w);
  const fine = mandat(w);
  // A Mandat row from before W0 carries no VAT code in a registered book: its period is refused.
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(broken);
  const run = w.call('retainer_run_due', {});
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.deepEqual(run.failed.map((f) => [f.retainerId, f.periodKey, f.error]), [[broken, '2026-06', 'invalid_input']]);
  assert.deepEqual(run.generated.map((g) => g.retainerId), [fine], 'the other Mandat still drafts');
  let list = w.call('retainer_list', {});
  assert.deepEqual(list.failedRuns.map((f) => [f.retainerId, f.periodKey]), [[broken, '2026-06']]);
  assert.equal(list.retainers.find((r) => r.id === broken).lastRun.outcome, 'failed');
  // Retried next run, still failing: one row, not two.
  w.call('retainer_run_due', {});
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM retainer_run WHERE workspace_id = ? AND retainer_id = ?').get(w.workspaceId, broken).n, 1);
  // Solved: the code is set (the pending guard asks for the reason), and the next run settles the row.
  const fixed = w.call('retainer_update', { retainerId: broken, patch: { taxCode: 'UST81' }, applyToPending: true, reason: 'MWST-Code nachgetragen', idempotencyKey: 'ss5-fix' });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  const again = w.call('retainer_run_due', {});
  assert.deepEqual(again.generated.map((g) => g.retainerId), [broken]);
  list = w.call('retainer_list', {});
  assert.deepEqual(list.failedRuns, []);
  assert.equal(list.retainers.find((r) => r.id === broken).lastRun.outcome, 'drafted');
});

test('a period billed by hand settles its failed run row too', () => {
  const w = w0World({ tag: 'ss6' });
  const id = mandat(w);
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(id);
  w.call('retainer_run_due', {});
  w.store.db.prepare("UPDATE retainer SET tax_code = 'UST81' WHERE id = ?").run(id);
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ss6-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.deepEqual(w.call('retainer_list', {}).failedRuns, []);
});
