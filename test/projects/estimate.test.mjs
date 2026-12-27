// @ts-nocheck
// US-B00.16 (projekte-4): what is still to come, and what the project costs in the end. Invented book, CHF 160 an hour.
import test from 'node:test';
import assert from 'node:assert/strict';

import { postEntry } from '../../dist/core/ledger/index.js';
import { accountId } from '../sales/line-fill-support.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

let n = 0;
const key = (p = 'k') => `${p}-${(n += 1)}`;
const world = (tag, budget = { budgetMinor: 800000, budgetHours: 50 }) => {
  const w = w0World({ tag });
  w.must = (verb, input) => {
    const r = w.call(verb, { idempotencyKey: key(tag), ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  if (budget !== null) w.must('project_update', { projectId: w.projectId, patch: budget });
  w.say = (over) => w.call('project_estimate_set', { projectId: w.projectId, idempotencyKey: key(tag), ...over });
  w.end = (over = {}) => {
    const read = (verb) => getOk(w.call(verb, { projectId: w.projectId, ...over })).forecast;
    assert.deepEqual(read('project_budget_actual'), read('costing_budget_vs_actual'), 'one figure on both readers');
    return read('project_budget_actual');
  };
  w.short = (over) => { const f = w.end(over); return [f.remainingHours, f.finalHours, f.finalCostMinor, f.budgetLeftMinor]; };
  w.set = (k, value) => w.must('settings_set', { key: k, value });
  w.spend = (amountMinor, billDate) => w.must('record_expense', { vendorId: w.vendor ??= w.must('create_contact', { partyRole: 'vendor', name: 'Holz Erfunden AG' }).contact.id, amountMinor, billDate, amountIsGross: false, expenseAccountId: accountId(w.ctx, '6500'), taxCode: 'none', projectId: w.projectId });
  return w;
};
const getOk = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };

test('without an estimate the budget readers answer as before', () => {
  const w = world('none');
  approvedEntry(w, 600);
  assert.equal('forecast' in w.call('project_budget_actual', { projectId: w.projectId }), false);
  assert.equal('estimates' in w.call('project_get', { projectId: w.projectId }).project, false);
});

test('twelve hours more: the hours and the cost in the end, against budget and additions', () => {
  const w = world('twelve');
  for (const day of ['08', '09', '10', '11']) approvedEntry(w, 600, `2026-06-${day}`); // 40 h, CHF 6'400
  getOk(w.say({ hours: 12, note: 'Abnahme' }));
  const f = w.end();
  assert.deepEqual([f.remainingMinutes, f.remainingTimeMinor, f.finalMinutes, f.finalCostMinor], [720, 192000, 3120, 832000]);
  assert.deepEqual([f.budgetLeftMinor, f.budgetLeftMinutes, f.overBudget, f.overHours, f.from, f.hoursSaid.note], [-32000, -120, true, true, 'project', 'Abnahme']);
  w.must('project_addition_add', { projectId: w.projectId, title: 'Mehr', amountMinor: 40000, hours: 2, agreedOn: '2026-07-01' });
  assert.deepEqual([w.end().budgetLeftMinor, w.end().budgetLeftMinutes, w.end().overBudget], [8000, 0, false]);
  getOk(w.say({ hours: 0 }));
  assert.deepEqual(w.short(), [0, 40, 640000, 200000], 'nothing more');
});

test('work after the estimate goes off the rest, work before it does not; the setting keeps the number', () => {
  const w = world('follow');
  approvedEntry(w, 600, '2026-06-10');
  getOk(w.say({ hours: 12, estimatedOn: '2026-06-15' }));
  approvedEntry(w, 120, '2026-06-15');
  assert.deepEqual(w.short(), [12, 24, 384000, 416000], 'the day itself is before');
  approvedEntry(w, 300, '2026-06-16');
  assert.deepEqual(w.short(), [7, 24, 384000, 416000]);
  approvedEntry(w, 600, '2026-06-20');
  assert.deepEqual(w.short(), [0, 27, 432000, 368000], 'more than thought: never below nothing');
  w.set('projects.estimate_follows_work', 'off');
  assert.deepEqual(w.short(), [12, 39, 624000, 176000]);
});

test('open time counts for the rest exactly when it counts for the budget', () => {
  const w = world('open');
  approvedEntry(w, 600);
  getOk(w.say({ hours: 12, estimatedOn: '2026-06-15' }));
  w.must('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-18T09:00:00.000Z', minutes: 120 });
  assert.deepEqual(w.short(), [10, 22, 352000, 448000]);
  w.set('projects.budget_counts_open', 'off');
  assert.deepEqual(w.short(), [12, 22, 352000, 448000]);
});

test('cost still to come: what arrives after goes off it, and a budget of hours alone leaves it out', () => {
  const w = world('cost');
  approvedEntry(w, 600);
  w.spend(100000, '2026-06-11');
  const soFar = w.call('project_budget_actual', { projectId: w.projectId }).actualCostMinor;
  getOk(w.say({ hours: 10, costMinor: 50000 }));
  assert.deepEqual([w.end().remainingOtherMinor, w.end().finalCostMinor], [50000, soFar + 160000 + 50000]);
  w.spend(20000, '2026-07-16');
  const later = w.call('project_budget_actual', { projectId: w.projectId }).actualCostMinor - soFar;
  assert.deepEqual([w.end().remainingOtherMinor, w.end().finalCostMinor], [50000 - later, soFar + 160000 + 50000], 'the end stays');
  w.spend(90000, '2026-07-16');
  assert.equal(w.end().remainingOtherMinor, 0);
  w.set('projects.budget_includes_costs', 'off');
  assert.deepEqual([w.end().remainingOtherMinor, w.end().finalCostMinor], [0, 320000]);
});

test('an hour is worth what is stated, else the average booked; with neither the cost is not known', () => {
  const w = world('worth');
  getOk(w.say({ hours: 10 }));
  const f = w.end();
  assert.deepEqual([f.finalHours, f.remainingTimeMinor, f.finalCostMinor, f.budgetLeftMinor, f.overBudget, f.budgetLeftMinutes], [10, null, null, null, false, 2400]);
  getOk(w.say({ hours: 10, hourlyMinor: 20000 }));
  assert.deepEqual(w.short(), [10, 10, 200000, 600000]);
  approvedEntry(w, 60);
  assert.equal(w.end().remainingTimeMinor, 200000);
});

test('phases: hours per phase, added up without an estimate for the whole, a done one has nothing more', () => {
  const w = world('phases');
  const phase = (name) => w.must('project_phase_add', { projectId: w.projectId, name, budgetMinor: 100000, budgetHours: 10 }).phase.id;
  const [plan, build, test3] = [phase('Planung'), phase('Bau'), phase('Abnahme')];
  w.must('time_log', { userId: 'user-f', projectId: w.projectId, phaseId: plan, startedAt: '2026-06-10T09:00:00.000Z', minutes: 480 });
  getOk(w.say({ phaseId: plan, hours: 4 }));
  getOk(w.say({ phaseId: build, hours: 6 }));
  const f = w.end();
  assert.deepEqual([f.from, f.remainingHours, f.finalHours, f.finalCostMinor, f.phasesWithoutEstimate], ['phases', 10, 18, 288000, [test3]]);
  const own = w.call('project_budget_actual', { projectId: w.projectId }).phases.find((p) => p.phaseId === plan).forecast;
  assert.deepEqual([own.from, own.finalHours, own.overHours, own.finalCostMinor, own.budgetLeftMinor], ['phase', 12, true, 192000, -92000]);
  w.must('project_phase_done', { phaseId: build });
  assert.equal(w.end().remainingHours, 4);
  getOk(w.say({ hours: 1 }));
  assert.deepEqual([w.end().from, w.end().remainingHours], ['project', 1]);
  assert.equal(w.say({ phaseId: plan, hours: 1, costMinor: 100 }).error, 'invalid_input');
  assert.equal(w.call('project_phase_delete', { phaseId: plan, idempotencyKey: key() }).ok, false, 'a phase with an estimate stays');
});

test('the newest estimate counts, an older day is refused, asOf reads the one of that day, clear ends it', () => {
  const w = world('history');
  w.must('project_set_status', { projectId: w.projectId, status: 'active' });
  approvedEntry(w, 600, '2026-06-01');
  w.spend(30000, '2026-06-03');
  w.spend(70000, '2026-07-05');
  getOk(w.say({ hours: 20, estimatedOn: '2026-06-05' }));
  getOk(w.say({ hours: 5, estimatedOn: '2026-07-01' }));
  assert.equal(w.end().remainingHours, 5);
  assert.deepEqual(w.short({ asOf: '2026-06-30' }), [20, 30, 160000 + 30000 + 320000, 290000], 'and the cost of that day');
  assert.equal(w.end({ asOf: '2026-06-04' }), undefined);
  assert.equal(w.say({ hours: 3, estimatedOn: '2026-06-20' }).error, 'estimate_out_of_order');
  assert.equal(w.say({ hours: 3, estimatedOn: '2026-07-17' }).error, 'invalid_input', 'not a day to come');
  getOk(w.say({ clear: true }));
  assert.equal(w.end(), undefined);
  assert.equal(w.say({ clear: true }).error, 'estimate_not_found');
  assert.deepEqual(w.call('project_get', { projectId: w.projectId }).project.estimates.map((e) => e.cleared ?? e.hours), [true, 5, 20]);
  assert.throws(() => w.store.db.prepare('UPDATE project_estimate SET minutes = 1').run(), /never edited/);
  assert.throws(() => w.store.db.prepare('DELETE FROM project_estimate').run(), /append-only/);
});

test('a monthly budget is compared with nothing, and the figure covers the whole life', () => {
  const w = world('month');
  approvedEntry(w, 600, '2026-06-10');
  w.must('costing_budget_plan_set', { projectId: w.projectId, period: 'month' });
  getOk(w.say({ hours: 5 }));
  assert.deepEqual([w.short(), w.end().budgetLeftMinutes, w.end().overHours], [[5, 15, 240000, null], null, false]);
});

test('a closed project has nothing more to come and takes no estimate', () => {
  const w = world('closed');
  approvedEntry(w, 600);
  getOk(w.say({ hours: 5 }));
  w.must('project_set_status', { projectId: w.projectId, status: 'active' });
  w.must('project_set_status', { projectId: w.projectId, status: 'closed' });
  assert.deepEqual(w.short(), [0, 10, 160000, 640000]);
  assert.equal(w.say({ hours: 5 }).error, 'project_closed');
});

test('bad input is refused, one key is one estimate, and another company sees and touches nothing', () => {
  const w = world('fence');
  for (const bad of [{}, { hours: -1 }, { hours: 1 / 7 }, { hours: '3' }, { costMinor: -5 }, { costMinor: 1.5 }, { hourlyMinor: 100 }, { clear: true, hours: 1 }, { hours: 1, estimatedOn: '2026-02-30' }]) {
    assert.equal(w.say(bad).error, 'invalid_input', JSON.stringify(bad));
  }
  const once = w.say({ hours: 3, idempotencyKey: 'same' });
  assert.equal(w.say({ hours: 3, idempotencyKey: 'same' }).estimate.id, once.estimate.id);
  assert.equal(w.call('project_get', { projectId: w.projectId }).project.estimates.length, 1);
  const o = w0World({ tag: 'other', store: w.store, ids: w.ids, name: 'Fremd Erfunden AG' });
  assert.equal(o.call('project_estimate_set', { projectId: w.projectId, hours: 1, idempotencyKey: 'x' }).error, 'project_not_found');
  assert.equal(o.call('project_budget_actual', { projectId: w.projectId }).error, 'project_not_found');
});

test('hours and cost are two statements: a word about one never wipes the other', () => {
  const w = world('two');
  for (const day of ['08', '09', '10', '11']) approvedEntry(w, 600, `2026-06-${day}`);
  getOk(w.say({ costMinor: 50000 }));
  assert.deepEqual([w.end().from, w.end().unsaid, w.short(), w.end().finalHours], [null, ['hours'], [null, null, 690000, 110000], null]);
  getOk(w.say({ hours: 12 }));
  assert.deepEqual([w.end().unsaid, w.short(), w.end().overBudget], [[], [12, 52, 882000, -82000], true]);
  getOk(w.say({ costMinor: 10000 }));
  assert.deepEqual(w.short(), [12, 52, 842000, -42000]);
  getOk(w.say({ clear: true }));
  assert.equal(w.end(), undefined, 'clear ends both');
  const p = world('twophase');
  approvedEntry(p, 600);
  const phase = p.must('project_phase_add', { projectId: p.projectId, name: 'Bau' }).phase.id;
  getOk(p.say({ phaseId: phase, hours: 12 }));
  getOk(p.say({ costMinor: 50000 }));
  assert.deepEqual([p.end().from, p.short()], ['phases', [12, 22, 160000 + 192000 + 50000, 398000]]);
});

test('the estimate fixes the cost in the end: what stood then plus what was said, until more came in', () => {
  const w = world('fixed', { budgetMinor: 90000 });
  const old = w.spend(40000, '2026-07-01').vendorBillId;
  getOk(w.say({ costMinor: 60000 }));
  const now = () => { const f = w.end(); return [f.remainingOtherMinor, f.finalCostMinor, f.otherSinceMinor]; };
  assert.deepEqual([now(), w.end().overBudget], [[60000, 100000, 0], true]);
  const fresh = w.spend(25000, '2026-07-10').vendorBillId;
  assert.deepEqual(now(), [35000, 100000, 25000]);
  const pay = (vendorBillId, amountMinor, skontoMinor) => w.must('record_payment', { direction: 'outgoing', date: '2026-07-12', amountMinor, bankAccountId: accountId(w.ctx, '1020'), allocations: [{ vendorBillId, amountMinor, skontoMinor }], intent: 'post_payment' });
  pay(fresh, 24500, 500);
  assert.deepEqual(now(), [35500, 100000, 24500], 'a saving moves the cost, not the figure that was said');
  w.must('void_vendor_bill', { vendorBillId: old, reason: 'doppelt' });
  assert.deepEqual(now(), [75500, 100000, -15500], 'it fell: time for a new estimate');
  getOk(w.say({ costMinor: 30000 }));
  assert.deepEqual([now(), w.end().overBudget], [[30000, 54500, 0], false]);
  w.spend(50000, '2026-07-14');
  assert.deepEqual(now(), [0, 74500, 50000], 'more came in than foreseen');
  w.set('projects.estimate_follows_work', 'off');
  assert.deepEqual(now(), [30000, 104500, 50000], 'off: as typed');
  w.set('projects.estimate_follows_work', 'on');
  assert.deepEqual([w.end({ asOf: '2026-07-16' }).finalCostMinor, w.end({ asOf: '2026-07-16' }).otherSinceMinor], [74500, null], 'moved is said for today only');
  w.set('projects.budget_includes_costs', 'off');
  assert.deepEqual([w.end().remainingOtherMinor, w.end().otherSinceMinor], [0, null]);
  assert.doesNotMatch(JSON.stringify(getOk(w.say({ costMinor: 0 }))), /74500/, 'the verb does not tell what the project cost: the readers do, with their right');
});

test('a day before the closing reads as it did, and so does a phase before it was done', () => {
  const w = world('past');
  const phase = w.must('project_phase_add', { projectId: w.projectId, name: 'Bau' }).phase.id;
  const book = (day, minutes, phaseId) => w.must('time_log', { userId: 'user-f', projectId: w.projectId, phaseId, startedAt: `${day}T09:00:00.000Z`, minutes });
  book('2026-06-01', 600, phase);
  getOk(w.say({ hours: 20, estimatedOn: '2026-06-05' }));
  getOk(w.say({ phaseId: phase, hours: 4, estimatedOn: '2026-06-05' }));
  const ofPhase = (asOf) => w.call('project_budget_actual', { projectId: w.projectId, asOf }).phases[0].forecast.remainingHours;
  w.must('project_phase_done', { phaseId: phase });
  assert.deepEqual([ofPhase('2026-07-15'), ofPhase('2026-07-16')], [4, 0]);
  assert.equal(w.say({ phaseId: phase, hours: 1 }).error, 'phase_done');
  const before = w.short({ asOf: '2026-06-10' });
  w.must('project_set_status', { projectId: w.projectId, status: 'active' });
  w.store.db.prepare("UPDATE time_entry SET status = 'approved' WHERE workspace_id = ?").run(w.workspaceId);
  getOk(w.say({ costMinor: 5000 }));
  w.must('project_set_status', { projectId: w.projectId, status: 'closed' });
  assert.deepEqual(before, [20, 30, 480000, 320000]);
  assert.deepEqual(w.short({ asOf: '2026-06-10' }), before);
  assert.deepEqual([w.short(), w.end().remainingOtherMinor], [[0, 10, 160000, 640000], 0]);
});

test('the phase values an hour by its own average, and what is known past the budget is said without the hour value', () => {
  const w = world('own', { budgetMinor: 100000 });
  const phase = w.must('project_phase_add', { projectId: w.projectId, name: 'Bau' }).phase.id;
  getOk(w.say({ hours: 5 }));
  w.spend(120000, '2026-07-01');
  assert.deepEqual([w.end().finalCostMinor, w.end().overBudget], [null, true]);
  approvedEntry(w, 600);
  w.must('time_log', { userId: 'user-f', projectId: w.projectId, phaseId: phase, startedAt: '2026-06-10T09:00:00.000Z', minutes: 60 });
  w.store.db.prepare('UPDATE time_entry SET rate_minor = 8000 WHERE phase_id = ?').run(phase);
  getOk(w.say({ phaseId: phase, hours: 1 }));
  const row = w.call('project_budget_actual', { projectId: w.projectId }).phases[0];
  assert.equal(row.forecast.remainingTimeMinor, row.actualCostMinor, 'one more hour like the one booked');
  assert.notEqual(row.forecast.remainingTimeMinor, w.end().remainingTimeMinor / 5);
});

test('an order, its goods and its bill, matched, corrected or voided, leave the figure in the end alone', () => {
  const w = world('orders');
  const supplierContactId = (w.vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Holz Erfunden AG' }).contact.id);
  const locationId = w.must('stock_location_upsert', { name: 'Lager' }).location.id;
  const order = (qty) => {
    const po = w.must('po_upsert', { supplierContactId, lines: [{ description: 'Balken', qty, unitPriceRappen: 10000, taxCode: 'none', projectId: w.projectId }] });
    w.must('po_send', { poId: po.poId });
    w.must('receipt_record', { poId: po.poId, locationId, lines: [{ poLineId: po.lines[0].id, qty }] });
    return po.poId;
  };
  const now = () => { const f = w.end(); return [f.remainingOtherMinor, f.finalCostMinor, f.otherSinceMinor]; };
  const [a, b] = [order(4), order(4)];
  getOk(w.say({ costMinor: 60000 }));
  assert.deepEqual(now(), [60000, 140000, 0]);
  const billId = w.spend(40000, '2026-07-15').vendorBillId;
  const match = (poId) => { const r = w.must('match_three_way_create', { billId, poId }); return r.matchId ?? r.match.id; };
  const wrong = match(b);
  assert.deepEqual(now(), [60000, 140000, 0]);
  w.must('match_three_way_reverse', { matchId: wrong });
  match(a);
  assert.deepEqual(now(), [60000, 140000, 0]);
  w.must('void_vendor_bill', { vendorBillId: billId, reason: 'falsch erfasst' });
  assert.deepEqual(now(), [60000, 140000, 0]);
  order(5);
  assert.deepEqual(now(), [10000, 140000, 50000]);
});

test('new expense claims and credits use up what is still to come', () => {
  const w = world('claims');
  getOk(w.say({ costMinor: 60000 }));
  const vendorId = (w.vendor = w.must('create_contact', { partyRole: 'vendor', name: 'Lea Beispiel' }).contact.id);
  const employeeId = w.must('hr_employee_upsert', { employee: { firstName: 'Lea', lastName: 'Beispiel', employmentPct: 80, startsOn: '2026-01-01', contactId: vendorId } }).employeeId;
  const { claimId } = w.must('expense_claim_create', { employeeId, title: 'Fahrten' });
  w.must('expense_line_upsert', { claimId, line: { expenseDate: '2026-07-03', category: 'travel', amountMinor: 3000, projectId: w.projectId } });
  w.must('expense_claim_submit', { claimId });
  w.store.db.prepare("UPDATE expense_claim SET created_by = 'x' WHERE id = ?").run(claimId);
  w.must('expense_claim_approve', { claimId, confirm: true, confirmNotClaimant: true });
  assert.equal(w.end().remainingOtherMinor, 57000);
  w.must('expense_claim_reverse', { claimId });
  assert.equal(w.end().remainingOtherMinor, 60000);
  const billId = w.spend(50000, '2026-07-10').vendorBillId;
  const vc = w.must('create_vendor_credit', { creditDate: '2026-07-12', amountMinor: 20000, correctsBillId: billId });
  w.must('post_vendor_credit', { vendorCreditId: vc.vendorCreditId });
  assert.deepEqual([w.end().remainingOtherMinor, w.end().finalCostMinor], [30000, 60000], 'the new bill brought 300');
});

test('several estimates in one moment: the one typed last counts', () => {
  const w = world('same-moment');
  for (let i = 1; i <= 12; i += 1) getOk(w.say({ hours: i }));
  assert.equal(w.end().remainingHours, 12);
});

test('the forecast follows the settings of the budget, and a missing exchange rate is named', () => {
  const w = world('basis');
  approvedEntry(w, 600, '2026-06-01');
  w.store.db.prepare('UPDATE time_entry SET cost_rate_minor = 9000').run();
  getOk(w.say({ hours: 10 }));
  assert.equal(w.end().finalCostMinor, 320000);
  w.set('projects.budget_basis', 'cost');
  assert.deepEqual([w.end().remainingTimeMinor, w.end().finalCostMinor], [90000, 180000], 'at the cost rate, like the budget');

  const m = world('no-rate');
  approvedEntry(m, 60, '2026-06-01');
  const abroad = m.must('time_log', { userId: 'user-f', projectId: m.projectId, startedAt: '2026-05-01T09:00:00.000Z', minutes: 60 }).entry.id;
  m.store.db.prepare("UPDATE time_entry SET rate_currency = 'EUR' WHERE id = ?").run(abroad);
  m.must('costing_budget_plan_set', { projectId: m.projectId, period: 'month' });
  getOk(m.say({ hours: 3 }));
  const r = getOk(m.call('project_budget_actual', { projectId: m.projectId }));
  assert.deepEqual([r.forecast, r.forecastMissingRates], [undefined, [abroad]]);
});

test('an entry that lowers the cost shows as moved, and a done phase needs no estimate', () => {
  const w = world('lower');
  w.set('ledger.project_on_line', 'on');
  getOk(w.say({ costMinor: 60000 }));
  getOk(postEntry(w.ctx, { idempotencyKey: key('pe'), date: '2026-07-10', source: 'manual', description: 'Rückvergütung', lines: [{ account: accountId(w.ctx, '1020'), debit: 20000 }, { account: accountId(w.ctx, '6500'), credit: 20000, project: w.projectId }] }));
  assert.deepEqual([w.end().remainingOtherMinor, w.end().finalCostMinor, w.end().otherSinceMinor], [80000, 60000, -20000]);
  const [a, b, c] = ['Planung', 'Bau', 'Abnahme'].map((name) => w.must('project_phase_add', { projectId: w.projectId, name }).phase.id);
  getOk(w.say({ phaseId: a, hours: 1 }));
  w.must('project_phase_done', { phaseId: b });
  assert.deepEqual(w.end().phasesWithoutEstimate, [c]);
});
