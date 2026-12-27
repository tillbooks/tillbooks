// @ts-nocheck
// Lohn L7b: the net wages of a run computed in TILL go out (US-Q02.7 to .9, US-Q04.36, .39, .40). The amounts are written out
// here and computed by hand, never by the code under test. People born 2012 have no contributions, so their net is their wage.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, IBAN and office is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { netOf } from '../../dist/core/payroll/inhouse/runCompute.js';
import { garnishOfMonth } from '../../dist/core/payroll/offsets.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { IBAN, key, must, runBook } from './lohn-l4-run-support.mjs';

const JAN = '2027-01';
const AMT = 'CH5604835012345678009';
const book = (t, { day = '2027-01-20', ...opts } = {}) => {
  const w = runBook(t, { day, live: true, ...opts });
  const bankAccountId = w.fx.bankAccountId;
  const ledger = w.fx.db.prepare('SELECT a.number FROM bank_account b JOIN account a ON a.id = b.ledger_account_id WHERE b.id = ?').get(bankAccountId).number;
  const on = (number) => w.fx.db.prepare(`SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
     WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = ?`).get(w.fx.workspaceId, number).n;
  const atFirst = Object.fromEntries(w.fx.db.prepare('SELECT number FROM account WHERE workspace_id = ?').all(w.fx.workspaceId).map(({ number }) => [number, on(number)]));
  /** What the test put on the net-pay clearing account, the advance account and the bank: debit less credit. */
  const balances = () => ['2260', '1140', ledger].map((n) => on(n) - (atFirst[n] ?? 0));
  const person = (amountMinor, more = {}) => w.hire({ startsOn: '2027-01-01', amountMinor, ...more }).id;
  const booked = (month = JAN, more = {}) => {
    const { runId } = w.release(month, more);
    w.call('payroll_run_post', { runId, confirm: true });
    return runId;
  };
  const pay = (runId, more = {}) => w.call('payroll_run_pay', { runId, bankAccountId, confirm: true, ...more });
  const refused = (runId, more = {}) => w.refusal('payroll_run_pay', { runId, bankAccountId, confirm: true, ...more });
  const state = (runId) => w.read('payroll_run_get', { runId }).state;
  const correct = (runId, more = {}) => {
    const { draftId } = w.call('payroll_run_correct', { runId, ...more });
    w.review(draftId);
    return w.call('payroll_run_release', { draftId }).runId;
  };
  const correctAndBook = (runId, more) => {
    const id = correct(runId, more);
    w.call('payroll_run_post', { runId: id, confirm: true });
    return id;
  };
  const wired = (answer) => (answer.run ?? answer.preview).transfers.map((x) => [x.employeeId, x.kind, x.amountMinor]);
  const claims = () => w.read('list_payroll_net_claims', {}).claims.map((c) => [c.employeeId, c.openMinor]).filter(([, open]) => open !== 0);
  return { ...w, bankAccountId, balances, person, booked, pay, refused, state, correct, correctAndBook, wired, claims };
};
const bonusFor = (employeeId, wagetypeNumber = '2000', amountMinor = 100000) => ({ entries: [{ employeeId, wagetypeNumber, amountMinor }] });

test('US-Q02.7: the run says who gets what; one file, one entry, and the run reads paid', (t) => {
  const w = book(t);
  const [a, b] = [600000, 512345].map((m) => w.person(m));
  const { runId } = w.release(JAN);
  assert.equal(w.refused(runId).error, 'run_not_posted');
  w.call('payroll_run_post', { runId, confirm: true });
  const before = tableChecksums(w.fx.db);
  const seen = w.call('payroll_run_pay', { runId, bankAccountId: w.bankAccountId });
  assert.deepEqual([w.wired(seen), checksumDiff(before, tableChecksums(w.fx.db))], [[[a, 'net', 600000], [b, 'net', 512345]], []], 'a preview writes nothing');
  const idempotencyKey = key();
  const paid = w.pay(runId, { idempotencyKey });
  assert.deepEqual([paid.state, paid.transmitted, paid.run.fileTotalMinor, paid.run.nbOfTxs, paid.run.executionDate], ['paid', false, 1112345, 2, '2027-01-25']);
  assert.equal(JSON.stringify(paid).includes('xmlBase64'), false, 'the file is read with its own right');
  assert.deepEqual(w.balances(), [0, 0, -1112345]);
  const entry = w.fx.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(paid.entryId);
  assert.equal(entry.description, 'Nettolöhne 2027-01');
  assert.deepEqual(w.read('payroll_run_get', { runId }).payments, [{ netPayRunId: paid.netPayRunId, entryId: paid.entryId, executionDate: '2027-01-25', stands: true }]);
  assert.deepEqual(w.read('list_payroll_net_pay_runs', { runMonth: JAN }).runs.map((r) => [r.runId, r.payrollRunId]), [[paid.netPayRunId, runId]]);

  // Sent again, with the same key or a new one: nothing more is written.
  const after = tableChecksums(w.fx.db);
  assert.equal(w.pay(runId, { idempotencyKey }).entryId, paid.entryId);
  assert.deepEqual(((r) => [r.error, r.netPayRunId, r.entryId])(w.refused(runId)), ['run_already_paid', paid.netPayRunId, paid.entryId]);
  assert.equal(w.refusal('payroll_run_reverse', { runId }).error, 'run_already_paid');
  assert.equal(w.refusal('payroll_net_pay', { runMonth: JAN, bankAccountId: w.bankAccountId, lines: [{ employeeId: a, netMinor: 1 }], confirm: true }).error, 'month_already_paid');
  assert.deepEqual(checksumDiff(after, tableChecksums(w.fx.db)), []);

  // The payment taken back: the run is booked and unpaid, and may be paid again.
  must(w.fx, 'reverse_entry', { entryId: paid.entryId, idempotencyKey: key() });
  assert.deepEqual([w.state(runId), w.balances()], ['posted', [-1112345, 0, 0]]);
  const again = w.pay(runId);
  assert.deepEqual([again.entryId === paid.entryId, w.balances(), w.read('payroll_run_get', { runId }).payments.map((p) => p.stands)], [false, [0, 0, -1112345], [false, true]]);
  // The first reversal reversed: two payments of one run stand, and the run says so.
  const reversal = w.fx.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(paid.entryId).id;
  must(w.fx, 'reverse_entry', { entryId: reversal, idempotencyKey: key() });
  assert.deepEqual(w.read('payroll_run_get', { runId }).warnings.map((x) => [x.code, x.netPayRunIds]), [['run_revived', [paid.netPayRunId, again.netPayRunId]], ['month_open', undefined]]);
  // Nobody has to take one back: what came twice is owed, and the preview says so.
  const back = w.pay(runId);
  assert.deepEqual([back.run.nbOfTxs, w.claims().sort(), w.read('payroll_run_get', { runId }).warnings], [0, [[a, 600000], [b, 512345]], undefined]);
});

test('US-Q02.7: who and what stops a payment, and nothing is written', (t) => {
  const w = book(t);
  const a = w.person(600000, { iban: null });
  const runId = w.booked();
  const before = tableChecksums(w.fx.db);
  assert.deepEqual(w.refused(runId).employees.map((e) => e.employeeId), [a]);
  assert.equal(w.refused(runId, { bankAccountId: 'bank_none' }).ok, false);
  assert.equal(w.refused(runId, { bankAccountId: undefined }).ok, false);
  assert.equal(w.refused(runId, { withdraw: true }).error, 'invalid_input');
  assert.equal(w.refused('payroll_run_none').error, 'not_found');
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), []);
  must(w.fx, 'payroll_payout_profile_set', { employeeId: a, iban: IBAN, idempotencyKey: key() });
  assert.equal(w.refused(runId, { executionDate: '2027-01-28' }).error, 'override_reason_required');
  w.setting('payroll.pay_net', 'off');
  assert.equal(w.refused(runId).error, 'net_pay_off');
  assert.equal(runBook(t).refusal('payroll_run_pay', { runId, bankAccountId: 'x' }).error, 'payroll_mode_not_inhouse');
});

test('US-Q04.39, .40: a correction pays its difference beside the run of the month, once', (t) => {
  const w = book(t);
  const [a, b] = [600000, 500000].map((m) => w.person(m));
  const runId = w.booked();
  w.pay(runId);
  // Paid on 25 January; the raise is found on 10 February, so the pay day of January has passed.
  w.at('2027-02-10');
  w.raise(a, 620000);
  const first = w.correct(runId);
  assert.equal(w.refused(first).error, 'run_not_posted');
  w.call('payroll_run_post', { runId: first, confirm: true });
  const paid = w.pay(first);
  assert.deepEqual([w.wired(paid), paid.run.executionDate, paid.run.executionReason, paid.late], [[[a, 'net', 20000]], '2027-02-10', 'Zahltag 25.01.2027 vorbei', { payDay: '2027-01-25', executionDate: '2027-02-10' }]);
  assert.equal(w.fx.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(paid.entryId).description, 'Nettolöhne 2027-01, Korrektur');
  assert.deepEqual([w.state(runId), w.state(first), w.refused(first).error, w.balances()], ['paid', 'paid', 'run_already_paid', [0, 0, -1120000]]);

  // A bonus moves to the other person: nothing on any account, so it is paid without a booking; who has too much owes it.
  const moved = w.correct(runId, bonusFor(b));
  w.call('payroll_run_post', { runId: moved, confirm: true });
  w.pay(moved);
  const swapped = w.correct(runId, bonusFor(a));
  assert.equal(w.refusal('payroll_run_post', { runId: swapped, confirm: true }).error, 'no_rows');
  assert.deepEqual(w.wired(w.pay(swapped)), [[a, 'net', 100000]]);
  assert.deepEqual([w.claims(), w.balances(), w.state(swapped)], [[[b, 100000]], [0, 100000, -1320000], 'paid']);
  // Whatever was paid for it, no run under it goes away.
  for (const id of [runId, first]) assert.equal(w.refusal('payroll_run_reverse', { runId: id }).error, 'run_already_paid');
});

test('a paid correction holds the run of its month, also when that run\'s own payment is gone', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  const paid = w.pay(runId);
  w.raise(a, 620000);
  const second = w.correctAndBook(runId);
  const difference = w.pay(second);
  must(w.fx, 'reverse_entry', { entryId: paid.entryId, idempotencyKey: key() });
  assert.equal(w.state(runId), 'posted');
  assert.deepEqual(((r) => [r.error, r.runId])(w.refusal('payroll_run_reverse', { runId })), ['run_already_paid', runId]);
  assert.deepEqual(((r) => [r.error, r.runId])(w.refusal('payroll_run_create', { month: JAN, reopenRunId: runId })), ['run_already_paid', second]);
  // The month is paid again: the correction beside it does not count as the run of the month.
  w.pay(runId);
  assert.deepEqual(w.balances(), [0, 0, -620000]);
  assert.equal(w.read('list_payroll_net_pay_runs', { runMonth: JAN }).warnings, undefined);
  assert.equal(difference.run.fileTotalMinor, 20000);
});

test('US-Q02.9: a correction downwards wires nobody and records what the person owes, in a run of its own without a file', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  w.pay(runId);
  w.raise(a, 580000);
  const down = w.correctAndBook(runId);
  // The setting is about lists of a payroll program: here TILL computed the net, so nobody else can record it.
  assert.equal(w.read('settings_get', { key: 'payroll.negative_net' }).value ?? 'skip', 'skip');
  const paid = w.pay(down);
  assert.deepEqual([paid.run.nbOfTxs, paid.painFileId, w.claims(), w.balances(), w.state(down)], [0, null, [[a, 20000]], [0, 20000, -600000], 'paid']);
  assert.equal(w.refused(down).error, 'run_already_paid');
  must(w.fx, 'reverse_entry', { entryId: paid.entryId, idempotencyKey: key() });
  assert.deepEqual([w.balances(), w.state(down)], [[20000, 0, -600000], 'posted']);
});

test('US-Q04.54: a contribution shortfall kept as a negative net follows its setting, the claim is always recorded', (t) => {
  // By hand (US-Q04.54): 30.00 in December pass the small-wage limit, 160.65 are caught up: 130.65 below zero.
  const december = (shortfall, setting, beside = false) => {
    const w = book(t, { day: '2027-12-20' });
    w.setting('payroll.catchup_shortfall', shortfall);
    w.setting('payroll.negative_net', setting);
    const id = w.person(124000, { startsOn: '2027-10-01', birthDate: '1990-04-11' });
    w.setting('payroll.small_wage_rule', 'when_crossed');
    for (const m of ['2027-10', '2027-11']) w.pay(w.booked(m));
    const { personPayId } = w.get(id, '2027-11-30').employments[0];
    w.call('payroll_person_pay_set', { employeeId: id, replaces: personPayId, validTo: '2027-11-30', reason: 'Pensum endet' });
    if (beside) w.person(500000, { startsOn: '2027-12-01' });
    return { w, id, runId: w.booked('2027-12', bonusFor(id, '2000', 3000)), start: w.balances()[1] };
  };
  const refuse = december('as_negative_net', 'refuse');
  assert.deepEqual(((r) => [r.error, r.employeeId, r.netMinor])(refuse.w.refused(refuse.runId)), ['negative_net', refuse.id, -13065]);
  refuse.w.setting('payroll.negative_net', 'carry_forward');
  refuse.w.pay(refuse.runId);
  assert.deepEqual([refuse.w.claims(), refuse.w.balances().slice(0, 2)], [[[refuse.id, 13065]], [0, 13065]]);
  const skip = december('as_negative_net', 'skip');
  assert.deepEqual(((r) => [r.error, r.skippedLines.map((l) => l.netMinor)])(skip.w.refused(skip.runId)), ['no_rows', [-13065]]);
  assert.deepEqual([skip.w.claims(), skip.w.balances()[0], skip.w.state(skip.runId)], [[], 13065, 'paid']);
  // What nobody recorded is named until a person books it themselves, with the run's id as the reference.
  const open = () => skip.w.read('payroll_run_get', { runId: skip.runId }).warnings?.map((x) => [x.code, x.openMinor]);
  assert.deepEqual(open(), [['payroll_residue_open', 13065]]);
  const own = (amount) => must(skip.w.fx, 'post_entry', { date: '2027-12-31', ref: `${skip.runId}/${skip.id}`, description: 'Lohnrest', source: 'manual', lines: [{ account: '5000', debit: amount }, { account: '2260', credit: amount }], idempotencyKey: key() });
  own(13000);
  assert.deepEqual(open(), [['payroll_residue_open', 65]]);
  own(65);
  assert.equal(open(), undefined);
  // Left out, so never charged to the person: a correction pays only what it brings beyond it.
  const later = december('as_negative_net', 'skip', true);
  later.w.pay(later.runId);
  const residue = () => later.w.read('payroll_run_get', { runId: later.runId }).warnings?.map((x) => [x.code, x.openMinor]);
  assert.deepEqual([residue(), later.w.balances()[0]], [[['payroll_residue_open', 13065]], 13065]);
  const up = later.w.correctAndBook(later.runId, bonusFor(later.id, '2000', 53000));
  const net = -later.w.balances()[0] + 13065;
  assert.ok(net > 13065);
  assert.deepEqual([later.w.wired(later.w.pay(up)), later.w.balances()[0], residue()], [[[later.id, 'net', net - 13065]], 0, undefined]);
  const claim = december('claim', 'refuse');
  claim.w.pay(claim.runId);
  assert.deepEqual(claim.w.read('list_payroll_net_claims', {}).claims.map((c) => [c.openMinor, c.lines.map((l) => l.lineKind)]), [[13065, ['catchup']]]);
});

/** December of someone 130.65 below zero (by hand, US-Q04.54) beside a person with a wage; the amounts from there on. */
function belowZero(t, setting, bonusMinor = 3000) {
  const w = book(t, { day: '2027-12-20' });
  w.setting('payroll.catchup_shortfall', 'as_negative_net');
  w.setting('payroll.negative_net', setting);
  const id = w.person(124000, { startsOn: '2027-10-01', birthDate: '1990-04-11' });
  w.setting('payroll.small_wage_rule', 'when_crossed');
  for (const m of ['2027-10', '2027-11']) w.pay(w.booked(m));
  const { personPayId } = w.get(id, '2027-11-30').employments[0];
  w.call('payroll_person_pay_set', { employeeId: id, replaces: personPayId, validTo: '2027-11-30', reason: 'Pensum endet' });
  const other = w.person(500000, { startsOn: '2027-12-01' });
  const base = w.balances();
  const now = () => w.balances().map((n, i) => n - base[i]);
  const undo = (paid) => must(w.fx, 'reverse_entry', { entryId: paid.entryId, idempotencyKey: key() });
  const of = (paid) => w.wired(paid).filter(([who]) => who === id).map(([, , n]) => n);
  return { w, id, other, now, undo, of, bonus: (n) => bonusFor(id, '2000', n), runId: w.booked('2027-12', bonusFor(id, '2000', bonusMinor)) };
}

test('US-Q04.54: a shortfall is charged once, whichever of the two payments stands first', (t) => {
  // The bonus of 230.00 instead of 30.00 brings 187.20 net: the month comes to 56.55. Its own payment taken back, it pays both.
  for (const [first, then] of [['carry_forward', 'carry_forward'], ['skip', 'skip'], ['carry_forward', 'skip']]) {
    const { w, now, undo, of, bonus, runId } = belowZero(t, first);
    const paid = w.pay(runId);
    const up = w.correctAndBook(runId, bonus(23000));
    undo(paid);
    w.setting('payroll.negative_net', then);
    assert.deepEqual([w.refused(up).error, w.refused(up).runId], ['month_unpaid', runId]);
    assert.deepEqual([of(w.pay(runId)), w.state(up), w.refused(up).error], [[5655], 'paid', 'run_already_paid']);
    assert.deepEqual([w.claims(), now(), w.read('payroll_run_get', { runId }).warnings], [[], [0, 0, -505655], undefined], `${first} ${then}`);
  }
  // Up and down again in steps that pay nobody: what is left out stays named, and is taken off once.
  {
    const { w, id, now, of, bonus, runId } = belowZero(t, 'skip');
    w.pay(runId);
    const open = () => w.read('payroll_run_get', { runId }).warnings?.map((x) => x.openMinor);
    for (const [to, rest] of [[8000, 8385], [3000, 13065]]) {
      const c = w.correctAndBook(runId, bonus(to));
      assert.deepEqual([w.refused(c).error, w.state(c), open(), now()[0]], ['no_rows', 'paid', [rest], rest]);
    }
    assert.deepEqual([of(w.pay(w.correctAndBook(runId, bonus(23000)))), open(), now()[0]], [[5655], undefined, 0]);
    // Down in two steps: 56.55 were received, so 56.55 are owed, and the rest is where it was. Under refuse it stops nobody else.
    for (const to of [13000, 3000]) w.raw('payroll_run_pay', { runId: w.correctAndBook(runId, bonus(to)), bankAccountId: w.bankAccountId, confirm: true });
    assert.deepEqual([w.claims(), open(), now()[0]], [[[id, 5655]], [13065], 13065]);
  }
  // A shortfall only a correction brings: what was received is owed, the setting decides about the rest (130.65 and 5 Rappen of rounding over the year).
  {
    const { w, id, bonus, now, runId } = belowZero(t, 'skip', 20000);
    const got = w.pay(runId).run.transfers.find((x) => x.employeeId === id).amountMinor;
    w.pay(w.correctAndBook(runId, bonus(3000)));
    assert.deepEqual([w.claims(), now()[0], w.read('payroll_run_get', { runId }).warnings.map((x) => x.openMinor)], [[[id, got]], 13070, [13070]]);
  }
  // Left out, taken off the correction, and the month paid again: taken off once.
  for (const then of ['skip', 'carry_forward']) {
    const { w, now, undo, of, bonus, runId } = belowZero(t, 'skip');
    const paid = w.pay(runId);
    assert.deepEqual(of(w.pay(w.correctAndBook(runId, bonus(23000)))), [5655]);
    undo(paid);
    w.setting('payroll.negative_net', then);
    w.pay(runId);
    assert.deepEqual([w.claims(), now()], [[], [0, 0, -505655]], then);
    // Down again: the person gives back what they got, and the shortfall is where it was.
    w.pay(w.correctAndBook(runId, bonus(3000)));
    const back = then === 'skip' ? 5655 : 18720;
    assert.deepEqual([w.claims().map(([, n]) => n), now()[0], w.read('payroll_run_get', { runId }).warnings?.map((x) => x.openMinor)], [[back], 18720 - back, then === 'skip' ? [13065] : undefined], then);
  }
  // A list recorded it: the run asks, and does not record it again.
  const { w, id, other, now, runId } = belowZero(t, 'carry_forward');
  w.payOut('2027-12', [{ employeeId: id, netMinor: -13065 }, { employeeId: other, netMinor: 400000 }], '2027-12-24');
  assert.deepEqual(w.refused(runId).employees.map((p) => p.paidMinor).sort((a, b) => a - b), [-13065, 400000]);
  w.pay(runId, { alreadyPaid: 'deduct' });
  assert.deepEqual([w.claims(), now()], [[[id, 13065]], [0, 13065, -500000]]);
});

test('whatever was paid, taken back, revived or cleared before: a payment brings each person to the net of the month', (t) => {
  for (let round = 0; round < (Number(process.env.ROUNDS) || 6); round += 1) {
    let seed = 7 + round;
    const any = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const { w, id, other, now, bonus, runId } = belowZero(t, any(2) ? 'skip' : 'carry_forward');
    w.setting('payroll.claim_offset', round % 2 ? 'by_run' : 'none');
    w.setting('payroll.net_pay_once_per', 'run');
    must(w.fx, 'payroll_payout_profile_set', { employeeId: other, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: AMT, amountMinor: 50000 }, idempotencyKey: key() });
    const trail = [];
    const tried = (verb, input) => {
      const { body } = w.raw(verb, input);
      trail.push(`${verb}:${body.ok ? 'ok' : body.error}`);
      assert.notEqual(body.error, 'unexpected_error', trail.join(' '));
      return body;
    };
    const runs = [runId];
    // Every entry a step made, with the newest entry that reverses it: taken back and revived at will.
    const entries = [];
    const live = (e) => (e.length % 2 === 1);
    const lines = (r) => w.read('payroll_run_get', { runId: r }).lines;
    /** After a payment nothing is open but the rest that is named, person by person, and 2260 says the same. */
    const check = () => {
      const { warnings = [] } = w.read('payroll_run_get', { runId });
      const left = Object.fromEntries(warnings.filter((x) => x.code === 'payroll_residue_open').flatMap((x) => x.employees).map((e) => [e.employeeId, e.amountMinor]));
      const unmatched = warnings.filter((x) => x.code === 'clearing_unmatched').reduce((n, x) => n + x.amountMinor, 0);
      const said = `round ${round}: ${trail.join(' ')} ${JSON.stringify(warnings)}`;
      assert.equal(now()[0], (left[id] ?? 0) - unmatched + entries.filter((e) => e.answer === 'beside' && live(e.ids)).flatMap((e) => e.lines).reduce((n, l) => n + l.netMinor, 0), `2260, ${said}`);
      const transfers = w.read('list_payroll_net_pay_runs', { runMonth: '2027-12' }).runs.filter((r) => r.status !== 'reversed').flatMap((r) => r.transfers);
      let [net, lowest] = [0, 0];
      for (const r of runs) lowest = Math.min(lowest, (net += netOf(lines(r), id)));
      const cleared = Math.min(-lowest, entries.filter((e) => e.own && live(e.ids)).length * 13065);
      // What was kept for a claim whose list was taken back is the person's again (`claim_overpaid`).
      const owes = w.read('list_payroll_net_claims', {}).claims;
      const beside = entries.filter((e) => e.answer === 'beside' && live(e.ids)).flatMap((e) => e.lines);
      for (const [who, month] of [[id, net + cleared], [other, runs.reduce((n, r) => n + netOf(lines(r), other), 0)]]) {
        const got = transfers.filter((x) => x.employeeId === who).reduce((n, x) => n + x.amountMinor, 0) - owes.filter((c) => c.employeeId === who).reduce((n, c) => n + c.openMinor - c.owedMinor, 0);
        assert.equal(got, month + (left[who] ?? 0) + beside.filter((l) => l.employeeId === who).reduce((n, l) => n + l.netMinor, 0), said);
      }
      const office = transfers.filter((x) => x.kind === 'garnish').reduce((n, x) => n + x.amountMinor, 0);
      assert.ok(office >= 50000, `the office, ${said}`);
      assert.equal(warnings.some((x) => x.code === 'month_open'), false, said);
    };
    const pay = (r) => {
      let done = tried('payroll_run_pay', { runId: r, bankAccountId: w.bankAccountId, confirm: true });
      if (done.error === 'employee_already_paid') {
        const asked = new Set(done.employees.map((x) => x.netPayRunId));
        const each = entries.filter((e) => asked.has(e.list)).map((e) => ({ netPayRunId: e.list, answer: e.answer }));
        done = tried('payroll_run_pay', { runId: r, bankAccountId: w.bankAccountId, confirm: true, alreadyPaidEach: each });
      }
      if (done.ok && !done.nothingToPay) entries.push({ ids: [done.entryId] });
      if (done.ok) check();
      else assert.ok(['no_rows', 'run_already_paid', 'month_unpaid', 'negative_net'].includes(done.error), JSON.stringify([done, trail]));
      return done;
    };
    for (let step = 0; step < 14; step += 1) {
      const what = any(8);
      if (what === 0) w.setting('payroll.negative_net', ['skip', 'carry_forward', 'refuse'][any(3)]);
      else if (what === 1) {
        const draft = tried('payroll_run_correct', { runId, ...bonus(1000 * (1 + any(50))) });
        if (draft.ok && draft.draftId) {
          w.review(draft.draftId);
          runs.push(w.call('payroll_run_release', { draftId: draft.draftId }).runId);
          w.call('payroll_run_post', { runId: runs.at(-1), confirm: true });
        }
      } else if (what <= 3 && entries.length > 0) {
        const e = entries[any(entries.length)];
        const back = tried('reverse_entry', { entryId: e.ids.at(-1) });
        if (back.ok) e.ids.push(back.reversalId ?? back.entryId);
      } else if (what === 4 && !entries.some((e) => e.own)) {
        const { entryId } = must(w.fx, 'post_entry', { date: '2027-12-31', ref: `${runId}/${id}`, description: 'Lohnrest', source: 'manual', lines: [{ account: '5000', debit: 13065 }, { account: '2260', credit: 13065 }], idempotencyKey: key() });
        entries.push({ ids: [entryId], own: true });
        trail.push('own');
      } else if (what === 5) {
        const lines = [{ employeeId: id, netMinor: any(2) ? -13065 : 2000 }, { employeeId: other, netMinor: 300000 }];
        const list = tried('payroll_net_pay', { runMonth: '2027-12', bankAccountId: w.bankAccountId, lines, confirm: true });
        // What the list did not record under `skip` it did not settle either.
        const recorded = list.ok && w.read('list_payroll_net_claims', {}).claims.some((c) => c.lines.some((l) => l.runId === list.runId));
        const settled = lines.filter((l) => l.netMinor > 0 || recorded);
        if (list.ok) entries.push({ ids: [list.entryId], list: list.runId, lines: settled, answer: any(3) ? 'deduct' : 'beside' });
      } else pay(runs[any(runs.length)]);
    }
    w.setting('payroll.negative_net', 'skip');
    pay(runId);
    for (const r of runs) pay(r);
    check();
    if (process.env.ROUNDS) console.log(round, trail.join(' '));
  }
});

test('US-Q02.14: a garnishment is the month\'s: a correction hands over only what the month still owes', (t) => {
  for (const [garnishment, first, second] of [
    // 500.00 fixed: handed over in January, nothing more of the 200.00.
    [{ amountMinor: 50000 }, 50000, []],
    // Everything above 5'900.00: 100.00 of 6'000.00, then all 200.00 more.
    [{ floorMinor: 590000 }, 10000, [['garnish', 20000]]],
    // A tenth: 600.00, then 20.00 of 200.00.
    [{ shareBp: 1000 }, 60000, [['net', 18000], ['garnish', 2000]]],
  ]) {
    const w = book(t);
    const a = w.person(600000);
    must(w.fx, 'payroll_payout_profile_set', { employeeId: a, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: AMT, ...garnishment }, idempotencyKey: key() });
    const runId = w.booked();
    assert.deepEqual(w.wired(w.pay(runId)).map(([, kind, n]) => [kind, n]), [['net', 600000 - first], ['garnish', first]]);
    w.raise(a, 620000);
    const got = w.wired(w.pay(w.correctAndBook(runId))).map(([, kind, n]) => [kind, n]);
    assert.deepEqual(got, second.length === 0 ? [['net', 20000]] : second, JSON.stringify(garnishment));
  }
  // Everything above 2'800.00: a month below the floor until now, one that went down before, one paid in another order.
  const terms = { garnish_iban: AMT, garnish_until: null, garnish_floor_minor: 280000, garnish_amount_minor: null, garnish_share_bp: null };
  const more = (payableMinor, before, sameMonthClaims = 0) => garnishOfMonth(terms, payableMinor, sameMonthClaims, before, '2027-01-25', () => 0).amountMinor;
  const paid = (payableMinor, garnishedMinor, underOrder) => ({ payableMinor, garnishedMinor, underOrder });
  assert.equal(more(50000, [paid(250000, 0, true)]), 20000);
  assert.equal(more(50000, [paid(250000, 0, false)]), 20000);
  assert.equal(more(50000, [paid(320000, 40000, true), paid(-60000, 0, true)]), 0);
  assert.equal(more(50000, [paid(320000, 0, false), paid(-60000, 0, false)]), 0, 'the most the month came to counts');
  assert.equal(more(280000, [paid(20000, 20000, true)]), 0, 'the difference was handed over first, the month after it');
  assert.equal(more(40000, [paid(300000, 0, false), paid(20000, 20000, true)]), 40000);
});

test('US-Q02.14: an order recorded after the month was paid takes its part of what is paid now, not of the whole month', (t) => {
  const order = (w, a, garnishment) => must(w.fx, 'payroll_payout_profile_set', { employeeId: a, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: AMT, ...garnishment }, idempotencyKey: key() });
  for (const [before, after, office] of [
    // A tenth of 200.00; a fifth of it after a tenth of January; 500.00 a month changed to 800.00: January is not made up for.
    [null, { shareBp: 1000 }, 2000], [{ shareBp: 1000 }, { shareBp: 2000 }, 4000], [{ amountMinor: 50000 }, { amountMinor: 80000 }, 0],
  ]) {
    const w = book(t);
    const a = w.person(600000);
    if (before !== null) order(w, a, before);
    const runId = w.booked();
    w.pay(runId);
    w.at('2027-02-10');
    order(w, a, after);
    w.raise(a, 620000);
    const got = w.wired(w.pay(w.correctAndBook(runId))).filter(([, kind]) => kind === 'garnish').map(([, , n]) => n);
    assert.deepEqual(got, office === 0 ? [] : [office], JSON.stringify(after));
  }
  // 200.00 too much are a claim, the next 300.00 pay it off: the month is 6'100.00, a tenth of the 100.00 above January goes out.
  const w = book(t);
  w.setting('payroll.claim_offset', 'by_run');
  w.setting('payroll.offset_cap', 'none');
  const a = w.person(600000);
  order(w, a, { shareBp: 1000 });
  const runId = w.booked();
  w.pay(runId);
  w.raise(a, 580000);
  w.pay(w.correctAndBook(runId));
  w.raise(a, 610000);
  assert.deepEqual(w.wired(w.pay(w.correctAndBook(runId))).map(([, kind, n]) => [kind, n]), [['net', 9000], ['garnish', 1000]]);
  assert.deepEqual(w.balances(), [0, 0, -610000]);
});

test('US-Q02.14: what was kept for an advance or an older claim is no wage the order counts', (t) => {
  // Everything above 5'500.00. 6'000.00 less 700.00 kept: nothing to the office yet.
  const floor = (w, a) => must(w.fx, 'payroll_payout_profile_set', { employeeId: a, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: AMT, floorMinor: 550000 }, idempotencyKey: key() });
  for (const kept of ['advance', 'claim']) {
    const w = book(t, { day: '2027-01-10' });
    w.setting('payroll.offset_cap', 'none');
    const a = w.person(600000);
    if (kept === 'advance') w.call('payroll_advance_post', { employeeId: a, amountMinor: 70000, date: '2027-01-11', bankAccountId: w.bankAccountId, confirm: true });
    else {
      w.setting('payroll.claim_offset', 'by_run');
      w.setting('payroll.negative_net', 'carry_forward');
      w.setting('payroll.claim_only_list', 'post');
      w.payOut('2026-12', [{ employeeId: a, netMinor: -70000 }], '2027-01-10');
    }
    floor(w, a);
    const runId = w.booked();
    const parts = (r) => w.wired(r).map(([, kind, n]) => [kind, n]);
    assert.deepEqual(parts(w.pay(runId)), [['net', 530000]], kept);
    // The month then comes to 5'600.00: 100.00 of the 300.00 are above the floor.
    w.raise(a, 630000);
    assert.deepEqual(parts(w.pay(w.correctAndBook(runId))), [['net', 20000], ['garnish', 10000]], kept);
  }
});

test('US-Q02.13: an open advance is taken off once, and the percent limit of a new one follows the wage, not a correction', (t) => {
  const w = book(t);
  w.setting('payroll.advances', 'on');
  w.setting('payroll.offset_cap', 'none');
  // The setting is about a payroll program that deducts itself; TILL computed this run, so nobody did.
  w.setting('payroll.advance_deducted_by_provider', true);
  const a = w.person(600000);
  must(w.fx, 'payroll_advance_post', { employeeId: a, amountMinor: 100000, bankAccountId: w.bankAccountId, date: '2027-01-11', confirm: true, idempotencyKey: key() });
  const runId = w.booked();
  assert.deepEqual([w.wired(w.pay(runId)), w.balances()], [[[a, 'net', 500000]], [0, 0, -600000]]);
  w.raise(a, 620000);
  assert.deepEqual(w.wired(w.pay(w.correctAndBook(runId))), [[a, 'net', 20000]]);
  w.setting('payroll.advance_limit_pct', 50);
  const pv = w.call('payroll_advance_post', { employeeId: a, amountMinor: 200000, bankAccountId: w.bankAccountId, date: '2027-02-01' });
  assert.deepEqual([pv.preview.limit.limitMinor, pv.preview.limit.basis.netMinor], [300000, 600000]);
});

/** Another person of the book with every payroll right. */
function secondPerson(w) {
  w.call('invite_member', { email: 'zweite.person@muster.example', role: 'owner' });
  const db = fixtureDb(w.fx.store);
  const user = db.prepare("SELECT id FROM user WHERE email = 'zweite.person@muster.example'").get();
  db.prepare("UPDATE user SET actor_id = 'zweite' WHERE id = ?").run(user.id);
  db.prepare("UPDATE workspace_member SET accepted_at = '2026-07-01' WHERE user_id = ?").run(user.id);
  return (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'zweite' }, { workspaceId: w.fx.workspaceId, idempotencyKey: key(), ...input });
}

test('payroll.run_release_by_other: one person prepares, another releases, always through the run', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  const other = secondPerson(w);
  w.setting('payroll.run_release_by_other', 'on');
  const [first, late, stale] = [w.pay(runId), w.pay(runId), w.pay(runId)].map((r) => [r.awaitingRelease, r.state, r.releaseRequestId]);
  assert.deepEqual([first.slice(0, 2), w.balances()], [[true, 'posted'], [-600000, 0, 0]]);
  assert.deepEqual(w.read('list_payroll_net_pay_runs', {}).awaitingRelease.map((q) => q.payrollRunId), [runId, runId, runId]);
  const id = first[2];
  const release = { runId, releaseRequestId: id, confirm: true };
  assert.equal(w.refusal('payroll_run_pay', release).error, 'release_by_creator');
  // Not past the run: the list verb names it.
  assert.deepEqual(((r) => [r.error, r.verb, r.runId])(other('payroll_net_pay', { releaseRequestId: id, runMonth: JAN, bankAccountId: w.bankAccountId, confirm: true })), ['owned_by', 'payroll_run_pay', runId]);
  assert.equal(other('payroll_run_pay', { ...release, releaseRequestId: 'pnq_none' }).error, 'not_found');
  const gone = w.call('payroll_run_pay', { runId, releaseRequestId: stale[2], withdraw: true, confirm: true });
  assert.deepEqual([gone.withdrawn, gone.state, other('payroll_run_pay', { ...release, releaseRequestId: stale[2] }).error], [true, 'posted', 'release_withdrawn']);
  const done = other('payroll_run_pay', release);
  assert.deepEqual([done.ok, done.state, done.preparedBy, w.wired(done), w.balances()], [true, 'paid', 'studio', [[a, 'net', 600000]], [0, 0, -600000]], JSON.stringify(done));
  // The other prepared payment of the same run can no longer go out.
  assert.equal(other('payroll_run_pay', { ...release, releaseRequestId: late[2] }).error, 'run_already_paid');
  // A correction downwards, prepared and released: the claim comes from the run again.
  w.raise(a, 580000);
  w.setting('payroll.run_release_by_other', 'off');
  const down = w.correctAndBook(runId);
  w.setting('payroll.run_release_by_other', 'on');
  const { releaseRequestId } = w.pay(down);
  const released = other('payroll_run_pay', { runId: down, releaseRequestId, confirm: true });
  assert.deepEqual([released.ok, w.claims(), w.balances()], [true, [[a, 20000]], [0, 20000, -600000]], JSON.stringify(released));
});

test('a prepared payment goes out only as long as the month owes just that', (t) => {
  const w = book(t);
  w.setting('payroll.net_pay_once_per', 'run');
  const [a, b] = [600000, 500000].map((m) => w.person(m));
  const runId = w.booked();
  const feb = w.booked('2027-02');
  const other = secondPerson(w);
  w.setting('payroll.run_release_by_other', 'on');
  const prepared = (id, more) => ({ runId: id, releaseRequestId: w.pay(id, more).releaseRequestId, confirm: true });
  const release = (r) => ((x) => (x.ok ? w.wired(x) : x.error))(other('payroll_run_pay', r));
  const first = prepared(runId);
  // Prepared for January: February does not release it.
  assert.equal(release({ ...first, runId: feb }), 'not_found');
  // A list paid since is a question nobody was asked when this was prepared.
  w.setting('payroll.run_release_by_other', 'off');
  const list = w.payOut(JAN, [{ employeeId: a, netMinor: 100000 }], '2027-01-25');
  assert.equal(release(first), 'release_plan_changed');
  must(w.fx, 'reverse_entry', { entryId: list.entryId, idempotencyKey: key() });
  w.setting('payroll.run_release_by_other', 'on');
  const second = prepared(runId);
  assert.deepEqual(release(second), [[a, 'net', 600000], [b, 'net', 500000]]);
  assert.equal(release(first), 'run_already_paid');
  // A raise is prepared; another correction is booked before it is released.
  w.setting('payroll.run_release_by_other', 'off');
  w.raise(a, 610000);
  const up = w.correctAndBook(runId);
  w.setting('payroll.run_release_by_other', 'on');
  const third = prepared(up);
  w.setting('payroll.run_release_by_other', 'off');
  w.raise(b, 520000);
  const more = w.correctAndBook(runId);
  assert.equal(release(third), 'release_plan_changed');
  assert.deepEqual(w.wired(w.pay(more)), [[a, 'net', 10000], [b, 'net', 20000]]);
});

test('a payment prepared for a run another one replaced can still be withdrawn', (t) => {
  const w = book(t);
  w.person(600000);
  const runId = w.booked();
  const other = secondPerson(w);
  w.setting('payroll.run_release_by_other', 'on');
  const { releaseRequestId } = w.pay(runId);
  w.setting('payroll.run_release_by_other', 'off');
  w.call('payroll_run_reverse', { runId });
  const draftId = w.draft(JAN, { reopenRunId: runId });
  w.calculate(draftId);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(other('payroll_run_pay', { runId, releaseRequestId, confirm: true }).error, 'run_replaced');
  const gone = w.call('payroll_run_pay', { runId, releaseRequestId, withdraw: true, confirm: true });
  assert.deepEqual([gone.withdrawn, gone.state], [true, 'replaced']);
});

test('a payment prepared for a run whose booking was taken back does not go out', (t) => {
  const w = book(t);
  w.person(600000);
  const runId = w.booked();
  const other = secondPerson(w);
  w.setting('payroll.run_release_by_other', 'on');
  const { releaseRequestId } = w.pay(runId);
  w.call('payroll_run_reverse', { runId });
  const act = { runId, releaseRequestId, confirm: true };
  assert.equal(other('payroll_run_pay', act).error, 'run_not_posted');
  // Booked again and released after its pay day: it goes out as prepared, and says that the day is gone.
  w.call('payroll_run_post', { runId, confirm: true });
  const passed = (r) => r.warnings?.filter((x) => x.code === 'pay_day_passed').map((x) => x.executionDate);
  assert.deepEqual(passed(other('payroll_run_pay', { ...act, confirm: false })), []);
  w.at('2027-02-10');
  assert.deepEqual(passed(other('payroll_run_pay', act)), ['2027-01-25']);
});

test('a key a net-pay list has used is no payment of the run', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  const lines = [{ employeeId: a, netMinor: 600000 }];
  const list = must(w.fx, 'payroll_net_pay', { runMonth: JAN, bankAccountId: w.bankAccountId, lines, confirm: true, idempotencyKey: JSON.stringify(['payroll_run_pay', 'k1']) });
  must(w.fx, 'reverse_entry', { entryId: list.entryId, idempotencyKey: key() });
  assert.equal(w.refused(runId, { idempotencyKey: 'k1' }).error, 'idempotency_key_conflict');
  assert.deepEqual([w.state(runId), w.balances()], ['posted', [-600000, 0, 0]]);
  assert.equal(w.pay(runId).state, 'paid');
});

test('whoever another payment of the month settled is never paid a second time without a word', (t) => {
  for (const oncePer of ['month', 'run']) {
    const w = book(t);
    const [a, b] = [600000, 500000].map((m) => w.person(m));
    const runId = w.booked();
    w.setting('payroll.net_pay_once_per', oncePer);
    const list = w.payOut(JAN, [{ employeeId: a, netMinor: 590000 }], '2027-01-25');
    const asked = w.refused(runId);
    assert.deepEqual([asked.error, asked.employees, asked.allowed], ['employee_already_paid', [{ employeeId: a, netPayRunId: list.runId, paidMinor: 590000, netMinor: 600000 }], ['deduct', 'beside']]);
    assert.equal(w.refused(runId, { alreadyPaid: 'ja' }).error, 'invalid_input');
    const beside = w.call('payroll_run_pay', { runId, bankAccountId: w.bankAccountId, alreadyPaid: 'beside' });
    assert.deepEqual(w.wired(beside), [[a, 'net', 600000], [b, 'net', 500000]]);
    assert.deepEqual([w.wired(w.pay(runId, { alreadyPaid: 'deduct' })), w.balances()], [[[a, 'net', 10000], [b, 'net', 500000]], [0, 0, -1100000]]);
  }
  // The answer is kept with the payment: a second person releases just that, and not once the list was taken back.
  for (const [alreadyPaid, wired, said] of [['deduct', 10000, []], ['beside', 600000, ['paid_beside_another_payment']]]) {
    const w = book(t);
    const a = w.person(600000);
    const runId = w.booked();
    const other = secondPerson(w);
    const list = w.payOut(JAN, [{ employeeId: a, netMinor: 590000 }], '2027-01-25');
    w.setting('payroll.run_release_by_other', 'on');
    const [first, second] = [w.pay(runId, { alreadyPaid }), w.pay(runId, { alreadyPaid })].map((r) => ({ runId, releaseRequestId: r.releaseRequestId, confirm: true }));
    assert.equal(other('payroll_run_pay', { ...first, alreadyPaid }).error, 'invalid_input');
    const done = other('payroll_run_pay', first);
    assert.deepEqual(w.wired(done), [[a, 'net', wired]], JSON.stringify(done));
    const audited = w.fx.db.prepare("SELECT action FROM audit_log WHERE entity_kind = 'payroll_run' AND entity_id = ? AND action LIKE 'paid_%'").all(runId).map((x) => x.action);
    assert.deepEqual(audited, said);
    must(w.fx, 'reverse_entry', { entryId: list.entryId, idempotencyKey: key() });
    const warned = w.read('payroll_run_get', { runId }).warnings?.map((x) => [x.code, x.employees]);
    assert.deepEqual(warned, alreadyPaid === 'deduct' ? [['month_open', [{ employeeId: a, amountMinor: 590000 }]]] : undefined);
    must(w.fx, 'reverse_entry', { entryId: done.entryId, idempotencyKey: key() });
    assert.equal(other('payroll_run_pay', second).error, 'release_plan_changed');
  }
});

test('two other payments of a month: each has its own answer, and one says nothing about the other', (t) => {
  const w = book(t);
  w.setting('payroll.net_pay_once_per', 'run');
  const a = w.person(600000);
  const runId = w.booked();
  w.payOut(JAN, [{ employeeId: a, netMinor: 600000 }], '2027-01-25');
  assert.equal(w.pay(runId, { alreadyPaid: 'deduct' }).nothingToPay, true);
  const special = w.payOut(JAN, [{ employeeId: a, netMinor: 30000 }], '2027-01-25');
  w.raise(a, 620000);
  const up = w.correct(runId);
  w.call('payroll_run_post', { runId: up, confirm: true });
  // The month's run has no payment of its own yet: it takes the correction along.
  assert.equal(w.refused(up).error, 'month_unpaid');
  assert.deepEqual(w.refused(runId).employees.map((x) => [x.netPayRunId, x.paidMinor]), [[special.runId, 30000]]);
  assert.deepEqual(w.wired(w.pay(runId, { alreadyPaid: 'beside' })), [[a, 'net', 20000]]);
  assert.deepEqual([w.balances(), w.claims(), w.state(up)], [[30000, 0, -650000], [], 'paid']);
  // Both asked about at once, answered one by one.
  const v = book(t);
  v.setting('payroll.net_pay_once_per', 'run');
  const b = v.person(600000);
  const run = v.booked();
  const [wage, other] = [500000, 30000].map((netMinor) => v.payOut(JAN, [{ employeeId: b, netMinor }], '2027-01-25').runId);
  assert.equal(v.refused(run, { alreadyPaidEach: [{ netPayRunId: wage, answer: 'deduct' }] }).error, 'employee_already_paid');
  const each = [{ netPayRunId: wage, answer: 'deduct' }, { netPayRunId: other, answer: 'beside' }];
  assert.deepEqual(v.wired(v.pay(run, { alreadyPaidEach: each })), [[b, 'net', 100000]]);
});

test('one list can be a wage for one person and something else for another', (t) => {
  const w = book(t);
  w.setting('payroll.net_pay_once_per', 'run');
  const x = w.person(600000);
  const y = w.person(400000);
  const run = w.booked();
  const list = w.payOut(JAN, [{ employeeId: x, netMinor: 600000 }, { employeeId: y, netMinor: 30000 }], '2027-01-25').runId;
  // The run asks about both, and one list is answered person by person.
  assert.deepEqual(w.refused(run).employees.map((e) => e.employeeId).sort(), [x, y].sort());
  const each = [{ netPayRunId: list, employeeId: x, answer: 'deduct' }, { netPayRunId: list, employeeId: y, answer: 'beside' }];
  assert.equal(w.refused(run, { alreadyPaidEach: each.slice(0, 1) }).error, 'employee_already_paid');
  for (const twice of [[each[0], each[0]], [{ netPayRunId: list, answer: 'deduct' }, { netPayRunId: list, answer: 'beside' }]]) assert.equal(w.refused(run, { alreadyPaidEach: twice }).error, 'invalid_input');
  // With a person beside an answer for all, the person's counts for them.
  const seen = w.call('payroll_run_pay', { runId: run, bankAccountId: w.bankAccountId, alreadyPaidEach: [each[0], { netPayRunId: list, answer: 'beside' }] });
  assert.deepEqual(w.wired(seen), [[y, 'net', 400000]]);
  assert.deepEqual(w.wired(w.pay(run, { alreadyPaidEach: each })), [[y, 'net', 400000]]);
  assert.deepEqual([w.balances(), w.claims()], [[30000, 0, -1030000], []]);
});

test('an answer for the person asked about leaves the kept answer of another alone', (t) => {
  for (const how of ['alreadyPaid', 'alreadyPaidEach']) {
    const w = book(t);
    w.setting('payroll.net_pay_once_per', 'run');
    const [x, z] = [600000, 500000].map((m) => w.person(m));
    const y = w.person(null);
    const { draftId } = w.call('payroll_run_create', { month: JAN, leaveOut: [y] });
    w.calculate(draftId);
    w.review(draftId);
    const { runId } = w.call('payroll_run_release', { draftId });
    w.call('payroll_run_post', { runId, confirm: true });
    const list = w.payOut(JAN, [{ employeeId: x, netMinor: 600000 }, { employeeId: z, netMinor: 500000 }, { employeeId: y, netMinor: 30000 }], '2027-01-25').runId;
    assert.equal(w.pay(runId, { alreadyPaid: 'deduct' }).nothingToPay, true);
    w.basis(y, 400000, '2027-01-01');
    const up = w.correctAndBook(runId, { leaveOut: [] });
    assert.deepEqual(w.refused(runId).employees.map((e) => e.employeeId), [y]);
    const answer = how === 'alreadyPaid' ? { alreadyPaid: 'beside' } : { alreadyPaidEach: [{ netPayRunId: list, answer: 'beside' }] };
    assert.deepEqual(w.wired(w.pay(runId, answer)), [[y, 'net', 400000]], how);
    assert.deepEqual([w.balances(), w.claims(), w.state(up)], [[30000, 0, -1530000], [], 'paid']);
  }
});

test('of several answers the one a payment was made with counts, and of those the newest', (t) => {
  const w = book(t);
  w.setting('payroll.net_pay_once_per', 'run');
  const a = w.person(600000);
  const runId = w.booked();
  const list = w.payOut(JAN, [{ employeeId: a, netMinor: 600000 }], '2027-01-25').runId;
  w.pay(runId, { alreadyPaid: 'deduct' });
  w.pay(runId, { alreadyPaidEach: [{ netPayRunId: list, employeeId: a, answer: 'beside' }] });
  assert.deepEqual([w.read('payroll_run_get', { runId }).warnings, w.refused(runId).error, w.claims()], [undefined, 'run_already_paid', []]);
  // Two payments with two answers, the first of them revived: the second one's counts, and only the 100.00 came twice.
  const v = book(t);
  v.setting('payroll.net_pay_once_per', 'run');
  const b = v.person(600000);
  const run = v.booked();
  v.payOut(JAN, [{ employeeId: b, netMinor: 590000 }], '2027-01-25');
  const first = v.pay(run, { alreadyPaid: 'deduct' });
  must(v.fx, 'reverse_entry', { entryId: first.entryId, idempotencyKey: key() });
  const undone = v.fx.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(first.entryId).id;
  v.pay(run, { alreadyPaid: 'beside' });
  must(v.fx, 'reverse_entry', { entryId: undone, idempotencyKey: key() });
  assert.deepEqual(v.read('payroll_run_get', { runId: run }).warnings.map((x) => [x.code, x.openMinor]), [['run_revived', undefined], ['month_open', -10000]]);
});

test('US-Q04.54: a rest left out once is named and neither charged nor in the way when somebody else is corrected', (t) => {
  for (const setting of ['refuse', 'carry_forward']) {
    const { w, id, other, runId } = belowZero(t, 'skip');
    w.pay(runId);
    w.raise(other, 520000);
    const up = w.correct(runId);
    const lines = w.fx.db.prepare('SELECT employee_id AS e FROM payroll_run_lines WHERE run_id = ?').all(up).map((l) => l.e);
    assert.equal(lines.includes(id), false, 'the correction has no line of theirs');
    w.call('payroll_run_post', { runId: up, confirm: true });
    w.setting('payroll.negative_net', setting);
    const paid = w.pay(up);
    assert.equal(w.wired(paid).length > 0 && w.wired(paid).every(([who]) => who === other), true, setting);
    assert.deepEqual([w.claims(), w.read('payroll_run_get', { runId }).warnings.map((x) => [x.code, x.openMinor])], [[], [['payroll_residue_open', 13065]]]);
  }
});

test('own entries that name nobody of the month, and a payment without its booking, are named', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  const paid = w.pay(runId);
  w.raise(a, 610000);
  const up = w.correctAndBook(runId);
  w.pay(up);
  const own = (ref) => must(w.fx, 'post_entry', { date: '2027-01-31', ref, description: 'Lohnrest', source: 'manual', lines: [{ account: '5000', debit: 100 }, { account: '2260', credit: 100 }], idempotencyKey: key() });
  const warnings = (id = runId) => w.read('payroll_run_get', { runId: id }).warnings;
  for (const [i, ref] of [`${runId}/niemand`, up, `${up}/${a}`, `${runId}/${a}`].entries()) {
    own(ref);
    assert.deepEqual(warnings().map((x) => [x.code, x.amountMinor, x.hint.includes(`«${runId}/<employee id>»`)]), [['clearing_unmatched', 100 * (i + 1), true]], ref);
  }
  own(`${runId}0/${a}`);
  assert.equal(warnings()[0].amountMinor, 400, 'another run whose id only begins alike');

  const v = book(t);
  v.person(600000);
  const run = v.booked();
  const first = v.pay(run);
  must(v.fx, 'reverse_entry', { entryId: first.entryId, idempotencyKey: key() });
  const undone = v.fx.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(first.entryId).id;
  v.call('payroll_run_reverse', { runId: run });
  must(v.fx, 'reverse_entry', { entryId: undone, idempotencyKey: key() });
  assert.deepEqual(v.read('payroll_run_get', { runId: run }).warnings.map((x) => [x.code, x.runIds]), [['paid_run_not_posted', [run]]]);
  v.call('payroll_run_post', { runId: run, confirm: true });
  assert.deepEqual([v.read('payroll_run_get', { runId: run }).warnings, v.balances(), v.state(run), paid.ok], [undefined, [0, 0, -600000], 'paid', true]);
});

test('an own entry counts for the person it names; one with the run alone is named and charges nobody', (t) => {
  const { w, id, other, now, of, bonus, runId } = belowZero(t, 'carry_forward');
  w.setting('payroll.negative_net', 'skip');
  w.pay(runId);
  const own = (ref) => must(w.fx, 'post_entry', { date: '2027-12-31', ref, description: 'Lohnrest', source: 'manual', lines: [{ account: '5000', debit: 13065 }, { account: '2260', credit: 13065 }], idempotencyKey: key() });
  const warned = () => w.read('payroll_run_get', { runId }).warnings?.map((x) => [x.code, x.openMinor ?? x.amountMinor]);
  const plain = own(runId);
  assert.deepEqual(warned(), [['payroll_residue_open', 13065], ['clearing_unmatched', 13065]]);
  must(w.fx, 'reverse_entry', { entryId: plain.entryId, idempotencyKey: key() });
  own(`${runId}/${id}`);
  assert.equal(warned(), undefined);
  assert.deepEqual([of(w.pay(w.correctAndBook(runId, bonus(23000)))), now()[0]], [[18720], 0]);
  // A correction for somebody else changes nothing for them.
  w.raise(other, 520000);
  w.setting('payroll.negative_net', 'carry_forward');
  assert.deepEqual([of(w.pay(w.correctAndBook(runId))), w.claims()], [[], []]);
  // Beyond what was open it clears nothing, and beside a claim of the same rest the month is open.
  own(`${runId}/${id}`);
  assert.deepEqual(warned(), [['clearing_unmatched', 13065]]);
});

test('no booking goes back under a payment that was worked out with it', (t) => {
  const w = book(t);
  w.setting('payroll.net_pay_once_per', 'run');
  const [a, b] = [600000, 500000].map((m) => w.person(m));
  const runId = w.booked();
  const list = w.payOut(JAN, [{ employeeId: a, netMinor: 590000 }], '2027-01-25');
  const first = w.pay(runId, { alreadyPaid: 'deduct' });
  w.raise(b, 510000);
  const up = w.correctAndBook(runId);
  assert.deepEqual(((r) => [r.error, r.openRunId])(w.refused(runId)), ['run_already_paid', up]);
  const second = w.pay(up);
  must(w.fx, 'reverse_entry', { entryId: list.entryId, idempotencyKey: key() });
  // The list was taken back: the month is open and the same verb settles it.
  assert.deepEqual(w.read('payroll_run_get', { runId }).warnings.map((x) => [x.code, x.openMinor]), [['month_open', 590000]]);
  assert.deepEqual(w.wired(w.pay(runId)), [[a, 'net', 590000]]);
  for (const p of [second, first]) must(w.fx, 'reverse_entry', { entryId: p.entryId, idempotencyKey: key() });
  assert.deepEqual([w.state(runId), w.state(up)], ['posted', 'posted']);
  for (const r of [up, runId]) assert.equal(w.refusal('payroll_run_reverse', { runId: r }).error, 'run_already_paid');
  const asked = w.refusal('payroll_run_correct', { runId });
  assert.deepEqual([asked.error, asked.runId], ['month_unpaid', runId]);
  w.pay(runId);
  assert.deepEqual([w.balances(), w.claims()], [[0, 0, -1110000], []]);
});

test('somebody a correction brings into the month: paid by a list or by the correction, never by both', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const late = w.person(null);
  const { draftId } = w.call('payroll_run_create', { month: JAN, leaveOut: [late] });
  w.calculate(draftId);
  w.review(draftId);
  const { runId } = w.call('payroll_run_release', { draftId });
  w.call('payroll_run_post', { runId, confirm: true });
  w.pay(runId);
  const list = (more = {}) => w.raw('payroll_net_pay', { runMonth: JAN, bankAccountId: w.bankAccountId, lines: [{ employeeId: late, netMinor: 400000 }], supplementary: true, overrideReason: 'Nachzügler', confirm: true, ...more }).body;
  const paidByList = list();
  assert.equal(paidByList.ok, true, JSON.stringify(paidByList));
  w.basis(late, 400000, '2027-01-01');
  const correction = w.correctAndBook(runId, { leaveOut: [] });
  assert.equal(w.refused(correction).error, 'employee_already_paid');
  // Nothing is left to pay: the answer is kept, not asked for again, and may be given anew.
  const answered = w.pay(correction, { alreadyPaid: 'deduct' });
  assert.deepEqual([answered.nothingToPay, answered.settledElsewhere.map((x) => [x.employeeId, x.amountMinor, x.said]), answered.state], [true, [[late, 400000, 'deduct']], 'paid']);
  assert.equal(w.refused(correction).error, 'no_rows');
  assert.equal(w.refused(correction, { alreadyPaid: 'beside' }).error, 'no_rows', 'an answer without a question changes nothing');
  for (const each of [[{ netPayRunId: 'pnr_none', answer: 'deduct' }], [{ netPayRunId: paidByList.runId, answer: 'ja' }], [{ netPayRunId: paidByList.runId, answer: 'beside' }], [{ netPayRunId: paidByList.runId, employeeId: a, answer: 'beside' }], 'x']) assert.equal(w.refused(correction, { alreadyPaidEach: each }).error, 'invalid_input');
  assert.deepEqual(w.wired(w.call('payroll_run_pay', { runId: correction, bankAccountId: w.bankAccountId, alreadyPaidEach: [{ netPayRunId: paidByList.runId, employeeId: late, answer: 'beside' }] })), [[late, 'net', 400000]]);
  assert.deepEqual(w.balances(), [0, 0, -1000000]);
  // The list taken back: the correction pays them, and then the list does not.
  must(w.fx, 'reverse_entry', { entryId: paidByList.entryId, idempotencyKey: key() });
  assert.deepEqual(w.wired(w.pay(correction)), [[late, 'net', 400000]]);
  assert.equal(list().error, 'employee_already_paid');
  w.setting('payroll.net_pay_once_per', 'run');
  const again = list({ supplementary: undefined, overrideReason: undefined, confirm: false });
  assert.deepEqual(again.warnings?.filter((x) => x.code === 'correction_paid').map((x) => x.employees), [[{ employeeId: late, runId: w.read('payroll_run_get', { runId: correction }).payments[0].netPayRunId, netMinor: 400000 }]], JSON.stringify(again));
  assert.deepEqual([w.balances(), w.state(runId), a !== late], [[0, 0, -1000000], 'paid', true]);
});

test('hr.payroll, hr.sensitive, pay and post: each is needed, and an agent seat never pays', (t) => {
  const w = book(t);
  w.person(600000);
  const runId = w.booked();
  const agent = getAction('payroll_run_pay').run({ ...w.fx.deps, actor: 'agent' }, { workspaceId: w.fx.workspaceId, runId, bankAccountId: w.bankAccountId, confirm: true, idempotencyKey: key() });
  assert.equal(agent.error, 'person_only', JSON.stringify(agent));
  w.call('invite_member', { email: 'l.o@muster.example', role: 'viewer' });
  const { id } = w.fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get();
  const rights = ['hr.payroll', 'hr.sensitive', 'pay', 'post'];
  const roles = rights.map((missing) => w.call('define_role', { name: `Ohne ${missing}`, capabilities: ['hr.read', 'read_master_data', 'read_members', ...rights.filter((r) => r !== missing)] }).roleId);
  for (const [i, missing] of rights.entries()) {
    fixtureDb(w.fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roles[i], w.fx.workspaceId, id);
    assert.equal(w.refused(runId).error, 'permission_denied', missing);
  }
  assert.deepEqual(w.balances(), [-600000, 0, 0]);
});

test('a run another one took the place of is not paid', (t) => {
  const w = book(t);
  const a = w.person(600000);
  const runId = w.booked();
  const paid = w.pay(runId);
  must(w.fx, 'reverse_entry', { entryId: paid.entryId, idempotencyKey: key() });
  w.call('payroll_run_reverse', { runId });
  const draftId = w.draft(JAN, { reopenRunId: runId });
  w.calculate(draftId);
  w.review(draftId);
  const second = w.call('payroll_run_release', { draftId }).runId;
  w.call('payroll_run_post', { runId: second, confirm: true });
  assert.equal(w.refused(runId).error, 'run_replaced');
  // The old payment stands again: the new run names it and asks.
  const reversal = w.fx.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(paid.entryId).id;
  must(w.fx, 'reverse_entry', { entryId: reversal, idempotencyKey: key() });
  assert.deepEqual(w.read('payroll_run_get', { runId: second }).warnings.map((x) => [x.code, x.netPayRunIds]), [['replaced_run_paid', [paid.netPayRunId]]]);
  assert.deepEqual(w.refused(second).employees, [{ employeeId: a, netPayRunId: paid.netPayRunId, paidMinor: 600000, netMinor: 600000 }]);
});

test('§H-TENANT: a run is paid in its own book only', (t) => {
  const w = book(t);
  w.person(600000);
  const runId = w.booked();
  const other = w.call('create_workspace', { name: 'Zweite Muster GmbH' }).workspaceId;
  w.fx.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio') ON CONFLICT (workspace_id, key) DO UPDATE SET value_json = excluded.value_json").run(other);
  w.promote(other);
  assert.equal(w.refused(runId, { workspaceId: other }).error, 'not_found');
  assert.equal(w.state(runId), 'posted');
});
