// @ts-nocheck
// D243 R02, the Tagesabschluss: the posting guard, steps, Z report and its numbers, reopen, mandatory close, the
// reminder, the checklists, the year-end protocol, the reports. SYNTHETIC DATA ONLY: every name and figure is
// invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { cashCountDueProvider, countPeriodStart, evaluateCashCheck } from '../../dist/core/cash/index.js';
import { postingGuardNames } from '../../dist/core/ledger/postingGuards.js';
import { checklistTemplate } from '../../dist/core/checklists/canon/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
const n = (db, sql, ...a) => db.prepare(sql).get(...a).n;
const DAY = '2026-07-15';

function world(name = 'Beispiel Laden GmbH', key = 'ws', shared) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const h = { ...deps, actor: 'studio' };
  const set = (k, value) => {
    const r = call(h, workspaceId, 'settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const post = (date, lines, k) => call(h, workspaceId, 'post_entry', { date, source: 'manual', description: 'Testbuchung', lines, idempotencyKey: k });
  const fund = (minor, date = DAY, k = `fund-${minor}-${date}`) => {
    const r = post(date, [
      { account: accId('1000'), debit: minor },
      { account: accId('1020'), credit: minor },
    ], k);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, workspaceId, accId, h, set, post, fund, ctx };
}

test('the closed-day guard is a registered posting guard', () => {
  assert.ok(postingGuardNames().includes('cash_day_close'));
});

test('ka-close-day: after a close nothing posts on that Kasse for that day; other accounts and days are untouched', () => {
  const t = world();
  t.fund(20_000);
  const close = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 20_000, idempotencyKey: 'cl1' });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.zNumber, 1);
  const blocked = t.post(DAY, [{ account: t.accId('1000'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'p-blocked');
  assert.equal(blocked.error, 'cash_day_closed');
  const otherAccounts = t.post(DAY, [{ account: t.accId('6700'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'p-other');
  assert.equal(otherAccounts.ok, true, 'an entry without the Kasse account is untouched');
  const otherDay = t.post('2026-07-16', [{ account: t.accId('1000'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'p-nextday');
  assert.equal(otherDay.ok, true, 'the next day still books');
  const recount = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 1, idempotencyKey: 'cc' });
  assert.equal(recount.error, 'cash_day_closed');
  const again = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 20_000, idempotencyKey: 'cl2' });
  assert.equal(again.error, 'day_already_closed');
  // §H-TENANT: another workspace's Kasse on the same day books freely.
  const o = world('Andere Firma AG', 'ws-2', t.deps);
  assert.equal(o.post(DAY, [{ account: o.accId('1000'), debit: 100 }, { account: o.accId('1020'), credit: 100 }], 'o1').ok, true);
  const days = call(t.h, t.workspaceId, 'list_cash_days');
  assert.equal(days.closed.length, 1);
  assert.deepEqual(days.closed[0].zNumbers, [1]);
  assert.equal(call(t.h, o.workspaceId, 'list_cash_days').closed.length, 0);
});

test('ka-close-day (critic 2511-13 A): a posting dated BEFORE a closed day is refused, the frozen Z balance holds', () => {
  const t = world();
  const kasse = t.accId('1000');
  const balanceOn = (day) =>
    t.deps.store.db
      .prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
                 WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`)
      .get(t.workspaceId, kasse, day).b;
  t.fund(20_000);
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 20_000, idempotencyKey: 'cl' }).ok, true);
  const out = t.post('2026-07-14', [{ account: t.accId('6700'), debit: 5_000 }, { account: kasse, credit: 5_000 }], 'back-out');
  assert.equal(out.error, 'cash_day_closed', JSON.stringify(out));
  assert.equal(out.day, DAY, 'the refusal names the closed day');
  assert.equal(out.postingDate, '2026-07-14');
  assert.match(out.reason, /today/);
  const into = t.post('2026-07-01', [{ account: kasse, debit: 777 }, { account: t.accId('1020'), credit: 777 }], 'back-in');
  assert.equal(into.error, 'cash_day_closed');
  assert.equal(balanceOn(DAY), 20_000, 'the closed day still balances to its Z report');
  assert.equal(t.post('2026-07-14', [{ account: t.accId('6700'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'back-other').ok, true, 'other accounts untouched');
  assert.equal(t.post('2026-07-16', [{ account: t.accId('6700'), debit: 5_000 }, { account: kasse, credit: 5_000 }], 'today').ok, true, 'dated after the close it books');
  // Reopened, the day no longer freezes the dates before it.
  assert.equal(call(t.h, t.workspaceId, 'reopen_cash_day', { day: DAY, reason: 'Beleg vom Vortag nachgetragen', idempotencyKey: 'ro' }).ok, true);
  assert.equal(t.post('2026-07-14', [{ account: t.accId('6700'), debit: 100 }, { account: kasse, credit: 100 }], 'after-reopen').ok, true);
});

test('ka-close-day: a reversal dated on a closed day is refused, dated today it books', () => {
  const t = world();
  t.fund(10_000);
  const kasse = t.accId('1000');
  const moved = t.post(DAY, [{ account: t.accId('6700'), debit: 300 }, { account: kasse, credit: 300 }], 'mv');
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const count = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 9_500, idempotencyKey: 'c1' });
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, idempotencyKey: 'cl1' }).ok, true);
  const onDay = call(t.h, t.workspaceId, 'reverse_entry', { entryId: moved.entryId, date: DAY, idempotencyKey: 'r1' });
  assert.equal(onDay.error, 'cash_day_closed');
  const today = call(t.h, t.workspaceId, 'reverse_entry', { entryId: moved.entryId, idempotencyKey: 'r2' });
  assert.equal(today.ok, true, JSON.stringify(today));
  // D248 round 3: the count's own difference entry moves only through reverse_cash_count, which the seal refuses.
  assert.equal(call(t.h, t.workspaceId, 'reverse_entry', { entryId: count.count.differenceEntryId, idempotencyKey: 'r3' }).error, 'owned_by');
  assert.equal(call(t.h, t.workspaceId, 'reverse_cash_count', { countId: count.count.id, reason: 'x', idempotencyKey: 'r4' }).error, 'cash_day_closed');
});

test('ka-close-day: off refuses the close; mandatory refuses a later posting while an earlier day with movement is open', () => {
  const t = world();
  t.set('cash.day_close', 'off');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 0, idempotencyKey: 'x' }).error, 'day_close_off');
  t.set('cash.day_close', 'mandatory');
  t.fund(1_000, '2026-07-13');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: '2026-07-13', countedMinor: 1_000, idempotencyKey: 'm1' }).ok, true);
  t.fund(2_000, '2026-07-14');
  const later = t.post(DAY, [{ account: t.accId('1000'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'm-later');
  assert.equal(later.error, 'cash_previous_day_open');
  assert.equal(later.day, '2026-07-14');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: '2026-07-14', countedMinor: 3_000, idempotencyKey: 'm2' }).ok, true);
  assert.equal(t.post(DAY, [{ account: t.accId('1000'), debit: 100 }, { account: t.accId('1020'), credit: 100 }], 'm-later2').ok, true);
});

test('ka-close-end-count: one step takes the count inline; two steps refuse it and need a stored count', () => {
  const t = world();
  t.fund(5_000);
  t.set('cash.close_steps', 'two');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 5_000, idempotencyKey: 's1' }).error, 'count_inline_not_allowed');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, idempotencyKey: 's2' }).error, 'count_required');
  assert.equal(call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 5_000, idempotencyKey: 's3' }).ok, true);
  const closed = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, idempotencyKey: 's2' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('ka-count-person: under a second person the close needs a confirmed count', () => {
  const t = world();
  t.fund(5_000);
  t.set('cash.count_second_person', true);
  const c = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 5_000, idempotencyKey: 'p1' });
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, idempotencyKey: 'p2' }).error, 'count_not_confirmed');
  assert.equal(call({ ...t.deps, actor: 'owner' }, t.workspaceId, 'confirm_cash_count', { countId: c.count.id, idempotencyKey: 'p3' }).ok, true);
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, idempotencyKey: 'p2' }).ok, true);
});

test('ka-close-z: the Z report is frozen, numbered gapless per Kasse, as PDF and CSV; takings by tender and rate', () => {
  const t = world();
  const cfg = call(t.h, t.workspaceId, 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, asOf: '2026-01-01', idempotencyKey: 'vat' });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  t.fund(10_000, '2026-07-14');
  // A day's cash takings: 108.10 gross at 8.1 %.
  const sale = t.post(DAY, [
    { account: t.accId('1000'), debit: 10_810 },
    { account: t.accId('3200'), credit: 10_000, taxCode: 'UST81' },
    { account: t.accId('2200'), credit: 810 },
  ], 'sale1');
  assert.equal(sale.ok, true, JSON.stringify(sale));
  const z1 = call(t.h, t.workspaceId, 'close_cash_day', { day: '2026-07-14', countedMinor: 10_000, idempotencyKey: 'z1' });
  const z2 = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 20_810, idempotencyKey: 'z2' });
  assert.equal(z1.zNumber, 1);
  assert.equal(z2.zNumber, 2);
  const r = z2.report;
  assert.equal(r.openingMinor, 10_000);
  assert.equal(r.cashInMinor, 10_810);
  assert.equal(r.expectedMinor, 20_810);
  assert.equal(r.countedMinor, 20_810);
  assert.equal(r.differenceMinor, 0);
  assert.deepEqual(r.takingsByTender, [{ tender: 'cash', accountNumber: '1000', amountMinor: 10_810 }]);
  assert.deepEqual(r.takingsByRate, [{ taxCode: 'UST81', baseMinor: 10_000, taxMinor: 810, grossMinor: 10_810 }]);
  const pdf = call(t.h, t.workspaceId, 'cash_z_report', { zNumber: 2, format: 'pdf' });
  assert.equal(pdf.ok, true, JSON.stringify(pdf));
  assert.match(Buffer.from(pdf.contentBase64, 'base64').toString('latin1'), /^%PDF-1\.4/);
  assert.match(Buffer.from(pdf.contentBase64, 'base64').toString('latin1'), /Z-Bericht Nr\. 2/);
  const csv = call(t.h, t.workspaceId, 'cash_z_report', { day: DAY, format: 'csv' });
  assert.match(csv.content, /^record_type,key,value/);
  assert.match(csv.content, /figure,expected_minor,20810/);
  assert.match(csv.content, /rate,UST81,,10000,810,10810/);
  assert.throws(() => t.deps.store.db.prepare("UPDATE cash_day_event SET z_json = '{}'").run(), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_day_event').run(), /append-only/);
});

test('ka-close-reopen: only with a reason, recorded; the next close issues a new number naming the reopening', () => {
  const t = world();
  t.fund(3_000);
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 3_000, idempotencyKey: 'c1' }).ok, true);
  assert.equal(call(t.h, t.workspaceId, 'reopen_cash_day', { day: DAY, idempotencyKey: 'o1' }).error, 'reason_required');
  const reopened = call(t.h, t.workspaceId, 'reopen_cash_day', { day: DAY, reason: 'Beleg vom Nachmittag fehlte', idempotencyKey: 'o2' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(n(t.deps.store.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'reopen'", reopened.reopenId), 1);
  assert.equal(t.post(DAY, [{ account: t.accId('1000'), debit: 500 }, { account: t.accId('1020'), credit: 500 }], 'late').ok, true, 'a reopened day books');
  const second = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 3_500, idempotencyKey: 'c2' });
  assert.equal(second.zNumber, 2);
  assert.equal(second.report.reopenOf, reopened.reopenId);
  assert.equal(second.report.reopenReason, 'Beleg vom Nachmittag fehlte');
  const day = call(t.h, t.workspaceId, 'list_cash_days').closed[0];
  assert.deepEqual(day.zNumbers, [1, 2]);
  assert.equal(day.reopenings[0].reason, 'Beleg vom Nachmittag fehlte');
  t.set('cash.day_reopen', 'never');
  assert.equal(call(t.h, t.workspaceId, 'reopen_cash_day', { day: DAY, reason: 'nochmals', idempotencyKey: 'o3' }).error, 'reopen_disabled');
});

test('ka-close-z per_year: the series restarts each calendar year', () => {
  const t = world();
  t.set('cash.z_series', 'per_year');
  t.fund(1_000);
  const z = call(t.h, t.workspaceId, 'close_cash_day', { day: DAY, countedMinor: 1_000, idempotencyKey: 'y1' });
  assert.equal(z.zSeries, '2026');
  assert.equal(z.zNumber, 1);
  assert.equal(call(t.h, t.workspaceId, 'cash_z_report', { zNumber: 1, zSeries: '2026' }).report.zNumber, 1);
});

test('ka-count-frequency: a Pendenz per Kasse in use without a count this period; none for an unused book', () => {
  const t = world();
  assert.equal(cashCountDueProvider.count(t.ctx), 0, 'a book that never used the Kasse sees nothing');
  t.fund(1_000);
  const items = cashCountDueProvider.list(t.ctx, { limit: 10 });
  assert.equal(items.length, 1);
  assert.equal(items[0].deepLink.route, '/kasse');
  assert.equal(call(t.h, t.workspaceId, 'record_cash_count', { day: '2026-07-16', countedMinor: 1_000, idempotencyKey: 'f1' }).ok, true);
  assert.equal(cashCountDueProvider.count(t.ctx), 0, 'counted this month');
  t.set('cash.count_frequency', 'never');
  assert.equal(cashCountDueProvider.count(t.ctx), 0);
  assert.equal(countPeriodStart('weekly', '2026-07-16'), '2026-07-13');
  assert.equal(countPeriodStart('monthly', '2026-07-16'), '2026-07-01');
});

test('ka-close-month: the kasse_monat checks: days closed, never negative, counted', () => {
  const t = world();
  assert.ok(checklistTemplate('kasse_monat'));
  assert.ok(checklistTemplate('kasse_jahr'));
  const july = { periodStart: '2026-07-01', periodEnd: '2026-07-31' };
  t.fund(2_000, '2026-07-13');
  assert.equal(evaluateCashCheck(t.ctx, 'cash_counted', july).passed, false);
  t.post('2026-07-14', [{ account: t.accId('6700'), debit: 3_000 }, { account: t.accId('1000'), credit: 3_000 }], 'neg');
  const neg = evaluateCashCheck(t.ctx, 'cash_never_negative', july);
  assert.equal(neg.passed, false);
  assert.equal(neg.detail.negative[0].day, '2026-07-14');
  assert.equal(call(t.h, t.workspaceId, 'close_cash_day', { day: '2026-07-13', countedMinor: 2_000, idempotencyKey: 'mc' }).ok, true);
  const open = evaluateCashCheck(t.ctx, 'cash_days_closed', july);
  assert.equal(open.passed, false, 'the 14th moved and is not closed');
  assert.equal(evaluateCashCheck(t.ctx, 'cash_counted', july).passed, true);
});

test('ka-count-year-end: the fiscal year end count files its protocol as a Beleg; kasse_jahr checks it', () => {
  const deps = freshDeps();
  const t = world('Jahresende AG', 'ws', deps);
  // Move the fiscal year so that 2026-06-30 is its last day (a July start).
  deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(t.workspaceId);
  t.fund(7_000, '2026-06-30');
  const c = call(t.h, t.workspaceId, 'record_cash_count', { day: '2026-06-30', countedMinor: 7_000, idempotencyKey: 'ye' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.ok(c.count.protocolFileId, 'the protocol lies as a Beleg');
  const file = deps.store.db.prepare('SELECT mime, tags FROM stored_file WHERE workspace_id = ? AND id = ?').get(t.workspaceId, c.count.protocolFileId);
  assert.equal(file.mime, 'application/pdf');
  assert.match(file.tags, /kassensturz/);
  assert.equal(evaluateCashCheck(t.ctx, 'cash_year_end_counted', { periodStart: '2025-07-01', periodEnd: '2026-06-30' }).passed, true);
  const mid = call(t.h, t.workspaceId, 'record_cash_count', { day: '2026-07-15', countedMinor: 7_000, idempotencyKey: 'mid' });
  assert.equal(mid.count.protocolFileId, null, 'only the year-end count files one');
  const proto = call(t.h, t.workspaceId, 'cash_count_protocol', { countId: mid.count.id });
  assert.match(Buffer.from(proto.contentBase64, 'base64').toString('latin1'), /Kassensturzprotokoll/);
});

test('ka-rep-differences and ka-rep-dossier: the differences of a year; the dossier only when switched on', () => {
  const t = world();
  t.fund(10_000);
  call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 9_800, reason: 'Rückgeld', idempotencyKey: 'd1' });
  call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 9_850, idempotencyKey: 'd2' });
  const diffs = call(t.h, t.workspaceId, 'cash_differences', { year: '2026' });
  assert.equal(diffs.differences.length, 2);
  assert.equal(diffs.shortfallMinor, -200);
  assert.equal(diffs.surplusMinor, 50);
  assert.equal(call(t.h, t.workspaceId, 'cash_year_dossier', { year: '2026' }).error, 'dossier_off');
  t.set('cash.year_dossier', true);
  const dossier = call(t.h, t.workspaceId, 'cash_year_dossier', { year: '2026' });
  assert.equal(dossier.ok, true, JSON.stringify(dossier));
  assert.match(Buffer.from(dossier.contentBase64, 'base64').toString('latin1'), /Jahresdossier Kasse/);
});

test('REST twin: close and reopen through handleRest; the agent never closes on its own call', () => {
  const t = world();
  t.fund(1_000);
  const res = handleRest('close_cash_day', { workspaceId: t.workspaceId, day: DAY, countedMinor: 1_000, idempotencyKey: 'rc' }, t.h);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const agent = getAction('reopen_cash_day').run({ ...t.deps, actor: 'agent' }, { workspaceId: t.workspaceId, day: DAY, reason: 'x', idempotencyKey: 'ra' });
  assert.equal(agent.error, 'human_only');
  const idem = handleRest('close_cash_day', { workspaceId: t.workspaceId, day: DAY, countedMinor: 1_000, idempotencyKey: 'rc' }, t.h);
  assert.equal(idem.body.closeId, res.body.closeId, 'a replay answers the first close');
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_day_event WHERE workspace_id = ?', t.workspaceId), 1);
});
