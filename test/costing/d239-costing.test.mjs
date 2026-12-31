/**
 * D239 (area 09), the budget and job-costing rows, each proven on a world seeded through the REAL verbs (contacts,
 * projects, rate cards, time, billing, issue, expense claims), with a project column the B00 build has not wired
 * into `project_create` yet (`budget_minutes`, `billing_method`, `fixed_fee_minor`, `manager_user_id`) set the way
 * the B02 conformance scenarios set it. Every fixture is synthetic by construction.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { entryValueMinor } from '../../dist/core/time/index.js';
import { budgetCapJudgement } from '../../dist/core/costing/index.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(seed) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Kostenrechnung GmbH', `${seed}-ws`);
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  const must = (name, input = {}) => {
    const r = call(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  let n = 0;
  const key = (s) => `${seed}-${s}-${(n += 1)}`;
  return { deps, workspaceId, accId, call, must, key };
}

function project(w, name, extra = {}) {
  const c = w.must('create_contact', { partyRole: 'customer', name: `${name} AG`, idempotencyKey: w.key('c') });
  const p = w.must('project_create', { name, contactId: c.contact.id, idempotencyKey: w.key('p'), ...extra });
  w.must('project_set_status', { projectId: p.project.id, status: 'active', idempotencyKey: w.key('act') });
  return { projectId: p.project.id, contactId: c.contact.id };
}

function setColumn(w, table, id, column, value) {
  w.deps.store.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE workspace_id = ? AND id = ?`).run(value, w.workspaceId, id);
}

function log(w, projectId, startedAt, minutes, extra = {}) {
  return w.must('time_log', { userId: 'user-a', projectId, startedAt, minutes, idempotencyKey: w.key('t'), ...extra }).entry?.id;
}

function approveMonth(w, period) {
  const s = w.must('time_submit', { period, idempotencyKey: w.key('sub') });
  if (s.entryIds.length > 0) w.must('time_approve', { entryIds: s.entryIds, idempotencyKey: w.key('app') });
  return s.entryIds;
}

function billingBook(w) {
  w.must('vat_seed_defaults', {});
  w.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  w.must('set_creditor_profile', {
    creditorName: 'Kostenrechnung GmbH',
    address: { street: 'Seestrasse', buildingNo: '7', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
}

const RATE = 15000;

// --- pj-bud-one-number, pj-bud-hours -----------------------------------------------------------------------------

test('pj-bud-one-number: the budget bar, the budget comparison and the P&L card value the same hours at the same rate', () => {
  const w = world('one');
  const { projectId } = project(w, 'Eine Zahl', { budgetMinor: 100000, budgetHours: 10 });
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, costRateMinor: 9000, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 90);
  approveMonth(w, '2026-07');
  log(w, projectId, '2026-07-02T08:00:00.000Z', 30); // stays open

  const bar = w.must('project_budget_actual', { projectId });
  const cmp = w.must('costing_budget_vs_actual', { projectId });
  const card = w.must('costing_project_pl', { projectId, includeOpenTime: true });
  const expected = entryValueMinor(90, RATE) + entryValueMinor(30, RATE);
  assert.equal(bar.actualCostMinor, expected);
  assert.equal(cmp.costToDateMinor, expected);
  assert.equal(card.costBreakdown.timeMinor, expected, 'the card over the same slice is the same number');
  assert.equal(bar.actualMinutes, 120);
  assert.equal(cmp.minutesToDate, 120);

  // The basis is a setting; both budget readers follow it together.
  w.must('settings_set', { key: 'projects.budget_basis', value: 'cost', idempotencyKey: w.key('basis') });
  const cost = entryValueMinor(90, 9000) + entryValueMinor(30, 9000);
  assert.equal(w.must('project_budget_actual', { projectId }).actualCostMinor, cost);
  assert.equal(w.must('costing_budget_vs_actual', { projectId }).costToDateMinor, cost);
  // Approved time only: the setting, and the per-call override.
  w.must('settings_set', { key: 'projects.budget_counts_open', value: 'off', idempotencyKey: w.key('open') });
  assert.equal(w.must('project_budget_actual', { projectId }).actualMinutes, 90);
  assert.equal(w.must('costing_budget_vs_actual', { projectId, includeOpenTime: true }).minutesToDate, 120);
});

test('pj-bud-hours: a budget of 7.5 hours is 450 minutes on every reader, answered as decimal hours', () => {
  const w = world('hrs');
  const { projectId } = project(w, 'Halbe Stunden', { budgetHours: 7 });
  setColumn(w, 'project', projectId, 'budget_minutes', 450);
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 225);
  const bar = w.must('project_budget_actual', { projectId });
  assert.equal(bar.budgetMinutes, 450);
  assert.equal(bar.budgetHours, 7.5);
  assert.equal(bar.remainingMinutes, 225);
  assert.equal(bar.remainingHours, 3.75);
  assert.equal(bar.hoursConsumedBp, 5000);
  const cmp = w.must('costing_budget_vs_actual', { projectId });
  assert.equal(cmp.budgetHours, 7.5);
  assert.equal(cmp.minutesRemaining, 225);
});

// --- pj-bud-asof --------------------------------------------------------------------------------------------------

test('pj-bud-asof: asOf cuts every component at that Swiss day', () => {
  const w = world('asof');
  const { projectId } = project(w, 'Stichtag', { budgetMinor: 100000 });
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  // 22:30 UTC on 30 June is 00:30 on 1 July in Zurich: July's work.
  log(w, projectId, '2026-06-30T22:30:00.000Z', 60);
  log(w, projectId, '2026-07-10T08:00:00.000Z', 30);
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-06-30' }).actualMinutes, 0, 'the Swiss day, not the UTC day');
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-07-01' }).actualMinutes, 60);
  assert.equal(w.must('costing_budget_vs_actual', { projectId, asOf: '2026-07-09' }).minutesToDate, 60);
  assert.equal(w.must('project_budget_actual', { projectId }).actualMinutes, 90);
  // time.zone UTC keeps the old cut for a book that wants it (a person's setting).
  w.deps.actor = 'studio';
  w.must('settings_set', { key: 'time.zone', value: 'UTC', idempotencyKey: w.key('tz') });
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-06-30' }).actualMinutes, 60);
  assert.equal(w.call('project_budget_actual', { projectId, asOf: '30.06.2026' }).error, 'invalid_input');
});

// --- pj-bud-phase-fx, pj-rep-fx ----------------------------------------------------------------------------------

test('pj-bud-phase-fx and pj-rep-fx: a EUR project is costed in francs, its EUR phase budget converted at the project snapshot', () => {
  const w = world('fx');
  const { projectId } = project(w, 'Euro Phase', { currency: 'EUR', budgetMinor: 100000, fxRate: '0.93' });
  const phase = w.must('project_phase_add', { projectId, name: 'Konzept', budgetMinor: 50000, idempotencyKey: w.key('ph') });
  const phaseId = phase.phase?.id ?? phase.phaseId;
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-01', idempotencyKey: w.key('fx') });
  w.must('rate_card_upsert', { scope: 'project', scopeRef: projectId, rateMinor: 10000, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-02T08:00:00.000Z', 60, { phaseId });

  const bar = w.must('project_budget_actual', { projectId });
  assert.equal(bar.currency, 'CHF');
  assert.equal(bar.budgetMinor, 93000, 'the headline budget is the base snapshot');
  assert.equal(bar.actualCostMinor, 9500, '100.00 EUR at the entry day rate 0.95');
  const ph = bar.phases.find((p) => p.phaseId === phaseId);
  assert.equal(ph.budgetMinorProjectCurrency, 50000);
  assert.equal(ph.budgetMinor, 46500, 'the EUR phase budget at the project snapshot 0.93');
  assert.equal(ph.remainingMinor, 46500 - 9500, 'francs from francs, never euros minus francs');

  // pj-rep-fx: the card no longer refuses the whole project.
  approveMonth(w, '2026-07');
  const card = w.must('costing_project_pl', { projectId });
  assert.equal(card.costBreakdown.timeMinor, 9500);
  assert.equal(card.currency, 'CHF');

  // No rate on the entry's day: loud, never mixed.
  const other = project(w, 'Ohne Kurs', { currency: 'EUR', budgetMinor: 1000, fxRate: '0.93' });
  w.must('rate_card_upsert', { scope: 'project', scopeRef: other.projectId, rateMinor: 10000, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: w.key('r2') });
  log(w, other.projectId, '2026-05-02T08:00:00.000Z', 60);
  assert.equal(w.call('project_budget_actual', { projectId: other.projectId }).error, 'fx_base_missing');
  const list = w.must('costing_pl_list', { includeOpenTime: true });
  assert.equal(list.projects.find((p) => p.projectId === other.projectId).fxBaseMissing, true);
});

// --- pj-rep-views, pj-list-columns -------------------------------------------------------------------------------

test('pj-rep-views: the P&L list keeps the saved view filters B00 reads (customer, search), and pj-list-columns rides each row', () => {
  const w = world('view');
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  const a = project(w, 'Alpha', { budgetMinor: 30000 });
  const b = project(w, 'Beta');
  log(w, a.projectId, '2026-07-01T08:00:00.000Z', 60);
  approveMonth(w, '2026-07');
  const view = w.must('create_saved_view', { entityKind: 'project', name: 'Nur Alpha', filters: { contactId: a.contactId }, idempotencyKey: w.key('v') });
  const viewed = w.must('costing_pl_list', { savedViewId: view.savedView.viewId });
  assert.deepEqual(viewed.projects.map((p) => p.projectId), [a.projectId], 'the stored contact filter narrows the P&L list');
  assert.deepEqual(w.must('costing_pl_list', { query: 'Beta' }).projects.map((p) => p.projectId), [b.projectId]);

  const row = viewed.projects[0];
  assert.equal(row.budgetUsedBp, Math.round((entryValueMinor(60, RATE) * 10000) / 30000));
  assert.equal(row.unbilledMinor, entryValueMinor(60, RATE), 'the approved, unbilled hour at B02 value');
  assert.equal(row.marginMinor, -entryValueMinor(60, RATE));
});

// --- pj-rep-revenue-fixed ----------------------------------------------------------------------------------------

test('pj-rep-revenue-fixed: a posted fixed-fee invoice is the project revenue, and its hours still count as cost', () => {
  const w = world('fee');
  billingBook(w);
  const { projectId } = project(w, 'Pauschal');
  setColumn(w, 'project', projectId, 'billing_method', 'fixed');
  setColumn(w, 'project', projectId, 'fixed_fee_minor', 300000);
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 120);
  approveMonth(w, '2026-07');
  const fee = w.must('billing_generate_fixed_fee', { projectId, idempotencyKey: w.key('fee') });
  const invoiceId = fee.invoiceId ?? fee.invoice?.id;
  assert.equal(w.must('costing_project_pl', { projectId }).revenueMinor, 0, 'a draft is never revenue');
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
  const card = w.must('costing_project_pl', { projectId });
  assert.equal(card.revenueMinor, 300000);
  assert.equal(card.revenueBreakdown.feeMinor, 300000);
  assert.equal(card.costBreakdown.timeMinor, entryValueMinor(120, RATE));
  const drill = w.must('costing_drilldown', { projectId, component: 'revenue' });
  assert.equal(drill.rows.length, 1);
  assert.equal(drill.rows[0].origin, 'fee');
  assert.equal(drill.totalMinor, card.revenueMinor);
});

// --- pj-exp-cost -------------------------------------------------------------------------------------------------

test('pj-exp-cost: a posted expense claim line on the project is cost, at its base net; a reversed claim is not', () => {
  const w = world('exp');
  w.must('vat_seed_defaults', {});
  const { projectId } = project(w, 'Spesenprojekt', { budgetMinor: 100000 });
  const vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Mitarbeiterin Beispiel', idempotencyKey: w.key('v') });
  const employeeId = w.must('hr_employee_upsert', {
    employee: { firstName: 'Lea', lastName: 'Beispiel', employmentPct: 80, startsOn: '2026-01-01', contactId: vendor.contact.id },
    idempotencyKey: w.key('e'),
  }).employeeId;
  const claim = (amount, tag, more = {}, before = () => {}) => {
    const claimId = w.must('expense_claim_create', { employeeId, title: `Reise ${tag}`, idempotencyKey: w.key('cl') }).claimId;
    w.must('expense_line_upsert', { claimId, line: { expenseDate: '2026-07-03', category: 'travel', amountMinor: amount, projectId, ...more }, idempotencyKey: w.key('ln') });
    before(claimId);
    w.must('expense_claim_submit', { claimId, idempotencyKey: w.key('s') });
    w.deps.store.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, claimId);
    // A governed seat never approves (agent_cannot_approve): approve as a person, not the claimant.
    w.deps.actor = 'studio';
    w.must('expense_claim_approve', { claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: w.key('ap') });
    w.deps.actor = 'agent';
    return claimId;
  };
  claim(4000, 'eins');
  const reversed = claim(2500, 'zwei');
  w.must('expense_claim_reverse', { claimId: reversed, idempotencyKey: w.key('rv') });

  const card = w.must('costing_project_pl', { projectId });
  assert.equal(card.costBreakdown.expenseClaimsMinor, 4000);
  const drill = w.must('costing_drilldown', { projectId, component: 'expense_claims' });
  assert.equal(drill.rows.length, 1);
  assert.equal(drill.totalMinor, 4000);
  assert.equal(w.must('project_budget_actual', { projectId }).actualCostMinor, 4000, 'the budget counts it while costs count');
  // A Bezugsteuer line of 1.0.0-beta.11.2 holds 37.00 + 3.00. Approved now, 40.00 went to the expense account.
  const abroad = { category: 'other', taxCode: 'BEZUG', ownNote: 'Dienst aus dem Ausland' };
  const asBefore = (claimId) => w.deps.store.db.prepare('UPDATE expense_line SET tax_base_minor = 3700, tax_amount_minor = 300 WHERE workspace_id = ? AND claim_id = ?').run(w.workspaceId, claimId);
  claim(4000, 'drei', abroad, asBefore);
  assert.equal(w.must('costing_project_pl', { projectId }).costBreakdown.expenseClaimsMinor, 8000, 'the cost is what was booked');
  assert.equal(w.must('project_budget_actual', { projectId }).actualCostMinor, 8000);
  // One that the older version booked itself stays at what it booked.
  const old = claim(4000, 'vier', abroad, asBefore);
  const { posted_entry_id: entry } = w.deps.store.db.prepare('SELECT posted_entry_id FROM expense_claim WHERE id = ?').get(old);
  w.deps.store.db.exec('DROP TRIGGER journal_line_no_update_posted');
  assert.ok(w.deps.store.db.prepare("UPDATE journal_line SET tax_base_minor = 3700 WHERE entry_id = ? AND tax_code = 'BEZUG'").run(entry).changes > 0);
  assert.equal(w.must('costing_project_pl', { projectId }).costBreakdown.expenseClaimsMinor, 11700);
  w.must('costing_budget_plan_set', { projectId, includesCosts: false, idempotencyKey: w.key('inc') });
  assert.equal(w.must('project_budget_actual', { projectId }).actualCostMinor, 0, 'the project override takes the claim out of the budget');
});

// --- pj-bud-monthly, pj-bud-split --------------------------------------------------------------------------------

test('pj-bud-monthly: a monthly budget covers the month of asOf only', () => {
  const w = world('mon');
  const { projectId } = project(w, 'Monatlich', { budgetHours: 2 });
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-06-10T08:00:00.000Z', 100);
  log(w, projectId, '2026-07-10T08:00:00.000Z', 30);
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-07-31' }).actualMinutes, 130);
  w.must('costing_budget_plan_set', { projectId, period: 'month', idempotencyKey: w.key('m') });
  const july = w.must('project_budget_actual', { projectId, asOf: '2026-07-31' });
  assert.equal(july.period, 'month');
  assert.equal(july.window.key, '2026-07');
  assert.equal(july.actualMinutes, 30);
  assert.equal(july.remainingMinutes, 90);
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-06-30' }).actualMinutes, 100);
  // Back to the workspace setting.
  w.must('costing_budget_plan_set', { projectId, period: null, idempotencyKey: w.key('m2') });
  assert.equal(w.must('project_budget_actual', { projectId, asOf: '2026-07-31' }).period, 'total');
});

test('pj-bud-split: a budget per person stands beside the project, the rest unsplit', () => {
  const w = world('spl');
  const { projectId } = project(w, 'Aufgeteilt', { budgetHours: 10 });
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 300, { userId: 'user-a' });
  log(w, projectId, '2026-07-02T08:00:00.000Z', 60, { userId: 'user-b' });
  assert.equal(w.call('costing_budget_plan_set', { projectId, splits: [{ ref: 'user-a', budgetHours: 4 }], idempotencyKey: w.key('x') }).reason, 'split_off');
  const set = w.must('costing_budget_plan_set', { projectId, splitBy: 'person', splits: [{ ref: 'user-a', budgetHours: 4.5 }], idempotencyKey: w.key('s') });
  assert.equal(set.splits[0].budgetMinutes, 270);
  const bar = w.must('project_budget_actual', { projectId });
  assert.equal(bar.splits.length, 1);
  assert.equal(bar.splits[0].actualMinutes, 300);
  assert.equal(bar.splits[0].overHours, true);
  assert.equal(bar.unsplit.actualMinutes, 60);
});

// --- pj-bud-cap --------------------------------------------------------------------------------------------------

test('pj-bud-cap: off by default; warn or block once the hours would pass the budget', () => {
  const w = world('cap');
  const { projectId } = project(w, 'Deckel', { budgetHours: 2 });
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 100);
  const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids });
  assert.equal(budgetCapJudgement(ctx, projectId, 60).verdict, 'ok', 'off by default');
  w.must('settings_set', { key: 'projects.budget_cap', value: 'warn', idempotencyKey: w.key('c') });
  assert.equal(budgetCapJudgement(ctx, projectId, 10).verdict, 'ok', 'within the budget');
  const warn = budgetCapJudgement(ctx, projectId, 60);
  assert.equal(warn.verdict, 'warn');
  assert.equal(warn.overByMinutes, 40);
  w.must('costing_budget_plan_set', { projectId, cap: 'block', idempotencyKey: w.key('b') });
  assert.equal(budgetCapJudgement(ctx, projectId, 60).verdict, 'block', 'the project override wins');
  const verb = w.must('costing_budget_cap_check', { projectId, addMinutes: 60 });
  assert.equal(verb.judgement.verdict, 'block');
  assert.equal('budgetMinor' in verb.judgement, false, 'the time.read verb answers minutes only');
});

// --- pj-bud-alert ------------------------------------------------------------------------------------------------

test('pj-bud-alert: project.budget_reached fires once per threshold and project, and again for a new budget', () => {
  const w = world('alr');
  const { projectId } = project(w, 'Warnung', { budgetHours: 10 });
  setColumn(w, 'project', projectId, 'manager_user_id', 'user-lead');
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 300);
  const second = project(w, 'Zweites', { budgetHours: 1 });
  log(w, second.projectId, '2026-07-01T09:00:00.000Z', 50);

  const none = w.must('costing_budget_alerts', {});
  assert.deepEqual(none.alerts.map((a) => a.projectId), [second.projectId], 'only the second project is past 80 %');
  log(w, projectId, '2026-07-02T08:00:00.000Z', 200); // 500 of 600 minutes: 83 %
  const alerts = w.must('costing_budget_alerts', {}).alerts;
  const mine = alerts.filter((a) => a.projectId === projectId);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].thresholdBp, 8000);
  assert.equal(mine[0].managerUserId, 'user-lead');

  // e14: tell the person responsible. A person authors the rule (an agent-authored one lands disabled, P8).
  w.deps.actor = 'studio';
  const rule = w.must('create_automation_rule', {
    name: 'Budget erreicht',
    trigger: { event: 'project.budget_reached' },
    action: {
      tool: 'notifications_deliver',
      inputTemplate: {
        userId: '{{result.project.managerUserId}}',
        event: 'project.budget_reached',
        summaryI18nKey: 'costing.budget.reached',
        idempotencyKey: 'budget-{{result.project.id}}-{{result.thresholdBp}}',
      },
    },
    idempotencyKey: w.key('rule'),
  });
  const ruleId = rule.rule.ruleId;
  const runs = () => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ? AND rule_id = ?').get(w.workspaceId, ruleId).n;
  const tick = w.must('run_due_automations', {});
  const first = runs();
  assert.equal(first, 2, `two occurrences: two projects ${JSON.stringify({ tick, rule })}`);
  const inbox = w.deps.store.db.prepare("SELECT user_id FROM inbox_item WHERE workspace_id = ? AND event = 'project.budget_reached'").all(w.workspaceId);
  assert.ok(inbox.some((r) => r.user_id === 'user-lead'), 'the manager got the notification');
  w.must('run_due_automations', {});
  assert.equal(runs(), first, 'a second tick fires nothing new (already accounted)');
  w.deps.actor = 'agent';
  log(w, projectId, '2026-07-03T08:00:00.000Z', 200); // past 100 %
  w.must('run_due_automations', {});
  assert.equal(runs(), first + 1, 'the 100 % threshold is a new occurrence');
  w.must('costing_budget_plan_set', { projectId, alertBp: 0, idempotencyKey: w.key('off') });
  assert.equal(w.must('costing_budget_alerts', { projectId }).alerts.length, 0, '0 turns the alert off for the project');
});

// --- pj-rep-time, pj-rep-utilisation, pj-plan-capacity, pj-rep-person --------------------------------------------

test('pj-rep-time and pj-rep-utilisation: hours by person against capacity, amounts per currency', () => {
  const w = world('rep');
  const a = project(w, 'Bericht A');
  const b = project(w, 'Bericht B');
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, a.projectId, '2026-07-06T08:00:00.000Z', 120, { userId: 'user-a' });
  log(w, b.projectId, '2026-07-07T08:00:00.000Z', 60, { userId: 'user-a', billable: false });
  log(w, b.projectId, '2026-07-08T08:00:00.000Z', 90, { userId: 'user-b' });
  log(w, b.projectId, '2026-08-08T08:00:00.000Z', 90, { userId: 'user-b' });
  approveMonth(w, '2026-07');

  const byProject = w.must('costing_time_report', { from: '2026-07-01', to: '2026-07-31' });
  assert.equal(byProject.totals.minutes, 270);
  assert.deepEqual(byProject.totals.amounts, [{ currency: 'CHF', valueMinor: entryValueMinor(210, RATE) }]);
  const byCustomer = w.must('costing_time_report', { from: '2026-07-01', to: '2026-07-31', groupBy: 'customer' });
  assert.equal(byCustomer.groups.find((g) => g.key === a.contactId).label, 'Bericht A AG');

  w.must('costing_capacity_set', { userId: 'user-a', weeklyHours: 21, idempotencyKey: w.key('cap') });
  const people = w.must('costing_time_report', { from: '2026-07-06', to: '2026-07-10', groupBy: 'person', withCapacity: true });
  const ua = people.groups.find((g) => g.key === 'user-a');
  assert.equal(ua.minutes, 180);
  assert.equal(ua.billableMinutes, 120);
  assert.equal(ua.capacityMinutes, 1260, 'one working week at 21 hours');
  assert.equal(ua.utilisationBp, Math.round((120 * 10000) / 1260));
  const ub = people.groups.find((g) => g.key === 'user-b');
  assert.equal(ub.weeklyCapacityMinutes, 2520, 'the workspace default, 42 hours');
  assert.equal(w.call('costing_time_report', { groupBy: 'project', withCapacity: true }).error, 'invalid_input');

  const list = w.must('costing_capacity_list', {});
  assert.equal(list.people.find((p) => p.userId === 'user-a').own, true);
  w.must('costing_capacity_set', { userId: 'user-a', weeklyMinutes: null, idempotencyKey: w.key('cap2') });
  assert.equal(w.must('costing_capacity_list', {}).people.find((p) => p.userId === 'user-a').weeklyMinutes, 2520);
});

test('pj-rep-person: margin per person and activity on the time component, without moving the card total', () => {
  const w = world('per');
  const { projectId } = project(w, 'Personen');
  w.must('rate_card_upsert', { scope: 'default', rateMinor: RATE, costRateMinor: 6000, validFrom: '2026-01-01', idempotencyKey: w.key('r') });
  log(w, projectId, '2026-07-01T08:00:00.000Z', 60, { userId: 'user-a' });
  log(w, projectId, '2026-07-02T08:00:00.000Z', 30, { userId: 'user-b' });
  approveMonth(w, '2026-07');
  const card = w.must('costing_project_pl', { projectId, groupBy: 'user' });
  const groups = card.breakdownByGroup.groups;
  assert.equal(groups.reduce((s, g) => s + g.minor, 0), card.costBreakdown.timeMinor);
  const ua = groups.find((g) => g.value === 'user-a');
  assert.equal(ua.billMinor, 15000);
  assert.equal(ua.costMinor, 6000);
  assert.equal(ua.marginMinor, 9000);
  assert.equal(ua.marginBp, 6000);
  assert.equal(w.must('costing_project_pl', { projectId, groupBy: 'activity' }).breakdownByGroup.groups[0].value, null);
});

// --- §H-TENANT and the planning writes ---------------------------------------------------------------------------

test('§H-TENANT: the planning writes and reads never reach another workspace', () => {
  const w1 = world('ten1');
  const w2 = world('ten2');
  const foreign = project(w2, 'Fremd', { budgetHours: 1 });
  assert.equal(w1.call('costing_budget_plan_set', { projectId: foreign.projectId, period: 'month', idempotencyKey: 'x-1' }).error, 'project_not_found');
  assert.equal(w1.call('costing_budget_alerts', { projectId: foreign.projectId }).error, 'project_not_found');
  assert.equal(w1.call('costing_budget_cap_check', { projectId: foreign.projectId }).error, 'project_not_found');
  w1.must('costing_capacity_set', { userId: 'user-x', weeklyHours: 10, idempotencyKey: 'x-2' });
  assert.equal(w2.must('costing_capacity_list', {}).people.some((p) => p.userId === 'user-x'), false);
  const rows = w1.deps.store.db.prepare('SELECT workspace_id FROM project_budget_policy').all();
  assert.equal(rows.length, 0, 'the refused write left no row');
});

test('the planning write is idempotent on its key: a replay writes nothing new', () => {
  const w = world('idem');
  const { projectId } = project(w, 'Einmal', { budgetHours: 1 });
  const first = w.must('costing_budget_plan_set', { projectId, alertBp: 5000, idempotencyKey: 'idem-1' });
  const again = w.must('costing_budget_plan_set', { projectId, alertBp: 5000, idempotencyKey: 'idem-1' });
  assert.deepEqual(again, first, 'the same key replays the first answer');
  assert.equal(w.call('costing_budget_plan_set', { projectId, alertBp: 9000, idempotencyKey: 'idem-1' }).error, 'idempotency_key_conflict');
  assert.equal(w.must('costing_budget_alerts', { projectId }).alerts.length, 0);
  const row = w.deps.store.db.prepare('SELECT alert_bp FROM project_budget_policy WHERE workspace_id = ? AND project_id = ?').get(w.workspaceId, projectId);
  assert.equal(row.alert_bp, 5000);
});
