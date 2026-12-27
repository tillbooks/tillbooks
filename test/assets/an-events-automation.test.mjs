/**
 * D241 area 11 Anlagen, the four N3/AN1/AN2 rows built on the automation and access seams:
 *  - an-api-events (US-H09.14): a rule reacts when an asset is bought, charged, sold or its warranty ends;
 *  - an-mnt-warranty (US-H08.7): the reminder before a warranty ends (`assets.warranty_reminder_days`, 0 = off);
 *  - an-perm-setup (US-H00.12): categories and methods need `assets.setup` under `assets.setup_right` (off);
 *  - an-run-auto (US-H04.12, a14): the run of the last ended period is PREPARED as a draft under
 *    `assets.auto_run` (off), and nothing is posted.
 *
 * Everything goes through the shared registry, the door both adapters use, so the G01 emit hook, the A24
 * gate and the idempotency memo are the real ones. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTOMATION_EVENT_IDS, automationEventDef } from '../../dist/core/automation/events.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/index.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { makeContext } from '../../dist/core/context.js';
import { endedPeriods } from '../../dist/core/assets/autoRun.js';
import { call, count, defineRule, runRows, workspace, workspaceWhereActorHolds, OWN_RULES } from '../automation/support.mjs';

/** A category plus an ACTIVE asset bought on 10.02.2026 for CHF 12'000.00 over 12 months. */
function activeAsset(deps, workspaceId, accId, seed, extra = {}) {
  const cat = call(deps, 'asset_category_create', {
    workspaceId,
    code: `EV-${seed}`,
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 12,
    glAssetAccountId: accId('1500'),
    glAccumDeprAccountId: accId('1510'),
    glDeprExpenseAccountId: accId('6800'),
    idempotencyKey: `${seed}-cat`,
  });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  const created = call(deps, 'asset_create', {
    workspaceId,
    categoryId: cat.category.id,
    name: `Erfundene Fräse ${seed}`,
    acquisitionDate: '2026-02-10',
    acquisitionCostRappen: 1_200_000,
    idempotencyKey: `${seed}-asset`,
    ...extra,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.asset.id;
}

function acquire(deps, workspaceId, accId, assetId, key) {
  return call(deps, 'asset_acquire', {
    workspaceId,
    assetId,
    date: '2026-02-10',
    acquisitionCostRappen: 1_200_000,
    creditAccountId: accId('1020'),
    idempotencyKey: key,
  });
}

function setSetting(deps, workspaceId, key, value) {
  const r = call(deps, 'settings_set', { workspaceId, key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${String(value)}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** A rule on `event` whose action creates a task naming the occurrence's entity. */
function taskRule(deps, workspaceId, event, title) {
  return defineRule(
    deps,
    workspaceId,
    { name: `Auf ${event}`, event, tool: 'tasks_create', template: { title, assigneeUserId: 'studio' } },
    `rule-${event}`,
  );
}

const tasksTitled = (deps, workspaceId) =>
  deps.store.db.prepare('SELECT title FROM task WHERE workspace_id = ? ORDER BY created_at, id').all(workspaceId).map((r) => r.title);

// --- an-api-events ---------------------------------------------------------------------------------

test('an-api-events: the four asset events are registered with their emitting verb and a resolvable path', () => {
  for (const id of ['asset.acquired', 'asset_depreciation_run.posted', 'asset.disposed', 'asset.warranty_due']) {
    assert.ok(AUTOMATION_EVENT_IDS.includes(id), `${id} is registered`);
  }
  assert.deepEqual(
    ['asset.acquired', 'asset_depreciation_run.posted', 'asset.disposed', 'asset.warranty_due'].map((e) => {
      const d = automationEventDef(e);
      return [d.emittedBy, d.entityIdPath, d.entityKind ?? null];
    }),
    [
      ['asset_acquire', 'input.assetId', 'asset'],
      ['asset_depreciation_run_post', 'result.postedRunId', null],
      ['asset_dispose', 'input.assetId', 'asset'],
      ['', '', 'asset'],
    ],
  );
});

test('an-api-events: a rule fires once each when an asset is acquired, its run posted and it is disposed; a replay fires nothing', () => {
  const { deps, workspaceId, accId } = workspace('an-ev');
  taskRule(deps, workspaceId, 'asset.acquired', 'Gekauft {{input.assetId}} Buchung {{result.journalEntry.id}}');
  taskRule(deps, workspaceId, 'asset_depreciation_run.posted', 'Lauf {{result.run.period}} gebucht {{result.journalEntryId}}');
  taskRule(deps, workspaceId, 'asset.disposed', 'Abgang {{input.assetId}} Buchung {{result.journalEntry.id}}');

  const assetId = activeAsset(deps, workspaceId, accId, 'ev');
  const acq = acquire(deps, workspaceId, accId, assetId, 'ev-acq');
  assert.equal(acq.ok, true, JSON.stringify(acq));
  // The replay of the same key answers the memo and is the same occurrence: nothing fires twice.
  assert.equal(acquire(deps, workspaceId, accId, assetId, 'ev-acq').ok, true);
  // A second acquisition under a new key is refused, and a refusal emits nothing.
  assert.equal(acquire(deps, workspaceId, accId, assetId, 'ev-acq-2').error, 'already_acquired');

  const draft = call(deps, 'asset_depreciation_run_create', { workspaceId, period: '2026-03', idempotencyKey: 'ev-run' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const posted = call(deps, 'asset_depreciation_run_post', { workspaceId, runId: draft.run.id, idempotencyKey: 'ev-post' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.equal(posted.postedRunId, draft.run.id);
  assert.equal(call(deps, 'asset_depreciation_run_post', { workspaceId, runId: draft.run.id, idempotencyKey: 'ev-post' }).ok, true);
  // A re-post of the posted run under a NEW key answers ok without postedRunId: no second occurrence.
  const repost = call(deps, 'asset_depreciation_run_post', { workspaceId, runId: draft.run.id, idempotencyKey: 'ev-post-2' });
  assert.equal(repost.ok, true);
  assert.equal(repost.postedRunId, undefined);

  const disposed = call(deps, 'asset_dispose', {
    workspaceId,
    assetId,
    disposalDate: '2026-07-16',
    proceedsRappen: 0,
    gainLossAccountId: accId('6900'),
    reason: 'Verschrottet',
    idempotencyKey: 'ev-disp',
  });
  assert.equal(disposed.ok, true, JSON.stringify(disposed));
  assert.equal(call(deps, 'asset_dispose', { workspaceId, assetId, disposalDate: '2026-07-16', proceedsRappen: 0, gainLossAccountId: accId('6900'), reason: 'Verschrottet', idempotencyKey: 'ev-disp' }).ok, true);

  assert.deepEqual(tasksTitled(deps, workspaceId), [
    `Gekauft ${assetId} Buchung ${acq.journalEntry.id}`,
    `Lauf 2026-03 gebucht ${posted.journalEntryId}`,
    `Abgang ${assetId} Buchung ${disposed.journalEntry.id}`,
  ]);
  const runs = runRows(deps, workspaceId);
  assert.deepEqual(runs.map((r) => [r.trigger_event, r.status]), [
    ['asset.acquired', 'ok'],
    ['asset_depreciation_run.posted', 'ok'],
    ['asset.disposed', 'ok'],
  ]);
  assert.ok(runs[0].event_ref.startsWith(`asset.acquired:${assetId}:`), runs[0].event_ref);
  assert.equal(count(deps, `SELECT count(*) AS n FROM automation_rule WHERE workspace_id = ? AND ${OWN_RULES}`, workspaceId), 3);
});

test('an-api-events: a bill line taken over as an asset is an asset.acquired occurrence too, once', () => {
  const { deps, workspaceId, accId } = workspace('an-evb');
  taskRule(deps, workspaceId, 'asset.acquired', 'Aus Rechnung {{input.assetId}} Buchung {{result.journalEntry.id}}');
  const vendor = call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', kind: 'company', name: 'Erfundene Werkzeug GmbH', idempotencyKey: 'evb-v' });
  assert.equal(vendor.ok, true, JSON.stringify(vendor));
  const bill = call(deps, 'create_vendor_bill', {
    workspaceId,
    vendorId: vendor.contact.id,
    billDate: '2026-04-01',
    vendorReference: 'SYN-EV-1',
    amountMinor: 600_000,
    amountIsGross: false,
    expenseAccountId: accId('1500'),
    idempotencyKey: 'evb-b',
  });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  assert.equal(call(deps, 'post_vendor_bill', { workspaceId, vendorBillId: bill.vendorBillId, idempotencyKey: 'evb-bp' }).ok, true);
  const cat = call(deps, 'asset_category_create', {
    workspaceId,
    code: 'EV-BILL',
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 60,
    glAssetAccountId: accId('1500'),
    glAccumDeprAccountId: accId('1510'),
    glDeprExpenseAccountId: accId('6800'),
    idempotencyKey: 'evb-cat',
  });
  const input = { workspaceId, billId: bill.vendorBillId, categoryId: cat.category.id, name: 'Erfundenes Bohrwerk', idempotencyKey: 'evb-cap' };
  const cap = call(deps, 'asset_capitalise_from_bill', input);
  assert.equal(cap.ok, true, JSON.stringify(cap));
  assert.equal(call(deps, 'asset_capitalise_from_bill', input).ok, true);
  assert.deepEqual(tasksTitled(deps, workspaceId), [`Aus Rechnung ${cap.asset.id} Buchung ${cap.entryId}`]);
});

// --- an-mnt-warranty ------------------------------------------------------------------------------

test('an-mnt-warranty: off by default, nothing is listed, shown or fired', () => {
  const { deps, workspaceId, accId } = workspace('an-w0');
  taskRule(deps, workspaceId, 'asset.warranty_due', 'Garantie {{asset.number}}');
  const id = activeAsset(deps, workspaceId, accId, 'w0', { warrantyUntil: '2026-08-10' });
  assert.equal(acquire(deps, workspaceId, accId, id, 'w0-acq').ok, true);
  const list = call(deps, 'asset_warranty_due_list', { workspaceId });
  assert.deepEqual([list.ok, list.reminderDays, list.total], [true, 0, 0]);
  const tick = call(deps, 'run_due_automations', { workspaceId });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  assert.equal(tick.fired, 0);
  const pend = call(deps, 'attention_list', { workspaceId });
  assert.equal(pend.ok, true, JSON.stringify(pend));
  const flat = JSON.stringify(pend);
  assert.equal(flat.includes('asset_warranty_due:'), false);
  assert.equal(flat.includes('assetWarrantyDue.title'), false);
});

test('an-mnt-warranty: at 30 days a warranty ending in 25 fires once, shows in Pendenzen, and a new date re-arms it', () => {
  const { deps, workspaceId, accId } = workspace('an-w1');
  taskRule(deps, workspaceId, 'asset.warranty_due', 'Garantie {{asset.number}} bis {{asset.warrantyUntil}}');
  const soon = activeAsset(deps, workspaceId, accId, 'w1', { warrantyUntil: '2026-08-10' });
  assert.equal(acquire(deps, workspaceId, accId, soon, 'w1-acq').ok, true);
  // Far away, and a draft (not bought yet): neither is due.
  const far = activeAsset(deps, workspaceId, accId, 'w2', { warrantyUntil: '2027-01-31' });
  assert.equal(acquire(deps, workspaceId, accId, far, 'w2-acq').ok, true);
  activeAsset(deps, workspaceId, accId, 'w3', { warrantyUntil: '2026-07-20' });
  setSetting(deps, workspaceId, 'assets.warranty_reminder_days', 30);

  const list = call(deps, 'asset_warranty_due_list', { workspaceId });
  assert.deepEqual(list.assets.map((a) => [a.assetId, a.warrantyUntil]), [[soon, '2026-08-10']]);
  assert.equal(list.reminderDays, 30);

  const first = call(deps, 'run_due_automations', { workspaceId });
  assert.equal(first.fired, 1, JSON.stringify(first));
  const second = call(deps, 'run_due_automations', { workspaceId });
  assert.equal(second.fired, 0, 'the same warranty end is one occurrence however many ticks see it');
  assert.equal(second.alreadyAccounted, 1);
  const number = call(deps, 'asset_get', { workspaceId, assetId: soon }).asset.number;
  assert.deepEqual(tasksTitled(deps, workspaceId), [`Garantie ${number} bis 2026-08-10`]);

  const pend = call(deps, 'attention_list', { workspaceId });
  const items = JSON.stringify(pend);
  assert.ok(items.includes(`${soon}:2026-08-10:warranty`), items.slice(0, 400));

  // Changing the date re-arms the reminder: a new occurrence for the new end.
  const moved = call(deps, 'asset_update', { workspaceId, assetId: soon, patch: { warrantyUntil: '2026-08-12' }, idempotencyKey: 'w1-move' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(call(deps, 'run_due_automations', { workspaceId }).fired, 1);
  assert.equal(tasksTitled(deps, workspaceId).length, 2);
});

test('an-mnt-warranty: another workspace sees none of it (§H-TENANT)', () => {
  const { deps, workspaceId, accId } = workspace('an-w4');
  const id = activeAsset(deps, workspaceId, accId, 'w4', { warrantyUntil: '2026-08-01' });
  assert.equal(acquire(deps, workspaceId, accId, id, 'w4-acq').ok, true);
  setSetting(deps, workspaceId, 'assets.warranty_reminder_days', 30);
  const other = call(deps, 'create_workspace', { name: 'Erfundene Zweitfirma GmbH', idempotencyKey: 'w4-other' });
  setSetting(deps, other.workspaceId, 'assets.warranty_reminder_days', 30);
  assert.equal(call(deps, 'asset_warranty_due_list', { workspaceId }).total, 1);
  assert.equal(call(deps, 'asset_warranty_due_list', { workspaceId: other.workspaceId }).total, 0);
});

// --- an-perm-setup --------------------------------------------------------------------------------

function categoryInput(workspaceId, accId, code) {
  return {
    workspaceId,
    code,
    name: 'Fahrzeuge',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 60,
    glAssetAccountId: accId('1500'),
    glAccumDeprAccountId: accId('1510'),
    glDeprExpenseAccountId: accId('6800'),
    idempotencyKey: `perm-${code}`,
  };
}

test('an-perm-setup: off, a master-data role changes categories and methods as today; on, it needs assets.setup and writes nothing', () => {
  const { deps, workspaceId, accId } = workspaceWhereActorHolds('bookkeeper', 'an-p', 'agent');
  const role = call({ ...deps, actor: 'studio' }, 'define_role', {
    workspaceId,
    name: 'Stammdaten ohne Anlagen-Recht',
    capabilities: ['manage_master_data', 'read_master_data', 'read_books'],
    idempotencyKey: 'perm-role',
  });
  assert.equal(role.ok, true, JSON.stringify(role));
  const seat = call({ ...deps, actor: 'studio' }, 'list_members', { workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(call({ ...deps, actor: 'studio' }, 'set_role', { workspaceId, memberId: seat.memberId, role: role.role?.id ?? role.roleId }).ok, true);
  const agent = { ...deps, actor: 'agent' };

  const offCreate = call(agent, 'asset_category_create', categoryInput(workspaceId, accId, 'OFF-1'));
  assert.equal(offCreate.ok, true, JSON.stringify(offCreate));

  setSetting({ ...deps, actor: 'studio' }, workspaceId, 'assets.setup_right', true);
  const rows = () => count(deps, 'SELECT count(*) AS n FROM asset_category WHERE workspace_id = ?', workspaceId);
  const before = rows();
  const denied = call(agent, 'asset_category_create', categoryInput(workspaceId, accId, 'ON-1'));
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'permission_denied', JSON.stringify(denied));
  assert.ok(JSON.stringify(denied).includes('assets.setup'), JSON.stringify(denied));
  assert.equal(rows(), before, 'no row is written');
  const upd = call(agent, 'asset_category_update', { workspaceId, categoryId: offCreate.category.id, patch: { name: 'Autos' }, idempotencyKey: 'perm-upd' });
  assert.equal(upd.error, 'permission_denied');
  const arch = call(agent, 'asset_category_archive', { workspaceId, categoryId: offCreate.category.id, idempotencyKey: 'perm-arch' });
  assert.equal(arch.error, 'permission_denied');
  const meth = call(agent, 'asset_depreciation_method_set_enabled', { workspaceId, methodKey: 'declining_balance', enabled: true });
  assert.equal(meth.error, 'permission_denied');

  // The owner seat holds every right, assets.setup included.
  const owner = call({ ...deps, actor: 'studio' }, 'asset_category_create', categoryInput(workspaceId, accId, 'ON-2'));
  assert.equal(owner.ok, true, JSON.stringify(owner));
});

// --- an-run-auto ----------------------------------------------------------------------------------

test('an-run-auto: the last ended period follows the run frequency', () => {
  const { deps, workspaceId } = workspace('an-p');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const cases = [['monthly', '2026-07-16', '2026-06'], ['monthly', '2026-01-05', '2025-12'], ['quarterly', '2026-07-16', '2026-Q2'], ['quarterly', '2026-02-01', '2025-Q4'], ['yearly', '2026-07-16', '2025']];
  for (const [frequency, day, period] of cases) {
    setSetting(deps, workspaceId, 'assets.run_frequency', frequency);
    assert.deepEqual(endedPeriods(ctx, day), [period]);
  }
});

test('an-run-auto: off refuses and writes nothing; on prepares ONE draft, posts nothing, and Pendenzen points to it', () => {
  const { deps, workspaceId, accId } = workspace('an-r');
  const id = activeAsset(deps, workspaceId, accId, 'r');
  assert.equal(acquire(deps, workspaceId, accId, id, 'r-acq').ok, true);
  const runs = () => count(deps, 'SELECT count(*) AS n FROM asset_depreciation_run WHERE workspace_id = ?', workspaceId);
  const deprEntries = () => count(deps, "SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'asset_depreciation'", workspaceId);

  const off = call(deps, 'asset_depreciation_run_prepare', { workspaceId, idempotencyKey: 'r-0' });
  assert.equal(off.error, 'setting_off');
  assert.equal(runs(), 0);
  assert.equal(JSON.stringify(call(deps, 'attention_list', { workspaceId })).includes('assetRunPrepared'), false);

  setSetting(deps, workspaceId, 'assets.auto_run', true);
  const prep = call(deps, 'asset_depreciation_run_prepare', { workspaceId, idempotencyKey: 'r-1' });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.deepEqual([prep.prepared, prep.period, prep.runStatus], [true, '2026-06', 'draft']);
  assert.equal(runs(), 1);
  assert.equal(deprEntries(), 0, 'preparing never posts');
  // A replay answers the memo; a new key finds the live draft and stacks no second one.
  assert.equal(call(deps, 'asset_depreciation_run_prepare', { workspaceId, idempotencyKey: 'r-1' }).runId, prep.runId);
  const again = call(deps, 'asset_depreciation_run_prepare', { workspaceId, idempotencyKey: 'r-2' });
  assert.deepEqual([again.prepared, again.reason, again.runId], [false, 'run_exists', prep.runId]);
  assert.equal(runs(), 1);

  const pend = JSON.stringify(call(deps, 'attention_list', { workspaceId }));
  assert.ok(pend.includes('attention.item.assetRunPrepared.title') && pend.includes(prep.runId), pend.slice(0, 400));

  // A future day is refused rather than drafting a period that has not ended.
  assert.equal(call(deps, 'asset_depreciation_run_prepare', { workspaceId, asOf: '2026-09-01', idempotencyKey: 'r-3' }).error, 'as_of_in_future');

  // Posting stays a person's act; once posted, the prepare answers run_posted and the item leaves.
  assert.equal(call(deps, 'asset_depreciation_run_post', { workspaceId, runId: prep.runId, idempotencyKey: 'r-post' }).ok, true);
  assert.equal(call(deps, 'asset_depreciation_run_prepare', { workspaceId, idempotencyKey: 'r-4' }).reason, 'run_posted');
  assert.equal(JSON.stringify(call(deps, 'attention_list', { workspaceId })).includes('attention.item.assetRunPrepared.title'), false);
});

test('an-run-auto: the tick prepares the draft as the owner seat under the setting, and never posts', () => {
  const { deps, workspaceId, accId } = workspace('an-t');
  const id = activeAsset(deps, workspaceId, accId, 't');
  assert.equal(acquire(deps, workspaceId, accId, id, 't-acq').ok, true);
  const scheduler = createScheduler(deps, { listWorkspaceIds: () => [workspaceId], autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, settlementPull: false });
  const runs = () => count(deps, "SELECT count(*) AS n FROM asset_depreciation_run WHERE workspace_id = ? AND status = 'draft'", workspaceId);

  scheduler.autopilotTickOnce(workspaceId);
  assert.equal(runs(), 0, 'off by default: the tick prepares nothing');

  setSetting(deps, workspaceId, 'assets.auto_run', true);
  scheduler.autopilotTickOnce(workspaceId);
  scheduler.autopilotTickOnce(workspaceId);
  assert.equal(runs(), 1, 'one draft however often the tick runs');
  assert.equal(count(deps, "SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'asset_depreciation'", workspaceId), 0);
});

test('an-run-auto and an-mnt-warranty: both queues are registered in Pendenzen', () => {
  const ids = ATTENTION_PROVIDERS.map((p) => p.queueId);
  assert.ok(ids.includes('asset_warranty_due') && ids.includes('asset_run_prepared'));
});

test('an-mnt-warranty: the clock itself reaches every open warranty in a book with several people, once each', () => {
  const { deps, workspaceId, accId } = workspace('an-w9');
  taskRule(deps, workspaceId, 'asset.warranty_due', 'Garantie {{asset.number}}');
  for (const n of [1, 2, 3]) {
    const id = activeAsset(deps, workspaceId, accId, `w9${n}`, { warrantyUntil: `2026-08-0${n}` });
    assert.equal(acquire(deps, workspaceId, accId, id, `w9-${n}`).ok, true);
  }
  setSetting(deps, workspaceId, 'assets.warranty_reminder_days', 30);
  assert.equal(call(deps, 'invite_member', { workspaceId, email: 'an-w9@muster.example', role: 'viewer', idempotencyKey: 'w9-i' }).ok, true);
  const scheduler = createScheduler(deps);
  scheduler.tickOnce();
  scheduler.tickOnce();
  assert.equal(tasksTitled(deps, workspaceId).length, 3);
});
