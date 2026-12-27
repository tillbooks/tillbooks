// Lohn slice L4 (US-Q02.13, D306 point 3, R-L29, R-L32, R-L66 to R-L68): one claim of a person paid by what another
// owes them. A set-off posts nothing, so 1140 may never change and every refusal must leave no row.
// SYNTHETIC BY CONSTRUCTION: the two people and every amount are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lockPeriod } from '../../dist/core/ledger/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { lastRoseTo, owedParts, setOffsGivenBy, undoOf } from '../../dist/core/payroll/claimState.js';
import { payrollClaimSettle, listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { handleRest } from '../../dist/api/rest.js';
import { secondWorkspace } from './support.mjs';
import {
  book27, at, set, pay, bal, settle, claimRows, assert1140, must, carry, paidIn, stornoOn, setOff, undoSetOff, figures, wageJournal, handRefund, verb,
} from './lohn-l4-support.mjs';

/** C1 (March) owes P 50.00 that P paid; C2 (April) is open at 80.00; 1140 stands at 30.00. */
function pair(opts = {}) {
  const t = book27(opts);
  set(t, 'payroll.claim_set_off', 'same_person');
  const n1 = carry(t, '2027-03', -8000, 'n1');
  const pi = paidIn(t, n1.claim.claimId, 5000, '2027-04-10', 'pi');
  stornoOn(t, n1.run.entryId, '2027-04-20', 'n1-rev');
  const c2 = carry(t, '2027-04', -8000, 'n2');
  return { t, C1: n1.claim.claimId, C2: c2.claim.claimId, pi, n1, n2: c2.run };
}

const listed = (t, id) => must(listPayrollNetClaims(t.ctx, {}), 'list').claims.find((c) => c.claimId === id);
const D = '2027-05-12';

test('set-off: 50.00 moves from C1 to C2, 1140 stays 30.00, one row; the undo puts both back; a second undo names the first', () => {
  const { t, C1, C2 } = pair();
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[5000, 0], [0, 8000], 3000]);
  const before = claimRows(t);
  const pv = must(setOff(t, C2, C1, 5000, D, 'so', { confirm: false }), 'preview').preview;
  assert.deepEqual([pv.openMinor, pv.openAfterMinor, pv.from.owedMinor, pv.from.owedAfterMinor], [8000, 3000, 5000, 0]);
  assert.deepEqual(claimRows(t), before, 'a preview writes nothing');
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[0, 0], [0, 3000], 3000]);
  assert1140(t, 'set off');
  assert.deepEqual(must(setOff(t, C2, C1, 5000, D, 'so'), 'again').moveId, s.moveId);
  assert.deepEqual(claimRows(t), { ...before, moves: before.moves + 1 }, 'one move, no entry, also when repeated');
  const m = listed(t, C2).moves.at(-1);
  assert.deepEqual([m.kind, m.amountMinor, m.entryId, m.fromClaimId, m.date, m.declaredOn, m.stands], ['set_off', 5000, null, C1, D, D, true]);
  assert.deepEqual(listed(t, C1).setOffsGiven, [{ moveId: s.moveId, claimId: C2, amountMinor: 5000, date: D, declaredOn: D, stands: true }]);

  assert.equal(undoSetOff(t, C2, s.moveId, 4999, '2027-06-01', 'u-part').error, 'invalid_input', 'no partial undo');
  assert.equal(undoSetOff(t, C1, s.moveId, 5000, '2027-06-01', 'u-other').error, 'invalid_input', 'the set-off belongs to C2');
  assert.equal(undoSetOff(t, C2, s.moveId, 5000, '2027-05-11', 'u-early').earliest, D, 'never before the set-off');
  const u = must(undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u'), 'undo');
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[5000, 0], [0, 8000], 3000]);
  assert1140(t, 'undone');
  const again = undoSetOff(t, C2, s.moveId, 5000, '2027-06-02', 'u2');
  assert.deepEqual([again.error, again.undoneBy], ['set_off_already_undone', u.moveId]);
  assert.equal(listed(t, C2).moves.find((x) => x.moveId === s.moveId).stands, false);
  must(setOff(t, C2, C1, 5000, '2027-06-03', 'so2'), 'a new set-off after the undo');
  assert.deepEqual(figures(t, C2), [0, 3000]);
});

test('a second person for cancelling: the look at an undo asks nobody, the undo itself does', () => {
  const { t, C1, C2 } = pair();
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  set(t, 'approvals.cancel_bookings', 'other_person');
  const undo = (more) => payrollClaimSettle(t.ctx, { claimId: C2, undoMoveId: s.moveId, kind: 'set_off_undo', amountMinor: 5000, date: '2027-06-01', idempotencyKey: 'u', ...more });
  assert.equal(must(undo({}), 'preview').preview.kind, 'set_off_undo');
  const before = claimRows(t);
  assert.equal(undo({ confirm: true }).error, 'second_person_needed');
  assert.deepEqual(claimRows(t), before);
});

test('set-off refusals, each leaving no row: off, exceeds, other person, itself, unknown, not declared, days', () => {
  const { t, C1, C2 } = pair();
  const other = must(pay(t, '2027-05', [{ employeeId: t.Q, netMinor: -4000 }, { employeeId: t.P, netMinor: 100000 }], 'q'), 'Q carried');
  const Q1 = other.claims[0].claimId;
  const before = claimRows(t);
  const is = (r, error, more = {}) => {
    assert.equal(r.error, error, JSON.stringify(r));
    for (const [k, v] of Object.entries(more)) assert.deepEqual(r[k], v, k);
  };
  is(setOff(t, C2, C1, 6000, D, 'x1'), 'set_off_exceeds', { owedMinor: 5000, openMinor: 8000 });
  is(setOff(t, C2, C1, 8001, D, 'x2'), 'set_off_exceeds');
  is(setOff(t, Q1, C1, 100, D, 'x3'), 'set_off_other_person');
  is(setOff(t, C1, C1, 100, D, 'x4'), 'invalid_input', { field: 'fromClaimId' });
  is(setOff(t, C2, 'pnc_none', 100, D, 'x5'), 'claim_unknown');
  is(setOff(t, 'pnc_none', C1, 100, D, 'x6'), 'claim_unknown');
  is(setOff(t, C2, C1, 100, D, 'x7', { declaredOn: undefined }), 'set_off_not_declared');
  is(setOff(t, C2, C1, 100, D, 'x8', { declaredOn: '2027-02-30' }), 'invalid_input', { field: 'declaredOn' });
  is(setOff(t, C2, C1, 100, '2027-12-16', 'x9'), 'invalid_input', { field: 'date', latest: '2027-12-15' });
  is(setOff(t, C2, C1, 100, D, 'x10', { declaredOn: '2027-12-16' }), 'invalid_input', { field: 'declaredOn', latest: '2027-12-15' });
  is(setOff(t, C2, C1, 100, undefined, 'x11', { declaredOn: D }), 'invalid_input', { field: 'date' });
  is(setOff(t, C2, C1, 0, D, 'x12'), 'invalid_amount');
  is(setOff(t, C2, C1, 100, D, 'x13', { expectOpenMinor: 7999 }), 'claim_open_changed', { openMinor: 8000 });
  assert.deepEqual(claimRows(t), before);
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  set(t, 'payroll.claim_set_off', 'off');
  is(setOff(t, C2, C1, 100, D, 'x14'), 'set_off_off', { setting: 'payroll.claim_set_off' });
  must(undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u'), 'what was set off can still be taken back');
});

test('set-off is a person\'s act over every face, and another workspace\'s claim is unknown', () => {
  const { t, C1, C2 } = pair();
  const input = { workspaceId: t.workspaceId, claimId: C2, fromClaimId: C1, kind: 'set_off', amountMinor: 5000, date: D, declaredOn: D, confirm: true, idempotencyKey: 'ag' };
  const body = handleRest('payroll_claim_settle', input, { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'agent' }).body;
  assert.equal(body.error, 'person_only');
  const f = secondWorkspace(t);
  const foreign = { ...(f.ctx ?? f), clock: t.ctx.clock };
  set({ ctx: foreign }, 'payroll.claim_set_off', 'same_person');
  assert.equal(payrollClaimSettle(foreign, { ...input, idempotencyKey: 'f1' }).error, 'claim_unknown');
  assert.equal(must(listPayrollNetClaims(foreign, {}), 'foreign list').claims.length, 0);
  assert.equal(claimRows(t).moves, 1, 'only the repayment');
  const s = must(setOff(t, C2, C1, 1000, D, 'mine'), 'set-off');
  assert.deepEqual([setOffsGivenBy(foreign, C1).length, undoOf(foreign, s.moveId)], [0, undefined]);
  must(undoSetOff(t, C2, s.moveId, 1000, D, 'mine-u'), 'undo');
  assert.equal(undoOf(foreign, s.moveId), undefined);
  assert.notEqual(undoOf(t.ctx, s.moveId), undefined);
  assert.equal(must(verb(t, 'payroll_claim_settle', { ...input, idempotencyKey: 'door' }), 'the person over the registry').openAfterMinor, 3000);
});

test('set-off M3: wage that was withheld is paid out, never set off (wage part 80.00, set-off part 0.00)', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const n1 = carry(t, '2027-03', -8000, 'n1');
  const C1 = n1.claim.claimId;
  const wj = wageJournal(t, { date: '2027-04-30', grossMinor: 320000, credit1140: 8000, key: 'wj' });
  must(settle(t, { claimId: C1, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: wj.wageJournalPostId, journalLineId: wj.lineId, payerConfirmed: true, reason: 'Lohnprogramm', idempotencyKey: 'pc' }), 'provider_carried');
  stornoOn(t, n1.run.entryId, '2027-06-10', 'n1-rev');
  const C2 = carry(t, '2027-05', -8000, 'n2').claim.claimId;
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[8000, 0], [0, 8000], 0]);
  const before = claimRows(t);
  const r = setOff(t, C2, C1, 8000, '2027-06-20', 'so');
  assert.deepEqual([r.error, r.wagePartMinor, r.setOffPartMinor], ['set_off_wage_part', 8000, 0]);
  assert.match(r.hint, /pay the wage part out and record refunded/);
  assert.deepEqual(claimRows(t), before);
  assert.equal('warnings' in must(listPayrollNetClaims(t.ctx, {}), 'list'), false, 'no claim_set_off_possible for a wage part');
  const pmt = handRefund(t, 8000, '2027-06-25', 'pmt');
  must(settle(t, { claimId: C1, kind: 'refunded', amountMinor: 8000, entryId: pmt, payerConfirmed: true, reason: 'Lohn ausbezahlt', idempotencyKey: 'rf' }), 'refunded');
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[0, 0], [0, 8000], 8000]);
});

test('set-off M3 mixed: paid 50.00 and withheld 30.00: 50.00 is set off, 60.00 names both parts; a refund pays the wage part first', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const n1 = carry(t, '2027-03', -8000, 'n1');
  const C1 = n1.claim.claimId;
  paidIn(t, C1, 5000, '2027-04-10', 'pi');
  const wj = wageJournal(t, { date: '2027-04-30', grossMinor: 320000, credit1140: 3000, key: 'wj' });
  must(settle(t, { claimId: C1, kind: 'provider_carried', amountMinor: 3000, wageJournalPostId: wj.wageJournalPostId, journalLineId: wj.lineId, payerConfirmed: true, reason: 'Lohnprogramm', idempotencyKey: 'pc' }), 'provider_carried');
  stornoOn(t, n1.run.entryId, '2027-06-10', 'n1-rev');
  const C2 = carry(t, '2027-05', -8000, 'n2').claim.claimId;
  const r = setOff(t, C2, C1, 6000, '2027-06-20', 'so60');
  assert.deepEqual([r.error, r.wagePartMinor, r.setOffPartMinor], ['set_off_wage_part', 3000, 5000]);
  assert.deepEqual([listed(t, C1).owedWagePartMinor, listed(t, C1).owedSetOffPartMinor], [3000, 5000]);
  assert.deepEqual(must(listPayrollNetClaims(t.ctx, {}), 'list').warnings, [{ code: 'claim_set_off_possible', employeeId: t.P, fromClaimId: C1, claimId: C2, amountMinor: 5000 }]);
  must(setOff(t, C2, C1, 5000, '2027-06-20', 'so50'), '50.00');
  assert.deepEqual([figures(t, C1), figures(t, C2)], [[3000, 0], [0, 3000]]);
  assert1140(t, 'mixed');
  const base = { claimed: 0, paid: 5000, withheld: 3000, writtenOff: 0, received: 0, given: 0 };
  assert.deepEqual(owedParts({ ...base, refunded: 2000 }), { owedMinor: 6000, wagePartMinor: 1000, setOffPartMinor: 5000 });
  assert.deepEqual(owedParts({ ...base, refunded: 4000 }), { owedMinor: 4000, wagePartMinor: 0, setOffPartMinor: 4000 });
});

test('set-off: a write-off beyond a claim is never set off, and the wage cap neither limits a set-off nor is used by it', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  set(t, 'payroll.offset_cap', 'existenzminimum');
  const n1 = carry(t, '2027-03', -8000, 'n1');
  must(settle(t, { claimId: n1.claim.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2027-04-02', idempotencyKey: 'w' }), 'W');
  stornoOn(t, n1.run.entryId, '2027-04-20', 'n1-rev');
  const C2 = carry(t, '2027-04', -8000, 'n2').claim.claimId;
  const r = setOff(t, C2, n1.claim.claimId, 8000, D, 'so');
  assert.deepEqual([r.error, r.owedMinor], ['set_off_exceeds', 0]);
  const p = pair();
  set(p.t, 'payroll.offset_cap', 'existenzminimum');
  must(setOff(p.t, p.C2, p.C1, 5000, D, 'so'), 'no Existenzminimum is asked for: no wage is touched');
});

test('set-off: a set-off that was received can be passed on, as money the person paid', () => {
  const { t, C1, C2, n2 } = pair();
  must(setOff(t, C2, C1, 5000, D, 'so'), 'C1 to C2');
  stornoOn(t, n2.entryId, '2027-07-01', 'n2-rev');
  const C3 = carry(t, '2027-06', -8000, 'n3').claim.claimId;
  assert.deepEqual(figures(t, C2), [5000, 0]);
  must(setOff(t, C3, C2, 5000, '2027-07-02', 'so2'), 'C2 to C3');
  assert.deepEqual([figures(t, C1), figures(t, C2), figures(t, C3)], [[0, 0], [0, 0], [0, 3000]]);
  assert1140(t, 'passed on');
});

// --- the days (R-L43, R-L45 f, R-L68) -------------------------------------------------------------------------------------------

test('set-off dates: never before both amounts existed, the bound named (R-L45 f, r10 LOW c)', () => {
  const { t, C1, C2 } = pair();
  // C1's money was owed from 20.04.2027 (the run fell), C2 stands from its run's day.
  const c2Day = t.store.db.prepare("SELECT e.date FROM payroll_net_claim_lines l JOIN journal_entry e ON e.id = l.run_entry_id WHERE l.claim_id = ? AND e.workspace_id = ?").get(C2, t.workspaceId).date;
  const bound = c2Day > '2027-04-20' ? c2Day : '2027-04-20';
  const r = setOff(t, C2, C1, 5000, '2027-04-19', 'early');
  assert.deepEqual([r.error, r.field, r.earliest], ['invalid_input', 'date', bound]);
  const told = setOff(t, C2, C1, 5000, bound, 'told', { declaredOn: '2027-04-19' });
  assert.deepEqual([told.error, told.field, told.earliest], ['invalid_input', 'declaredOn', bound]);
  must(setOff(t, C2, C1, 5000, bound, 'on'), 'on the bound itself');
});

test('set-off dates R-L45 f: C2 was settled and rose again on 01.09.: the bound is 01.09., not its first line', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const n1 = carry(t, '2027-02', -8000, 'n1');
  paidIn(t, n1.claim.claimId, 5000, '2027-03-10', 'pi1');
  stornoOn(t, n1.run.entryId, '2027-03-20', 'n1-rev');
  const n2 = carry(t, '2027-04', -8000, 'n2');
  const C2 = n2.claim.claimId;
  paidIn(t, C2, 8000, '2027-05-01', 'pi2');
  // April is run again for P alone (one list per run), dated 01.09.
  set(t, 'payroll.net_pay_once_per', 'run');
  must(pay(t, '2027-04', [{ employeeId: t.P, netMinor: -5000 }, { employeeId: t.Q, netMinor: 100 }], 'n3', { executionDate: '2027-09-01', overrideReason: 'Nachtrag' }), 'catch-up');
  assert.deepEqual(figures(t, C2), [0, 5000]);
  const r = setOff(t, C2, n1.claim.claimId, 5000, '2027-06-01', 'early');
  assert.deepEqual([r.error, r.earliest], ['invalid_input', '2027-09-01']);
  must(setOff(t, C2, n1.claim.claimId, 5000, '2027-09-01', 'on'), 'from the day it rose');
});

/** C1 owes 80.00 (01.03.), 30.00 (01.05.), 80.00 again (01.07.); C2 is open at 80.00 from before all of it. */
function risen() {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const C2 = carry(t, '2027-01', -8000, 'n2').claim.claimId;
  const n1 = carry(t, '2027-02', -8000, 'n1');
  const C1 = n1.claim.claimId;
  paidIn(t, C1, 8000, '2027-02-26', 'pi');
  stornoOn(t, n1.run.entryId, '2027-03-01', 'n1-rev');
  const pmt = handRefund(t, 5000, '2027-05-01', 'pmt');
  must(settle(t, { claimId: C1, kind: 'refunded', amountMinor: 5000, entryId: pmt, payerConfirmed: true, reason: 'Teil ausbezahlt', idempotencyKey: 'rf' }), 'refunded');
  assert.deepEqual(figures(t, C1), [3000, 0]);
  stornoOn(t, pmt, '2027-07-01', 'pmt-rev');
  assert.deepEqual(figures(t, C1), [8000, 0]);
  return { t, C1, C2 };
}

test('set-off dates N4 (R-L68): 80, 30, 80: 60.00 before the last rise is refused naming it, 30.00 was owed all along', () => {
  const { t, C1, C2 } = risen();
  const before = claimRows(t);
  const r = setOff(t, C2, C1, 6000, '2027-06-01', 'n4');
  assert.deepEqual([r.error, r.field, r.earliest], ['invalid_input', 'date', '2027-07-01']);
  assert.equal(setOff(t, C2, C1, 6000, '2027-06-30', 'n4b').earliest, '2027-07-01');
  assert.deepEqual(claimRows(t), before);
  must(setOff(t, C2, C1, 3000, '2027-06-01', 'n4-30'), '30.00 never fell below');
  const s = risen();
  must(setOff(s.t, s.C2, s.C1, 6000, '2027-07-01', 'n4-60'), '60.00 from the last rise');
  assert1140(s.t, 'N4');
});

test('set-off dates R-L68: the reading is the end of each day, over reversals and undone set-offs alike', () => {
  const ev = (date, sum, deltaMinor) => ({ date, sum, deltaMinor });
  const paid = (s) => s.paid;
  assert.equal(lastRoseTo([ev('2027-01-01', 'paid', 80), ev('2027-02-01', 'paid', -50), ev('2027-03-01', 'paid', 50)], paid, 60), '2027-03-01');
  assert.equal(lastRoseTo([ev('2027-03-01', 'paid', 50), ev('2027-02-01', 'paid', -50), ev('2027-01-01', 'paid', 80)], paid, 30), '2027-01-01', 'order does not matter');
  assert.equal(lastRoseTo([ev('2027-01-01', 'paid', 80), ev('2027-02-01', 'paid', -50), ev('2027-02-01', 'paid', 50)], paid, 60), '2027-01-01', 'a day that ends where it began');
  assert.equal(lastRoseTo([ev('2027-01-01', 'paid', 80), ev('2027-02-01', 'paid', -50)], paid, 60), null, 'not there now');
  const { t, C1, C2 } = pair();
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  must(undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u'), 'undo');
  assert.equal(setOff(t, C2, C1, 5000, '2027-05-20', 'again').earliest, '2027-06-01', 'the amount came back on the undo\'s day');
});

test('set-off and undo pass the period lock on their own day', () => {
  const { t, C1, C2 } = pair();
  must(lockPeriod(t.ctx, { period: '2027-05', kind: 'hard', idempotencyKey: 'lk' }), 'lock May');
  const before = claimRows(t);
  assert.equal(setOff(t, C2, C1, 5000, D, 'so').error, 'period_locked');
  assert.deepEqual(claimRows(t), before);
  const s = must(setOff(t, C2, C1, 5000, '2027-06-12', 'so-june'), 'June is open');
  must(lockPeriod(t.ctx, { period: '2027-07', kind: 'hard', idempotencyKey: 'lk7' }), 'lock July');
  assert.equal(undoSetOff(t, C2, s.moveId, 5000, '2027-07-02', 'u').error, 'period_locked');
  assert.equal(claimRows(t).moves, before.moves + 1);
  must(undoSetOff(t, C2, s.moveId, 5000, '2027-08-02', 'u8'), 'August is open');
});

// --- one account, and a basis that falls ------------------------------------------------------------------------------------------

test('set-off: claims on two accounts are refused naming both, also when only the money of a fallen claim is left on the first', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const n1 = carry(t, '2027-03', -8000, 'n1');
  const C1 = n1.claim.claimId;
  paidIn(t, C1, 8000, '2027-04-10', 'pi');
  stornoOn(t, n1.run.entryId, '2027-04-20', 'n1-rev');
  must(createAccount(t.ctx, { number: '1141', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'acc-1141' }), 'create 1141');
  set(t, 'payroll.advance_account', '1141');
  const C2 = carry(t, '2027-06', -8000, 'n2').claim.claimId;
  assert.deepEqual([bal(t, '1140'), bal(t, '1141')], [-8000, 8000]);
  const before = claimRows(t);
  const r = setOff(t, C2, C1, 8000, '2027-07-05', 'so');
  assert.deepEqual([r.error, r.accounts], ['set_off_account_differs', ['1140', '1141']]);
  assert.deepEqual(claimRows(t), before);
  // The setting back on 1140 changes nothing: where the claims stand is read from their entries.
  set(t, 'payroll.advance_account', '1140');
  assert.equal(setOff(t, C2, C1, 8000, '2027-07-05', 'so2').error, 'set_off_account_differs');
});

test('set-off: two claims on 1140 still settle each other after the advance account moved to 1141', () => {
  const { t, C1, C2 } = pair();
  must(createAccount(t.ctx, { number: '1141', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'acc-1141' }), 'create 1141');
  set(t, 'payroll.advance_account', '1141');
  must(setOff(t, C2, C1, 5000, D, 'so'), 'both stand on 1140, whatever the setting says today');
  assert1140(t, 'after the move');
});

test('set-off: the repayment behind it reversed: the set-off stands, set_off_basis_fell names both, 1140 stays right', () => {
  const { t, C1, C2, pi } = pair();
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  assert.equal((listed(t, C1).warnings ?? []).some((w) => w.code === 'set_off_basis_fell'), false);
  stornoOn(t, pi.entryId, '2027-06-01', 'pi-rev');
  assert.deepEqual([figures(t, C1), figures(t, C2), bal(t, '1140')], [[0, 5000], [0, 3000], 8000]);
  const w = listed(t, C1).warnings.find((x) => x.code === 'set_off_basis_fell');
  assert.deepEqual([w.setOffPartMinor, w.setOffMinor, w.setOffMoveIds, w.fallenMoveIds], [0, 5000, [s.moveId], [pi.moveId]]);
  assert1140(t, 'basis reversed');
});

test('set-off: the claim that gave grows again by a re-run at -30.00: open 30.00 and the warning names the line', () => {
  const { t, C1, C2 } = pair();
  must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  must(pay(t, '2027-03', [{ employeeId: t.P, netMinor: -3000 }, { employeeId: t.Q, netMinor: 500000 }], 'rerun'), 're-run of March');
  assert.deepEqual(figures(t, C1), [0, 3000]);
  const w = listed(t, C1).warnings.find((x) => x.code === 'set_off_basis_fell');
  assert.deepEqual([w.setOffPartMinor, w.lineIds.length], [2000, 1]);
  assert1140(t, 're-run');
});

test('set-off: a pay_with_next_run run pays only what is still owed after it', () => {
  const { t, C1, C2 } = pair();
  must(setOff(t, C2, C1, 2000, D, 'so'), '20.00');
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  const r = must(pay(t, '2027-06', [{ employeeId: t.P, netMinor: 300000 }], 'june'), 'June');
  assert.equal(r.run.totalRefundMinor, 3000);
  assert.deepEqual([figures(t, C1), figures(t, C2)], [[0, 0], [0, 6000]]);
  assert1140(t, 'June');
});

test('set-off: the table itself refuses what the verb refuses, and keeps every row', () => {
  const { t, C1, C2 } = pair();
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  const insert = (kind, columns, values) => () =>
    t.store.db.prepare(`INSERT INTO payroll_net_claim_moves (id, workspace_id, claim_id, kind, amount_minor, actor, created_at${columns}) VALUES ('raw', ?, ?, ?, 100, 'x', 'x'${values})`).run(t.workspaceId, C2, kind);
  assert.throws(insert('paid_in', '', ''), /CHECK/, 'money without an entry');
  assert.throws(insert('set_off', ', from_claim_id, move_date', `, '${C1}', '${D}'`), /CHECK/, 'not declared');
  assert.throws(insert('set_off', ', from_claim_id, move_date, declared_on', `, '${C2}', '${D}', '${D}'`), /CHECK/, 'against itself');
  assert.throws(insert('set_off_undo', ', move_date', `, '${D}'`), /CHECK/, 'an undo of nothing');
  must(undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u'), 'undo');
  assert.throws(insert('set_off_undo', ', undoes_move_id, move_date', `, '${s.moveId}', '${D}'`), /UNIQUE/, 'undone twice');
  assert.throws(() => t.store.db.prepare('UPDATE payroll_net_claim_moves SET amount_minor = 1').run(), /payroll_payout_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_net_claim_moves').run(), /payroll_payout_immutable/);
});

test('set-off: with the setting off the claim list carries none of the new fields', () => {
  const { t } = pair();
  set(t, 'payroll.claim_set_off', 'off');
  const text = JSON.stringify(must(listPayrollNetClaims(t.ctx, {}), 'list'));
  for (const f of ['owedWagePartMinor', 'owedSetOffPartMinor', 'setOffsGiven', 'fromClaimId', 'claim_set_off_possible']) assert.equal(text.includes(f), false, f);
  assert.ok(at(t, '2027-01-01'));
});

test('set-off: taking one back needs the right to cancel bookings, settling a claim does not', () => {
  const { t, C1, C2 } = pair();
  const held = t.ctx.capabilities;
  t.ctx.capabilities = { ...held, assert: (right) => (right === 'cancel_bookings' ? { ok: false, error: 'permission_denied', capability: right } : held.assert(right)) };
  const s = must(setOff(t, C2, C1, 5000, D, 'so'), 'set-off');
  const before = claimRows(t);
  const refused = undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u');
  assert.deepEqual([refused.error, refused.capability], ['permission_denied', 'cancel_bookings']);
  assert.deepEqual(claimRows(t), before);
  t.ctx.capabilities = held;
  must(undoSetOff(t, C2, s.moveId, 5000, '2027-06-01', 'u2'), 'undo');
});
