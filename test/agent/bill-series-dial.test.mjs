// @ts-nocheck
/**
 * A17 US-A17.20 and A26: a recurring supplier bill books later with nobody at the screen, so an agent that makes one, or
 * lets a stopped one run on, asks a person. Real MCP seam, real scheduler. SYNTHETIC BY CONSTRUCTION. Fixture clock 2026-07.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { dialCapabilityForCall } from '../../dist/core/agent/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  let n = 0;
  const as = (actor) => (name, input = {}) => {
    const res = getAction(name).run({ ...deps, actor }, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input });
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
    return res;
  };
  const human = as('studio');
  human('vat_seed_defaults');
  human('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const vendorId = human('create_contact', { partyRole: 'vendor', name: 'Vermieterin Beispiel AG' }).contact.id;
  human('settings_set', { key: 'bills.recurring_mode', value: 'post', reason: 'Beispiel' });
  human('settings_set', { key: 'bills.recurring_auto', value: 'on', reason: 'Beispiel' });
  const scheduler = createScheduler(deps, { listWorkspaceIds: () => [workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false });
  const series = { vendorId, title: 'Leasing', amountMinor: 250000, taxCode: 'none', expenseAccountId: accId('6000'), cadence: 'yearly', startDate: '2026-01-01' };
  const all = (sql) => deps.store.db.prepare(sql).all(workspaceId).map((r) => ({ ...r }));
  return {
    deps, workspaceId, human, series,
    /** As the engine's own seat, past the seam: how a series stood in a book before the dial governed it. */
    unasked: as('agent'),
    agent: (name, input = {}) => JSON.parse(callTool(deps, name, { workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }).content[0].text),
    tick: () => scheduler.autopilotTickOnce(workspaceId),
    entries: () => all('SELECT id FROM journal_entry WHERE workspace_id = ?').length,
    bills: () => all('SELECT status FROM vendor_bill WHERE workspace_id = ? ORDER BY rowid').map((b) => b.status),
    rows: () => all('SELECT status, created_by FROM bill_series WHERE workspace_id = ? ORDER BY rowid'),
    outcomes: () => all('SELECT outcome FROM bill_series_period WHERE workspace_id = ? ORDER BY rowid').map((p) => p.outcome),
  };
}

test('making a series is a proposal whatever the settings say; resuming one is, stopping one is not', () => {
  assert.equal(dialCapabilityForCall('create_bill_series', {}), 'post');
  assert.equal(dialCapabilityForCall('pause_bill_series', { billSeriesId: 'x', pause: true }), undefined);
  for (const pause of [false, undefined, null, 'true', 0]) assert.equal(dialCapabilityForCall('pause_bill_series', { billSeriesId: 'x', pause }), 'post', String(pause));
});

test('the agent\'s series waits for a person: no row, no bill, no entry; the approval writes it as that person and it books once', () => {
  const w = world();
  const had = w.entries();
  const asked = w.agent('create_bill_series', w.series);
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  assert.equal(asked.dialCapability, 'post');
  w.tick();
  assert.deepEqual([w.rows(), w.bills(), w.entries() - had], [[], [], 0]);
  w.human('approve_drafted_action', { actionId: asked.actionId });
  assert.deepEqual(w.rows(), [{ status: 'active', created_by: 'studio' }]);
  w.tick();
  w.tick();
  assert.deepEqual([w.bills(), w.outcomes(), w.entries() - had], [['posted'], ['posted'], 1]);
});

test('a stopped series: the agent stops it freely and only proposes that it runs on', () => {
  const w = world();
  const { billSeriesId } = w.human('create_bill_series', w.series);
  assert.equal(w.agent('pause_bill_series', { billSeriesId, pause: true }).billSeries.status, 'paused');
  const asked = w.agent('pause_bill_series', { billSeriesId, pause: false });
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  w.tick();
  assert.deepEqual([w.rows()[0].status, w.bills()], ['paused', []]);
  w.human('approve_drafted_action', { actionId: asked.actionId });
  assert.equal(w.rows()[0].status, 'active');
});

test('a series an agent made earlier with nobody asked makes drafts, by the scheduler, by a person\'s run and by a decision', () => {
  const w = world();
  const had = w.entries();
  const { billSeriesId } = w.unasked('create_bill_series', { ...w.series, startDate: '2025-01-01' });
  w.human('settings_set', { key: 'bills.recurring_backlog_limit', value: 1, reason: 'Beispiel' });
  w.tick();
  assert.deepEqual([w.bills(), w.outcomes(), w.entries() - had], [['draft'], ['drafted'], 0], 'the period says what happened; the older one waits');
  w.human('resolve_bill_series_missed', { billSeriesId, decision: 'draft' });
  assert.deepEqual([w.bills(), w.outcomes(), w.entries() - had], [['draft', 'draft'], ['drafted', 'drafted'], 0]);
  w.unasked('create_bill_series', { ...w.series, title: 'Miete' });
  w.human('run_due_bill_series');
  assert.deepEqual([w.bills(), w.entries() - had], [['draft', 'draft', 'draft'], 0]);
  w.human('create_bill_series', { ...w.series, title: 'Versicherung' });
  w.tick();
  assert.deepEqual([w.bills(), w.entries() - had], [['draft', 'draft', 'draft', 'posted'], 1], 'a person\'s series beside them books');
});

test('where a person lets the agent post by itself, its series books by itself too, until that is taken back', () => {
  const w = world();
  w.human('set_agent_dial', { capability: 'post', level: 'auto' });
  const had = w.entries();
  assert.equal(w.agent('create_bill_series', w.series).drafted, undefined);
  w.tick();
  assert.deepEqual([w.bills(), w.entries() - had], [['posted'], 1]);
  w.agent('create_bill_series', { ...w.series, title: 'Miete' });
  w.human('set_agent_dial', { capability: 'post', level: 'ask' });
  w.tick();
  assert.deepEqual([w.bills(), w.outcomes(), w.entries() - had], [['posted', 'draft'], ['posted', 'drafted'], 1]);
});

test('a merge that moves a running series to another supplier asks under post too; one without does not', () => {
  const w = world();
  const other = w.human('create_contact', { partyRole: 'vendor', name: 'Vermieterin Muster AG' }).contact.id;
  const plain = w.human('create_contact', { partyRole: 'vendor', name: 'Lieferantin Muster AG' }).contact.id;
  w.human('create_bill_series', w.series);
  w.human('set_agent_dial', { capability: 'erase', level: 'auto' });
  const moved = w.agent('contacts_merge', { sourceId: w.series.vendorId, targetId: other });
  assert.deepEqual([moved.drafted, moved.dialCapability], [true, 'post'], JSON.stringify(moved));
  const free = w.agent('contacts_merge', { sourceId: plain, targetId: other });
  assert.equal(free.drafted, undefined, JSON.stringify(free));
});

test('a person lets an earlier agent series run on under their own name by pausing and resuming it; the agent cannot', () => {
  const w = world();
  w.human('set_agent_dial', { capability: 'post', level: 'auto' });
  const { billSeriesId } = w.agent('create_bill_series', { ...w.series, cadence: 'monthly', startDate: '2026-07-01' });
  w.agent('pause_bill_series', { billSeriesId, pause: true });
  w.agent('pause_bill_series', { billSeriesId, pause: false });
  w.human('set_agent_dial', { capability: 'post', level: 'ask' });
  w.tick();
  assert.deepEqual(w.bills(), ['draft'], 'the agent resumed it under an auto taken back since');
  w.human('pause_bill_series', { billSeriesId, pause: true });
  w.human('pause_bill_series', { billSeriesId, pause: false });
  w.human('settings_set', { key: 'bills.recurring_lead_days', value: 20, reason: 'Beispiel' });
  w.tick();
  assert.deepEqual([w.bills(), w.outcomes()], [['draft', 'posted'], ['drafted', 'posted']]);
});
