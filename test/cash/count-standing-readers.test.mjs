// @ts-nocheck
// D248 round 4: every reader of a Kasse's counts asks `src/core/cash/count/standing.ts` whether a count stands and
// whether it is booked. Each test below is a repro of the critic's round-3 findings and fails on 83d57371a, where the
// reader decided it on its own. SYNTHETIC DATA ONLY: every name and figure is invented for this suite.
//
// A standing count is BOOKED when it posted a difference entry; every other standing count is EVIDENCE (a zero
// difference included). The note: docs/specs/notes/d248-cash-count-invariant.md.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { cashCountDueProvider, evaluateCashCheck } from '../../dist/core/cash/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(key = 'ws', shared) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, `Beispiel Kiosk ${key}`, key);
  const h = { ...deps, actor: 'studio' };
  const run = (verb, input = {}) => getAction(verb).run(h, { workspaceId, ...input });
  const db = deps.store.db;
  const kasseId = accId('1000');
  const set = (k, value) => {
    const r = run('settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const move = (minor, date, k) => {
    const lines = minor >= 0 ? [{ account: kasseId, debit: minor }, { account: accId('1020'), credit: minor }] : [{ account: kasseId, credit: -minor }, { account: accId('1020'), debit: -minor }];
    const r = run('post_entry', { date, source: 'manual', description: 'Bargeld', lines, idempotencyKey: k });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const bal = (day) =>
    db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
      )
      .get(workspaceId, kasseId, day).n;
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, db, workspaceId, accId, kasseId, run, set, move, bal, ctx };
}

const pdfText = (r) => Buffer.from(r.contentBase64, 'base64').toString('latin1');

// --- finding 1: cash_differences ------------------------------------------------------------------------------------

test('D248 r4 (1): cash_differences leaves a reversed count out of the booked totals and marks it reversed', () => {
  const t = world('f1');
  t.move(50_000, '2026-07-01', 'fund');
  const c = t.run('record_cash_count', { day: '2026-07-10', countedMinor: 48_000, reason: 'gezählt', idempotencyKey: 'c1' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const rev = t.run('reverse_cash_count', { countId: c.count.id, reason: 'falsch gezählt', idempotencyKey: 'r1' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(t.bal('2026-07-16'), 50_000, 'the Kasse is back at the Soll');
  const d = t.run('cash_differences', { year: '2026' });
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.shortfallMinor, 0, `a reversed count's shortfall is not booked: ${JSON.stringify(d)}`);
  assert.equal(d.surplusMinor, 0);
  assert.equal(d.differences.length, 1, 'it is still listed');
  assert.equal(d.differences[0].status, 'reversed');
});

test('D248 r4 (1): cash_differences counts an evidence difference as measured, never as booked', () => {
  const t = world('f1b');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  const later = t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'gezählt', idempotencyKey: 'b' });
  assert.equal(later.ok, true, JSON.stringify(later));
  const back = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 49_500, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  assert.equal(back.ok, true, JSON.stringify(back));
  const d = t.run('cash_differences', { year: '2026' });
  assert.equal(d.shortfallMinor, -1_000, 'only the later count booked');
  const byId = Object.fromEntries(d.differences.map((x) => [x.countId, x.status]));
  assert.equal(byId[later.count.id], 'booked');
  assert.equal(byId[back.count.id], 'evidence');
});

// --- finding 2: the year dossier --------------------------------------------------------------------------------------

test('D248 r4 (2): cash_year_dossier marks a reversed count «storniert» and an evidence count «ohne Buchung»', () => {
  const t = world('f2');
  t.set('cash.year_dossier', true);
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  const gone = t.run('record_cash_count', { day: '2026-07-03', countedMinor: 47_000, reason: 'gezählt', idempotencyKey: 'g' });
  assert.equal(t.run('reverse_cash_count', { countId: gone.count.id, reason: 'falsch', idempotencyKey: 'gr' }).ok, true);
  assert.equal(t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'gezählt', idempotencyKey: 'b' }).ok, true);
  assert.equal(t.run('record_cash_count', { day: '2026-07-05', countedMinor: 49_500, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' }).ok, true);
  const dossier = t.run('cash_year_dossier', { year: '2026' });
  assert.equal(dossier.ok, true, JSON.stringify(dossier));
  const lines = pdfText(dossier);
  assert.match(lines, /03\.07\.2026[^\n]*storniert/, 'the reversed count is marked');
  assert.match(lines, /05\.07\.2026[^\n]*ohne Buchung/, 'the evidence count is marked');
  assert.doesNotMatch(lines, /12\.07\.2026[^\n]*(storniert|ohne Buchung)/, 'the booked count carries no mark');
  assert.equal(dossier.counts, 2, 'the standing counts');
});

// --- finding 3: checks, the count reminder, blind withholding ----------------------------------------------------------

test('D248 r4 (3): a reversed count does not satisfy cash_counted', () => {
  const t = world('f3a');
  const july = { periodStart: '2026-07-01', periodEnd: '2026-07-31' };
  t.move(2_000, '2026-07-13', 'fund');
  const c = t.run('record_cash_count', { day: '2026-07-14', countedMinor: 1_800, reason: 'gezählt', idempotencyKey: 'c' });
  assert.equal(evaluateCashCheck(t.ctx, 'cash_counted', july).passed, true);
  assert.equal(t.run('reverse_cash_count', { countId: c.count.id, reason: 'falsch', idempotencyKey: 'r' }).ok, true);
  assert.equal(evaluateCashCheck(t.ctx, 'cash_counted', july).passed, false, 'the only count of July is reversed');
});

test('D248 r4 (3): a reversed year-end count does not satisfy cash_year_end_counted', () => {
  const deps = freshDeps();
  const t = world('f3b', deps);
  deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(t.workspaceId);
  t.move(7_000, '2026-06-30', 'fund');
  const c = t.run('record_cash_count', { day: '2026-06-30', countedMinor: 7_000, idempotencyKey: 'ye' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const year = { periodStart: '2025-07-01', periodEnd: '2026-06-30' };
  assert.equal(evaluateCashCheck(t.ctx, 'cash_year_end_counted', year).passed, true);
  assert.equal(t.run('reverse_cash_count', { countId: c.count.id, reason: 'falscher Tag', idempotencyKey: 'yr' }).ok, true);
  assert.equal(evaluateCashCheck(t.ctx, 'cash_year_end_counted', year).passed, false, 'the year-end count is reversed');
});

test('D248 r4 (3): a reversed count does not hide the «count due» Pendenz', () => {
  const t = world('f3c');
  t.move(1_000, '2026-07-15', 'fund');
  assert.equal(cashCountDueProvider.count(t.ctx), 1);
  const c = t.run('record_cash_count', { day: '2026-07-16', countedMinor: 900, reason: 'gezählt', idempotencyKey: 'c' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(cashCountDueProvider.count(t.ctx), 0, 'counted this month');
  assert.equal(t.run('reverse_cash_count', { countId: c.count.id, reason: 'falsch', idempotencyKey: 'r' }).ok, true);
  assert.equal(cashCountDueProvider.count(t.ctx), 1, 'the only count is reversed: the count is due again');
});

test('D248 r4 (3): a reversed count does not end the blind withholding of the Soll', () => {
  const t = world('f3d');
  t.set('cash.blind_count', true);
  t.move(5_000, '2026-07-10', 'fund');
  assert.equal(t.run('cash_count_expected', { day: '2026-07-14' }).expectedMinor, null);
  const c = t.run('record_cash_count', { day: '2026-07-14', countedMinor: 4_800, reason: 'gezählt', idempotencyKey: 'c' });
  assert.equal(t.run('cash_count_expected', { day: '2026-07-14' }).expectedMinor, 4_800, 'counted: the Soll shows');
  assert.equal(t.run('reverse_cash_count', { countId: c.count.id, reason: 'falsch', idempotencyKey: 'r' }).ok, true);
  const after = t.run('cash_count_expected', { day: '2026-07-14' });
  assert.equal(after.expectedMinor, null, 'the only count of the day is reversed: the Soll is withheld again');
  assert.equal(after.counts, 0);
});

// --- finding 4: the close -------------------------------------------------------------------------------------------

test('D248 r4 (4): the close of a day whose only count is evidence is refused; nothing unbooked is frozen', () => {
  const t = world('f4');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  const later = t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' });
  assert.equal(later.ok, true, JSON.stringify(later));
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 47_000, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  assert.equal(e.ok, true, JSON.stringify(e));
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl' });
  assert.equal(cl.ok, false, `the Z report froze an unbooked difference: ${JSON.stringify(cl.report)}`);
  assert.equal(cl.error, 'count_required');
  assert.deepEqual(cl.unbookedCountIds, [e.count.id]);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM cash_day_event WHERE workspace_id = ?').get(t.workspaceId).n, 0);
});

test('D248 r4 (4): an inline back-dated count with a difference is not closed into a Z report', () => {
  const t = world('f4b');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  assert.equal(t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' }).ok, true);
  const cl = t.run('close_cash_day', { day: '2026-07-05', countedMinor: 47_000, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'cl' });
  assert.equal(cl.error, 'count_required', JSON.stringify(cl));
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?').get(t.workspaceId).n, 1, 'the inline count is rolled back with the close');
});

test('D248 r5 (1): the close takes the day\'s LAST standing count; a later evidence recount refuses it, never an earlier count', () => {
  const t = world('f4c');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  assert.equal(t.run('record_cash_count', { day: '2026-07-05', countedMinor: 49_500, reason: 'x', idempotencyKey: 'a' }).ok, true);
  assert.equal(t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' }).ok, true);
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 48_000, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.equal(e.count.differenceEntryId, null);
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl' });
  assert.equal(cl.error, 'count_required', JSON.stringify(cl));
  assert.deepEqual(cl.unbookedCountIds, [e.count.id]);
});

test('D248 r5 (1) repro A: a later evidence recount on the same day is not overridden by the earlier zero count', () => {
  const t = world('ra');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(500, '2026-07-01', 'fund');
  assert.equal(t.run('record_cash_count', { day: '2026-07-05', countedMinor: 500, idempotencyKey: 'z' }).ok, true);
  const b = t.run('record_cash_count', { day: '2026-07-10', countedMinor: 490, reason: 'x', idempotencyKey: 'b' });
  assert.notEqual(b.count.differenceEntryId, null);
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 490, reason: 'x', overrideReason: 'nachgezählt', idempotencyKey: 'e' });
  assert.equal(e.count.differenceMinor, -10);
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl' });
  assert.equal(cl.ok, false, `the Z report took the earlier count: ${JSON.stringify(cl.report)}`);
  assert.equal(cl.error, 'count_required');
  assert.deepEqual(cl.unbookedCountIds, [e.count.id]);
  assert.equal(cl.carrierCountId, b.count.id, 'the refusal names the count that carries the money');
});

test('D248 r5 (1) repro B: reopen, an evidence recount, close again: refused, never the old Z report', () => {
  const t = world('rb');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(500, '2026-07-01', 'fund');
  const first = t.run('close_cash_day', { day: '2026-07-05', countedMinor: 500, idempotencyKey: 'cl1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(t.run('record_cash_count', { day: '2026-07-10', countedMinor: 490, reason: 'x', idempotencyKey: 'b' }).ok, true);
  assert.equal(t.run('reopen_cash_day', { day: '2026-07-05', reason: 'Nachzählung', idempotencyKey: 'ro' }).ok, true);
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 490, reason: 'x', overrideReason: 'Nachzählung', idempotencyKey: 'e' });
  assert.equal(e.ok, true, JSON.stringify(e));
  const again = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl2' });
  assert.equal(again.ok, false, `the second close froze the first count again: ${JSON.stringify(again.report)}`);
  assert.equal(again.error, 'count_required');
  assert.deepEqual(again.unbookedCountIds, [e.count.id]);
});

test('D248 r5 (2) repro D: evidence before a zero count rests on the zero count, not on the booked count after it', () => {
  const t = world('rd');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(500, '2026-07-01', 'fund');
  const z = t.run('record_cash_count', { day: '2026-07-08', countedMinor: 500, idempotencyKey: 'z' });
  assert.equal(z.count.differenceMinor, 0);
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 490, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  assert.equal(e.count.differenceMinor, -10);
  const b = t.run('record_cash_count', { day: '2026-07-10', countedMinor: 480, reason: 'x', idempotencyKey: 'b' });
  assert.equal(b.count.differenceMinor, -20);
  const rb = t.run('reverse_cash_count', { countId: b.count.id, reason: 'x', idempotencyKey: 'rb' });
  assert.equal(rb.ok, true, `the 07-08 zero count matched after the evidence, so nothing rests on 07-10: ${JSON.stringify(rb)}`);
  assert.equal(t.bal('2026-07-16'), 500);
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl' });
  assert.equal(cl.error, 'count_required');
  assert.equal(cl.carrierCountId, z.count.id);
  assert.match(cl.reason, /2026-07-08/);
});

test('D248 r4 (4): a zero-difference count still closes its day', () => {
  const t = world('f4d');
  t.move(50_000, '2026-07-01', 'fund');
  const c = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 50_000, idempotencyKey: 'z' });
  assert.equal(c.count.differenceEntryId, null);
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: 'cl' });
  assert.equal(cl.ok, true, JSON.stringify(cl));
  assert.equal(cl.report.differenceMinor, 0);
});

// --- finding 5: a zero-difference count is evidence ------------------------------------------------------------------

test('D248 r4 (5): a back-dated zero-difference count is evidence: reversible while a later count stands, and no carrier', () => {
  const t = world('f5');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  const b = t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' });
  assert.equal(b.ok, true);
  const z = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 50_000, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'z' });
  assert.equal(z.ok, true, JSON.stringify(z));
  const e = t.run('record_cash_count', { day: '2026-07-03', countedMinor: 49_500, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  assert.equal(e.ok, true, JSON.stringify(e));
  // The zero count moved no money: it is reversed whatever stands after it, even with evidence resting on it.
  const rz = t.run('reverse_cash_count', { countId: z.count.id, reason: 'x', idempotencyKey: 'rz' });
  assert.equal(rz.ok, true, JSON.stringify(rz));
  assert.deepEqual(rz.reversal.entryIds, []);
  assert.equal(t.bal('2026-07-16'), 49_000);
  // With the zero count gone, the evidence of 03.07. rests on the booked count of 12.07.
  const rb = t.run('reverse_cash_count', { countId: b.count.id, reason: 'x', idempotencyKey: 'rb' });
  assert.equal(rb.error, 'dependent_counts_stand', `B was reversed with E resting on it: the Kasse reads ${t.bal('2026-07-16')}`);
  assert.deepEqual(rb.dependentCountIds, [e.count.id]);
});

test('D248 r4 (5): a later zero-difference count blocks the reversal of a booked count before it', () => {
  const t = world('f5b');
  t.move(50_000, '2026-07-01', 'fund');
  const b = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' });
  const z = t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, idempotencyKey: 'z' });
  assert.equal(z.count.differenceMinor, 0);
  assert.equal(t.run('reverse_cash_count', { countId: b.count.id, reason: 'x', idempotencyKey: 'rb' }).error, 'later_count_exists');
  assert.equal(t.run('reverse_cash_count', { countId: z.count.id, reason: 'x', idempotencyKey: 'rz' }).ok, true);
  assert.equal(t.run('reverse_cash_count', { countId: b.count.id, reason: 'x', idempotencyKey: 'rb2' }).ok, true);
  assert.equal(t.bal('2026-07-16'), 50_000);
});

// --- the REST twin of reverse_cash_count -----------------------------------------------------------------------------

test('D248 r4 REST twin: reverse_cash_count through handleRest answers the declared payload; a refusal keeps its facts', () => {
  const t = world('rest');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2026-07-01', 'fund');
  const b = t.run('record_cash_count', { day: '2026-07-12', countedMinor: 49_000, reason: 'x', idempotencyKey: 'b' });
  const e = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 49_500, reason: 'x', overrideReason: 'nachgetragen', idempotencyKey: 'e' });
  const h = { ...t.deps, actor: 'studio' };
  const refused = handleRest('reverse_cash_count', { workspaceId: t.workspaceId, countId: b.count.id, reason: 'x', idempotencyKey: 'rb' }, h);
  assert.notEqual(refused.status, 200);
  assert.equal(refused.body.error, 'dependent_counts_stand');
  assert.deepEqual(refused.body.dependentCountIds, [e.count.id]);
  const res = handleRest('reverse_cash_count', { workspaceId: t.workspaceId, countId: e.count.id, reason: 'zurück', idempotencyKey: 're' }, h);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.reversal.countId, e.count.id);
  assert.deepEqual(res.body.reversal.entryIds, [], 'evidence moves no money');
  assert.equal(res.body.count.reversed, true);
  const agent = getAction('reverse_cash_count').run({ ...t.deps, actor: 'agent' }, { workspaceId: t.workspaceId, countId: b.count.id, reason: 'x', idempotencyKey: 'ra' });
  assert.notEqual(agent.ok, true, 'an agent never reverses a count on its own call');
});
