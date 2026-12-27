/**
 * A07 r-due-calendar, r-due-date and r-due-extend (owner's pick, 12.12.2026), and the critic of the same day.
 *
 * 1. ONE due date, `vatStatutoryDueDate`, under the workspace setting `vat.due_rule`: `earliest` (default, the
 *    earlier of period end + 60 days and the last day of the second month after it), `estv_calendar` (the month
 *    end) and `days_60` (the literal law), for every period kind, the leap year and a period not ending on a
 *    month end. Weekends are never shifted. Every reader agrees (the G22 checklist rules, `vat_periods`, A40).
 * 2. `vat_periods` carries statutoryDueDate, extension, dueDate, dueState and interestFrom.
 * 3. `vat_due_extend`: an OPTIONAL reason (D204), a real calendar date after the statutory one, append-only
 *    history, audited, idempotent on its key (a changed request under a used key is refused), refused on a filed
 *    period and without `vat_file`, the table refuses UPDATE and DELETE, §H-TENANT.
 * 4. The extension covers the FILING only: the payment items keep the statutory date (matched by rule, also on a
 *    run whose persisted dates came from another rule), the Übersicht row stays and says `extended` between the
 *    two dates, and the liquidity forecast ignores it.
 *
 * Synthetic workspaces in memory; no real data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { vatStatutoryDueDate, vatDueState } from '../../dist/core/vat/index.js';
import { resolveDueDates, VAT_PERIOD_TEMPLATE } from '../../dist/core/checklists/index.js';
import { vatObligations } from '../../dist/core/liquidity/vat.js';

function world({ at = '2026-11-20T09:00:00.000Z', method = 'effektiv', store, ids } = {}) {
  const clock = fixedClock(at);
  const deps = { store: store ?? new SqliteStore({ clock }), clock, ids: ids ?? sequenceIdGen(), actor: 'studio' };
  const { workspaceId } = getAction('create_workspace').run(deps, { name: 'Frist AG', idempotencyKey: `ws-${Math.random()}` });
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const cfg = call('vat_configure', {
    method,
    timing: 'soll',
    registered: true,
    idempotencyKey: 'cfg',
    ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}),
  });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  return { deps, workspaceId, call };
}

function setRule(w, value, tag = value) {
  const r = w.call('settings_set', { key: 'vat.due_rule', value, idempotencyKey: `rule-${tag}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

// --- 1. the rule ------------------------------------------------------------------------------------

// [periodEnd, earliest, estv_calendar, days_60]
const TABLE = [
  ['2026-03-31', '2026-05-30', '2026-05-31', '2026-05-30'], // Q1
  ['2026-06-30', '2026-08-29', '2026-08-31', '2026-08-29'], // Q2, H1
  ['2026-09-30', '2026-11-29', '2026-11-30', '2026-11-29'], // Q3
  ['2026-12-31', '2027-02-28', '2027-02-28', '2027-03-01'], // Q4, H2, a year (common year)
  ['2025-12-31', '2026-02-28', '2026-02-28', '2026-03-01'], // a year (Art. 35a)
  ['2027-12-31', '2028-02-29', '2028-02-29', '2028-02-29'], // leap year: both readings meet on 29.02.
  ['2023-12-31', '2024-02-29', '2024-02-29', '2024-02-29'], // leap year
  ['2028-12-31', '2029-02-28', '2029-02-28', '2029-03-01'], // the year after a leap year
  ['2026-01-31', '2026-03-31', '2026-03-31', '2026-04-01'], // a month (Art. 35 Abs. 1bis)
  ['2026-11-30', '2027-01-29', '2027-01-31', '2027-01-29'], // a month
  ['2026-03-15', '2026-05-14', '2026-05-31', '2026-05-14'], // a period not ending on a month end
];

test('every rule, every period kind, the leap year and a mid-month end', () => {
  for (const [end, earliest, calendar, days60] of TABLE) {
    assert.equal(vatStatutoryDueDate(end), earliest, `default ${end}`);
    assert.equal(vatStatutoryDueDate(end, 'earliest'), earliest, `earliest ${end}`);
    assert.equal(vatStatutoryDueDate(end, 'estv_calendar'), calendar, `estv_calendar ${end}`);
    assert.equal(vatStatutoryDueDate(end, 'days_60'), days60, `days_60 ${end}`);
    // `earliest` is never later than either reading.
    assert.ok(earliest <= calendar && earliest <= days60, end);
  }
});

test('a Saturday due date stays on Saturday (no weekend or holiday shift)', () => {
  // 29.08.2026 is a Saturday: Q2 by the default rule.
  assert.equal(new Date('2026-08-29T00:00:00Z').getUTCDay(), 6);
  assert.equal(vatStatutoryDueDate('2026-06-30'), '2026-08-29');
  // 28.02.2026 is a Saturday: Q4/2025 by the default rule.
  assert.equal(new Date('2026-02-28T00:00:00Z').getUTCDay(), 6);
  assert.equal(vatStatutoryDueDate('2025-12-31'), '2026-02-28');
});

test('the G22 checklist rules read the same function, with the rule passed through', () => {
  for (const [end, earliest, calendar, days60] of TABLE.slice(0, 4)) {
    const due = resolveDueDates(VAT_PERIOD_TEMPLATE.items, end);
    assert.equal(due.get('eportal_filed'), earliest, end);
    assert.equal(due.get('settlement_booked'), earliest, end);
    assert.equal(resolveDueDates(VAT_PERIOD_TEMPLATE.items, end, 'vat_period', 'estv_calendar').get('eportal_filed'), calendar, end);
    assert.equal(resolveDueDates(VAT_PERIOD_TEMPLATE.items, end, 'vat_period', 'days_60').get('settlement_booked'), days60, end);
  }
});

test('the workspace setting reaches vat_periods, and an unknown value is refused by the setting', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  const q3 = () => w.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3').statutoryDueDate;
  assert.equal(q3(), '2026-11-29');
  setRule(w, 'estv_calendar');
  assert.equal(q3(), '2026-11-30');
  setRule(w, 'days_60');
  assert.equal(q3(), '2026-11-29');
  const bad = w.call('settings_set', { key: 'vat.due_rule', value: 'latest', idempotencyKey: 'rule-bad' });
  assert.equal(bad.ok, false);
});

test('the state: the statutory date leads; extended between the two dates; overdue after either', () => {
  const base = { statutoryDueDate: '2026-11-29', extendedUntil: null, filed: false, windowDays: 14 };
  assert.equal(vatDueState({ ...base, asOf: '2026-11-30' }), 'overdue');
  assert.equal(vatDueState({ ...base, asOf: '2026-11-29' }), 'due_soon');
  assert.equal(vatDueState({ ...base, asOf: '2026-11-15' }), 'due_soon');
  assert.equal(vatDueState({ ...base, asOf: '2026-11-14' }), null);
  const ext = { ...base, extendedUntil: '2027-02-28' };
  // Before the statutory date the payment is still due then: due soon inside the window, else extended.
  assert.equal(vatDueState({ ...ext, asOf: '2026-11-20' }), 'due_soon');
  assert.equal(vatDueState({ ...ext, asOf: '2026-11-01' }), 'extended');
  // Between the two dates: extended (interest runs), never quiet.
  assert.equal(vatDueState({ ...ext, asOf: '2026-12-12' }), 'extended');
  assert.equal(vatDueState({ ...ext, asOf: '2027-02-28' }), 'extended');
  // After the extension: overdue.
  assert.equal(vatDueState({ ...ext, asOf: '2027-03-01' }), 'overdue');
  assert.equal(vatDueState({ ...base, asOf: '2026-12-12', filed: true }), null);
});

// --- 2. vat_periods -----------------------------------------------------------------------------------

test('vat_periods carries the statutory date, the filing date in force, the state and the interest date', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  const r = w.call('vat_periods', { year: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const by = Object.fromEntries(r.periods.map((p) => [p.label, p]));
  assert.equal(by['2026-Q3'].statutoryDueDate, '2026-11-29');
  assert.equal(by['2026-Q3'].filingDueDate, '2026-11-29');
  assert.equal(by['2026-Q3'].dueState, 'overdue');
  assert.equal(by['2026-Q3'].interestFrom, '2026-11-29');
  assert.equal(by['2026-Q3'].extension, null);
  assert.equal(by['2026-Q4'].statutoryDueDate, '2027-02-28');
  assert.equal(by['2026-Q4'].dueState, null);
  assert.equal(by['2026-Q1'].statutoryDueDate, '2026-05-30');
});

test('vat_periods under Saldo: H1 29.08., H2 28.02. of the next year (default earliest)', () => {
  const w = world({ at: '2026-08-20T09:00:00.000Z', method: 'saldo' });
  const r = w.call('vat_periods', { year: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const by = Object.fromEntries(r.periods.map((p) => [p.label, p]));
  assert.equal(by['2026-H1'].statutoryDueDate, '2026-08-29');
  assert.equal(by['2026-H1'].dueState, 'due_soon');
  assert.equal(by['2026-H2'].statutoryDueDate, '2027-02-28');
});

// --- 3. vat_due_extend -------------------------------------------------------------------------------

test('an extension: no reason needed (D204), a later real date, then vat_periods answers both dates', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  const notLater = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2026-11-29', idempotencyKey: 'e1' });
  assert.equal(notLater.ok, false);
  assert.equal(notLater.error, 'extension_not_later');
  const notADay = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-30', idempotencyKey: 'e1b' });
  assert.equal(notADay.ok, false);
  assert.equal(notADay.error, 'invalid_input');
  assert.equal(notADay.field, 'extendedUntil');

  const set = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', idempotencyKey: 'e2' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(set.statutoryDueDate, '2026-11-29');
  assert.equal(set.filingDueDate, '2027-02-28');
  assert.equal(set.interestFrom, '2026-11-29');
  assert.equal(set.extension.reason, null);
  const blank = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', reason: '  ', idempotencyKey: 'e3' });
  assert.equal(blank.ok, true, JSON.stringify(blank));
  assert.equal(blank.extension.reason, null);
  const noted = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', reason: 'Fristerstreckung ESTV', idempotencyKey: 'e4' });
  assert.equal(noted.extension.reason, 'Fristerstreckung ESTV');

  const q3 = w.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3');
  assert.equal(q3.statutoryDueDate, '2026-11-29');
  assert.equal(q3.filingDueDate, '2027-02-28');
  assert.equal(q3.dueState, 'extended');
  assert.equal(q3.extension.extendedUntil, '2027-02-28');
});

test('set, change and remove are three rows and three audit entries; nothing is edited', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', reason: 'erste Verfügung', idempotencyKey: 'a' }).ok, true);
  const change = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', idempotencyKey: 'b' });
  assert.equal(change.ok, true);
  assert.equal(change.history.length, 2);
  const removed = w.call('vat_due_extend', { period: '2026-Q3', remove: true, idempotencyKey: 'c' });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.extension, null);
  assert.equal(removed.filingDueDate, '2026-11-29');
  assert.deepEqual(
    removed.history.map((h) => [h.action, h.extendedUntil, h.reason]),
    [
      ['set', '2027-01-31', 'erste Verfügung'],
      ['set', '2027-02-28', null],
      ['remove', null, null],
    ],
  );
  const rows = w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM vat_due_extension WHERE workspace_id = ?').get(w.workspaceId);
  assert.equal(rows.n, 3);
  const audit = w.deps.store.db
    .prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vat_due_extension' ORDER BY rowid")
    .all(w.workspaceId)
    .map((r) => r.action);
  assert.deepEqual(audit, ['update', 'update', 'archive']);
  const again = w.call('vat_due_extend', { period: '2026-Q3', remove: true, idempotencyKey: 'd' });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'no_extension');
});

test('the table refuses UPDATE and DELETE', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', idempotencyKey: 'u' }).ok, true);
  assert.throws(() => w.deps.store.db.prepare("UPDATE vat_due_extension SET extended_until = '2027-12-31'").run(), /append_only/);
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM vat_due_extension').run(), /append_only/);
});

test('a key replays the same request and appends nothing; a changed request under it is refused; a filed period refuses', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  const one = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', reason: 'ESTV', idempotencyKey: 'k' });
  const two = w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', reason: 'ESTV', idempotencyKey: 'k' });
  assert.deepEqual(two, one);
  for (const changed of [
    { period: '2026-Q3', extendedUntil: '2027-01-31', reason: 'ESTV' },
    { period: '2026-Q3', extendedUntil: '2027-02-28', reason: 'andere' },
    { period: '2026-Q4', extendedUntil: '2027-04-30', reason: 'ESTV' },
    { period: '2026-Q3', remove: true, reason: 'ESTV' },
  ]) {
    const r = w.call('vat_due_extend', { ...changed, idempotencyKey: 'k' });
    assert.equal(r.ok, false, JSON.stringify(changed));
    assert.equal(r.error, 'idempotency_key_conflict', JSON.stringify(r));
  }
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM vat_due_extension').get().n, 1);

  assert.equal(w.call('vat_mark_filed', { period: '2026-Q2', idempotencyKey: 'f' }).ok, true);
  const filed = w.call('vat_due_extend', { period: '2026-Q2', extendedUntil: '2026-12-31', idempotencyKey: 'k2' });
  assert.equal(filed.ok, false);
  assert.equal(filed.error, 'period_filed');
  const q2 = w.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q2');
  assert.equal(q2.dueState, null);
});

test('vat_due_extend needs vat_file: a role without it is refused at the boundary and nothing is written', async () => {
  const { freshDeps, mintWorkspace } = await import('../api/support.mjs');
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Recht GmbH', 'perm-ws');
  const run = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  assert.equal(run('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'perm-cfg' }).ok, true);
  const roleOf = (capabilities, k) => {
    const r = run('define_role', { name: `Frist ${k}`, capabilities, idempotencyKey: `perm-role-${k}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.roleId;
  };
  const readOnly = roleOf(['read_books', 'read_vat'], 'read');
  const filer = roleOf(['read_books', 'read_vat', 'vat_file'], 'file');
  assert.equal(run('invite_member', { email: 'frist@muster.ch', role: readOnly, idempotencyKey: 'perm-invite' }).ok, true);
  const seat = run('list_members', {}).members.find((m) => m.actorId === 'agent');
  assert.ok(seat, 'the agent is seated');
  const asAgent = (role, k) => {
    deps.actor = 'studio';
    assert.equal(run('set_role', { memberId: seat.memberId, role }).ok, true);
    deps.actor = 'agent';
    return run('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', idempotencyKey: `perm-${k}` });
  };
  const refused = asAgent(readOnly, 'r');
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'permission_denied');
  assert.match(JSON.stringify(refused), /vat_file/);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM vat_due_extension WHERE workspace_id = ?').get(workspaceId).n, 0);
  assert.equal(asAgent(filer, 'f').ok, true);
});

test('§H-TENANT: another workspace in the same store never sees the extension', () => {
  const a = world({ at: '2026-12-12T09:00:00.000Z' });
  const b = world({ at: '2026-12-12T09:00:00.000Z', store: a.deps.store, ids: a.deps.ids });
  assert.equal(a.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-02-28', idempotencyKey: 't' }).ok, true);
  const q3b = b.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3');
  assert.equal(q3b.extension, null);
  assert.equal(q3b.dueState, 'overdue');
  // The same key in the other workspace is its own write.
  assert.equal(b.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', idempotencyKey: 't' }).ok, true);
  assert.equal(a.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3').extension.extendedUntil, '2027-02-28');
});

// --- 4. the extension covers the filing only -----------------------------------------------------------

const FILING = ['eportal_filed', 'period_locked'];
const PAYMENT = ['vat_settled', 'settlement_booked'];

function dueRows(w) {
  const listed = w.call('attention_list', { queueId: 'checklist_items_due', limit: 50 });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  return listed.items;
}

function startQ3(w, tag) {
  const run = w.call('checklist_start', { templateId: 'vat_period', period: '2026-Q3', idempotencyKey: `start-${tag}` });
  assert.equal(run.ok, true, JSON.stringify(run));
  return new Map(run.items.map((i) => [i.runItemId, i.itemId]));
}

test('the payment items keep the statutory date, the filing items move; the Übersicht row stays and says extended', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  assert.equal(w.call('settings_set', { key: 'checklists.attention_window_days', value: 90, idempotencyKey: 'win' }).ok, true);
  const itemOf = startQ3(w, 'a');
  assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', idempotencyKey: 'x' }).ok, true);
  const rows = dueRows(w);
  const byItem = new Map(rows.map((r) => [itemOf.get(r.entityId), r]));
  for (const id of PAYMENT) {
    assert.equal(byItem.get(id)?.dueAt, '2026-11-29', `${id} keeps the statutory date`);
    assert.equal(byItem.get(id)?.urgency, 'overdue', `${id} is overdue: interest runs`);
  }
  for (const id of FILING) {
    assert.equal(byItem.get(id)?.dueAt, '2027-01-31', `${id} moves to the extension`);
    assert.equal(byItem.get(id)?.urgency, 'due', id);
  }
  // The MWST row: present, the statutory date, the extension beside it, state extended.
  const vatRow = rows.find((r) => r.titleParams.vatDueDate !== undefined);
  assert.ok(vatRow, 'the MWST row is present between the two dates');
  assert.equal(vatRow.titleParams.vatDueDate, '2026-11-29');
  assert.equal(vatRow.titleParams.vatExtendedUntil, '2027-01-31');
  assert.equal(vatRow.titleParams.vatDueState, 'extended');
});

test('a run whose persisted dates came from another rule moves its filing items by RULE; payment follows the CURRENT rule', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  assert.equal(w.call('settings_set', { key: 'checklists.attention_window_days', value: 90, idempotencyKey: 'win' }).ok, true);
  setRule(w, 'days_60');
  const itemOf = startQ3(w, 'old'); // persisted at 2026-11-29 (period end + 60 days)
  setRule(w, 'estv_calendar'); // the statutory date is now 2026-11-30: no persisted date equals it
  assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', idempotencyKey: 'x' }).ok, true);
  const byItem = new Map(dueRows(w).map((r) => [itemOf.get(r.entityId), r]));
  for (const id of FILING) assert.equal(byItem.get(id)?.dueAt, '2027-01-31', id);
  // Derived at read time (round 2 of the critic): never the stored 2026-11-29.
  for (const id of PAYMENT) assert.equal(byItem.get(id)?.dueAt, '2026-11-30', id);
});

// Round 2 of the critic: a stored copy of a date drifted from its source. Change vat.due_rule on an OPEN run and
// every reader agrees: the run's items (checklist_get and the attention rows), the Übersicht row facts, urgency
// and the /mwst period row. 30.11.2026 tells the rules apart: earliest and days_60 put Q3 on 29.11. (overdue),
// estv_calendar on 30.11. (due today).
for (const [rule, statutory, overdue] of [
  ['earliest', '2026-11-29', true],
  ['estv_calendar', '2026-11-30', false],
  ['days_60', '2026-11-29', true],
]) {
  test(`vat.due_rule = ${rule} on an open run: items, row facts, urgency and vat_periods agree; an extension moves the filing only`, () => {
    const w = world({ at: '2026-11-30T09:00:00.000Z' });
    assert.equal(w.call('settings_set', { key: 'checklists.attention_window_days', value: 90, idempotencyKey: 'win' }).ok, true);
    // Started under another rule, so the stored dates differ from at least one of the three.
    setRule(w, rule === 'estv_calendar' ? 'days_60' : 'estv_calendar', 'start');
    const itemOf = startQ3(w, rule);
    setRule(w, rule);
    const check = (filingDate) => {
      // The same key replays the start and answers the run id.
      const runId = w.call('checklist_start', { templateId: 'vat_period', period: '2026-Q3', idempotencyKey: `start-${rule}` }).runId;
      const view = w.call('checklist_get', { runId });
      assert.equal(view.ok, true, JSON.stringify(view));
      const rows = dueRows(w);
      const byItem = new Map(rows.map((r) => [itemOf.get(r.entityId), r]));
      for (const id of PAYMENT) {
        assert.equal(byItem.get(id)?.dueAt, statutory, `${rule} ${id} attention`);
        assert.equal(byItem.get(id)?.urgency, overdue ? 'overdue' : 'due', `${rule} ${id} urgency`);
        assert.equal(view.items.find((i) => i.itemId === id).dueAt, statutory, `${rule} ${id} checklist_get`);
      }
      for (const id of FILING) {
        assert.equal(byItem.get(id)?.dueAt, filingDate, `${rule} ${id} attention`);
        assert.equal(view.items.find((i) => i.itemId === id).dueAt, filingDate, `${rule} ${id} checklist_get`);
      }
      const vatRow = rows.find((r) => r.titleParams.vatDueDate !== undefined);
      assert.equal(vatRow.titleParams.vatDueDate, statutory, `${rule} row date`);
      const q3 = w.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3');
      assert.equal(q3.statutoryDueDate, statutory, `${rule} vat_periods`);
      assert.equal(q3.filingDueDate, filingDate, `${rule} vat_periods filing`);
      assert.equal(vatRow.titleParams.vatDueState, q3.dueState, `${rule} the row and /mwst say the same state`);
      return q3;
    };
    const plain = check(statutory);
    assert.equal(plain.dueState, overdue ? 'overdue' : 'due_soon');
    // An extension after the rule change: the filing items move, the payment items stay.
    assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', idempotencyKey: `x-${rule}` }).ok, true);
    const extended = check('2027-01-31');
    assert.equal(extended.dueState, overdue ? 'extended' : 'due_soon');
  });
}

// D269 (engine-book-day): "overdue or not" is a day decision, read at read time on the BOOK's day. 23:30 UTC on
// 29.11.2026 is 00:30 on 30.11. in Zurich: Q3 (due 29.11. under `earliest`) is overdue there, and still due today
// in a book on `time.zone = UTC` (develop's answer). `vat_periods` and the Übersicht row say the same.
for (const [zone, state] of [
  ['Europe/Zurich', 'overdue'],
  ['UTC', 'due_soon'],
]) {
  test(`the due state is judged on the book's day: ${zone} at 23:30 UTC on the due date says ${state}`, () => {
    const w = world({ at: '2026-11-29T23:30:00.000Z' });
    if (zone === 'UTC') assert.equal(w.call('settings_set', { key: 'time.zone', value: zone, idempotencyKey: 'tz' }).ok, true); // Zurich is the default
    assert.equal(w.call('settings_set', { key: 'checklists.attention_window_days', value: 90, idempotencyKey: 'win' }).ok, true);
    startQ3(w, `tz-${zone}`);
    const q3 = w.call('vat_periods', { year: '2026' }).periods.find((p) => p.label === '2026-Q3');
    assert.equal(q3.statutoryDueDate, '2026-11-29');
    assert.equal(q3.dueState, state, `${zone} vat_periods`);
    const vatRow = dueRows(w).find((r) => r.titleParams.vatDueDate !== undefined);
    assert.equal(vatRow.titleParams.vatDueState, state, `${zone} the Übersicht row`);
  });
}

test('the liquidity forecast ignores an extension: the MWST debit stays on the statutory date', () => {
  const w = world({ at: '2026-10-05T09:00:00.000Z' });
  const ctx = { store: w.deps.store, clock: w.deps.clock, ids: w.deps.ids, workspaceId: w.workspaceId, actor: 'studio' };
  const before = vatObligations(ctx, '2026-10-05', '2027-01-03').periods.find((p) => p.label === '2026-Q3');
  assert.equal(before.dueDate, '2026-11-29'); // VatPeriodObligation.dueDate: the liquidity debit date
  assert.equal(w.call('vat_due_extend', { period: '2026-Q3', extendedUntil: '2027-01-31', idempotencyKey: 'liq' }).ok, true);
  const after = vatObligations(ctx, '2026-10-05', '2027-01-03').periods.find((p) => p.label === '2026-Q3');
  assert.equal(after.dueDate, '2026-11-29');
});

test('vat_period_checks: counts, and a paged Ziffer drill on an empty period', () => {
  const w = world({ at: '2026-12-12T09:00:00.000Z' });
  const r = w.call('vat_period_checks', { periodStart: '2026-07-01', periodEnd: '2026-09-30' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.withoutReceipt.count, 0);
  assert.deepEqual(r.withoutReceipt.entryIds, []);
  assert.equal(r.openBankLines.count, 0);
  assert.equal(r.drill, null);
  const bad = w.call('vat_period_checks', { periodStart: '2026-07-01', periodEnd: '2026-09-30', limit: 500 });
  assert.equal(bad.ok, false);
});

test('vat_periods names the day a period was marked as filed, on the calendar of the book; an open one has none', () => {
  const store = new SqliteStore({ clock: fixedClock('2026-08-14T22:30:00.000Z') });
  const w = world({ at: '2026-08-14T22:30:00.000Z', store });
  const filedOn = (deps, label) =>
    getAction('vat_periods').run(deps, { workspaceId: w.workspaceId, year: '2026' }).periods.find((p) => p.label === label).filedOn;
  assert.equal(filedOn(w.deps, '2026-Q2'), null);
  assert.equal(w.call('vat_mark_filed', { period: '2026-Q2', idempotencyKey: 'filed-on' }).ok, true);
  // Read weeks later: the day of the act, not of the reading, and Zurich was past midnight already.
  const later = { ...w.deps, clock: fixedClock('2026-09-20T09:00:00.000Z') };
  assert.equal(filedOn(later, '2026-Q2'), '2026-08-15');
  assert.equal(filedOn(later, '2026-Q1'), null);
  // Months locked on different days (an older book): the period was filed when the last of them was.
  store.db.prepare("UPDATE period_lock SET locked_at = '2026-07-20T09:00:00.000Z' WHERE workspace_id = ? AND period = '2026-04'").run(w.workspaceId);
  assert.equal(filedOn(later, '2026-Q2'), '2026-08-15');
  // §H-TENANT: another company in the same store filed the same period on another day, and filed Q1 as well.
  const other = world({ at: '2026-08-25T09:00:00.000Z', store, ids: w.deps.ids });
  for (const period of ['2026-Q1', '2026-Q2']) assert.equal(other.call('vat_mark_filed', { period, idempotencyKey: `other-${period}` }).ok, true);
  assert.equal(filedOn(later, '2026-Q2'), '2026-08-15');
  assert.equal(filedOn(later, '2026-Q1'), null);
});
