// @ts-nocheck
// Lohn L4: the money path where runs, claims, advances and closed periods, a second person, the 13th, two doors and two
// workspaces meet. SYNTHETIC BY CONSTRUCTION: people, IBANs, rates and amounts are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { lockPeriod, reverseEntry } from '../../dist/core/ledger/index.js';
import { listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { listPayrollNetPayRuns, payrollNetPay } from '../../dist/core/payroll/payout.js';
import { settledWages } from '../../dist/core/payroll/settledWages.js';
import { tableChecksums } from './guard-support.mjs';
import { IBAN, key, MONTH, must as mustVerb, runBook } from './lohn-l4-run-support.mjs';
import { advance, bal, book27, carry, figures, handRefund, must, pay, paidIn, set, setOff, settle, stornoOn } from './lohn-l4-support.mjs';

const LINES = (t, netMinor = 300000) => [{ employeeId: t.P, netMinor }, { employeeId: t.Q, netMinor: 500000 }];
/** The money tables, for «nothing was written». */
const money = (t) => JSON.stringify(['journal_entry', 'journal_line', 'payroll_net_pay_runs', 'payroll_net_pay_items', 'payroll_net_claims', 'payroll_net_claim_lines', 'payroll_net_claim_moves', 'payroll_advances', 'payroll_advance_offsets'].map((n) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${n}`).get().n));

// --- closed periods ------------------------------------------------------------------------------------------------------------

test('a closed month takes no offset, no refund, no advance, no write-off and no reversal, and keeps every figure', () => {
  const t = book27({ advances: true });
  set(t, 'payroll.claim_offset', 'by_run');
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  must(advance(t, 2000, '2027-01-10', 'a1'));
  const over = carry(t, '2027-01', -4000, 'jan');
  paidIn(t, over.claim.claimId, 4000, '2027-02-01', 'pi');
  stornoOn(t, over.run.entryId, '2027-02-10', 'jan-rev');
  const open = carry(t, '2027-02', -8000, 'feb');
  const mar = must(pay(t, '2027-03', LINES(t, 5000), 'mar'), 'March takes the advance and part of the claim');
  assert.deepEqual([figures(t, over.claim.claimId), figures(t, open.claim.claimId)], [[0, 0], [0, 5000]]);
  for (const period of ['2027-03', '2027-04']) must(lockPeriod(t.ctx, { period, kind: 'hard', idempotencyKey: `lk-${period}` }));
  const before = [money(t), bal(t, '1140'), bal(t, '2260'), figures(t, open.claim.claimId)];
  const refused = {
    run: pay(t, '2027-04', LINES(t), 'apr'),
    advance: advance(t, 1000, '2027-04-05', 'a2'),
    writeOff: settle(t, { claimId: open.claim.claimId, kind: 'written_off', amountMinor: 1000, date: '2027-04-05', reason: 'x', idempotencyKey: 'wo' }),
    reversal: reverseEntry(t.ctx, { entryId: mar.entryId, date: '2027-03-31', idempotencyKey: 'mar-rev' }),
  };
  assert.deepEqual(Object.entries(refused).map(([k, r]) => [k, r.error]), Object.keys(refused).map((k) => [k, 'period_locked']));
  assert.deepEqual([money(t), bal(t, '1140'), bal(t, '2260'), figures(t, open.claim.claimId)], before);
  // An open month takes the reversal of the closed one: the claim, the advance and the refund are back.
  stornoOn(t, mar.entryId, '2027-05-02', 'mar-rev-may');
  assert.deepEqual([figures(t, over.claim.claimId), figures(t, open.claim.claimId)], [[4000, 0], [0, 8000]]);
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {})).advances[0].openMinor, 2000);
  assert.equal(bal(t, '1140'), 2000 + 8000 - 4000);
});

// --- the day a set-off counts from (N4) ------------------------------------------------------------------------------------------

test('set-off days against a model of their own: allowed from a day exactly when both amounts stood on every day since', () => {
  let state = 4711;
  const int = (a, b) => a + Math.floor(((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * (b - a + 1));
  const day = (n) => new Date(Date.UTC(2027, 0, n)).toISOString().slice(0, 10);
  let yes = 0;
  let no = 0;
  for (let round = 0; round < 25; round += 1) {
    const t = book27();
    set(t, 'payroll.claim_set_off', 'same_person');
    const events = { from: [], to: [] };
    const n1 = carry(t, '2027-01', -8000, 'n1');
    const n2 = carry(t, '2027-02', -8000, 'n2');
    const [from, to] = [n1.claim.claimId, n2.claim.claimId];
    const dateOf = (entryId) => t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(entryId).date;
    events.to.push([dateOf(n2.run.entryId), 8000]);
    // What `from` owes: 80.00 paid in, the run fallen on day 70, parts paid back and some of those payments reversed.
    paidIn(t, from, 8000, day(65), 'pi');
    stornoOn(t, n1.run.entryId, day(70), 'n1-rev');
    events.from.push([day(70), 8000]);
    let owed = 8000;
    let open = 8000;
    for (let i = 0; i < int(1, 3); i += 1) {
      const amount = int(1, 4) * 1000;
      const on = int(80, 200);
      if (amount < owed) {
        const entryId = handRefund(t, amount, day(on), `rf-${i}`);
        must(settle(t, { claimId: from, kind: 'refunded', amountMinor: amount, entryId, payerConfirmed: true, reason: 'x', idempotencyKey: `rf-m-${i}` }));
        events.from.push([day(on), -amount]);
        owed -= amount;
        if (int(0, 2) > 0) { const back = on + int(1, 80); stornoOn(t, entryId, day(back), `rf-r-${i}`); events.from.push([day(back), amount]); owed += amount; }
      }
      const paid = int(1, 4) * 1000;
      const at = int(80, 200);
      if (paid < open) {
        const { entryId } = paidIn(t, to, paid, day(at), `to-${i}`);
        events.to.push([day(at), -paid]);
        open -= paid;
        if (int(0, 2) > 0) { const back = at + int(1, 80); stornoOn(t, entryId, day(back), `to-r-${i}`); events.to.push([day(back), paid]); open += paid; }
      }
    }
    assert.deepEqual([figures(t, from)[0], figures(t, to)[1]], [owed, open]);
    const least = (list, since) => {
      const days = [since, ...list.map(([d]) => d).filter((d) => d > since)];
      return Math.min(...days.map((d) => list.filter(([on]) => on <= d).reduce((n, [, x]) => n + x, 0)));
    };
    for (let i = 0; i < 12; i += 1) {
      const amount = Math.min(int(1, 8) * 1000, owed, open);
      const on = day(int(60, 300));
      const want = least(events.from, on) >= amount && least(events.to, on) >= amount;
      const got = setOff(t, to, from, amount, on, `look-${i}`, { confirm: false });
      assert.equal(got.ok, want, JSON.stringify({ round, amount, on, events, got }));
      if (want) yes += 1;
      else {
        no += 1;
        // The day it names is the first allowed one.
        assert.equal(least(events.from, got.earliest) >= amount && least(events.to, got.earliest) >= amount, true);
        const before = new Date(Date.parse(got.earliest) - 86400000).toISOString().slice(0, 10);
        assert.equal(least(events.from, before) >= amount && least(events.to, before) >= amount, false);
      }
    }
  }
  assert.equal(yes > 60 && no > 60, true, `both answers often: ${yes}, ${no}`);
});

// --- a second person releases the payment -------------------------------------------------------------------------------------------

test('payroll.run_release_by_other: a prepared run with an offset, a refund and an advance is released by another person, once', () => {
  const t = book27({ advances: true });
  for (const [k, v] of [['payroll.claim_offset', 'by_run'], ['payroll.claim_overpaid', 'pay_with_next_run'], ['payroll.run_release_by_other', 'off']]) set(t, k, v);
  const over = carry(t, '2027-01', -3000, 'jan');
  paidIn(t, over.claim.claimId, 3000, '2027-02-01', 'pi');
  stornoOn(t, over.run.entryId, '2027-02-10', 'jan-rev');
  const open = carry(t, '2027-02', -8000, 'feb');
  must(advance(t, 2000, '2027-03-01', 'a1'));
  assert.deepEqual([figures(t, over.claim.claimId), figures(t, open.claim.claimId)], [[3000, 0], [0, 8000]]);
  set(t, 'payroll.run_release_by_other', 'on');
  const before = money(t);
  const prepared = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([prepared.awaitingRelease, money(t)], [true, before], 'preparing books nothing');
  // The advance account moves meanwhile: what the run settles stays on its own account, so the plan is the same.
  must(createAccount(t.ctx, { number: '1145', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'acc-1145' }));
  set(t, 'payroll.advance_account', '1145');
  const release = { runMonth: '2027-03', bankAccountId: t.bankAccountId, releaseRequestId: prepared.releaseRequestId, confirm: true };
  assert.equal(payrollNetPay(t.ctx, { ...release, idempotencyKey: 'self' }).ok, false, 'not by the person who prepared it');
  assert.equal(money(t), before);
  const other = { ...t.ctx, actor: 'user_2' };
  const done = must(payrollNetPay(other, { ...release, idempotencyKey: 'rel' }));
  assert.deepEqual([bal(t, '1140'), bal(t, '1145'), figures(t, open.claim.claimId), figures(t, over.claim.claimId)], [0, 0, [0, 0], [0, 0]]);
  assert.deepEqual(done.run.persons, prepared.run.persons);
  assert.equal(payrollNetPay(other, { ...release, idempotencyKey: 'rel-2' }).ok, false, 'once');
  assert.equal(settledWages(t.ctx, { employeeId: t.P, runMonth: '2027-03' }).length, 1);
});

// --- the 13th -------------------------------------------------------------------------------------------------------------------

test('a 13th entered for the month is paid as entered: no pro rata, no rounding, once, also over a correction and a month taken back', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire({ amountMinor: 433335 });
  const { runId } = w.release(MONTH, { entries: [{ employeeId: p.id, wagetypeNumber: '1300', amountMinor: 216668 }] });
  const of = (id) => w.read('payroll_run_get', { runId: id }).lines.map((l) => [l.wagetypeNumber, l.accountNumber, l.amountMinor]);
  assert.deepEqual(of(runId), [['1000', '5000', 433335], ['1300', '5000', 216668]]);
  const payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 650003 }], '2026-07-15');
  // The wage was wrong, the 13th was right: it is in neither side of the correction.
  w.raise(p.id, 440000);
  const c = w.call('payroll_run_correct', { runId, reason: 'Lohn falsch erfasst' });
  assert.deepEqual(c.lines.map((l) => [l.wagetypeNumber, l.amountMinor]), [['1000', -433335], ['1000', 440000]]);
  w.review(c.draftId);
  w.call('payroll_run_release', { draftId: c.draftId });
  mustVerb(w.fx, 'reverse_entry', { entryId: payment.entryId, idempotencyKey: key() });
  const draftId = w.draft(MONTH, { reopenRunId: runId, reason: 'Zahlung zurück' });
  assert.deepEqual(w.of(w.calculate(draftId), p.id), [440000, 216668], 'the 13th once');
});

// --- the two doors ----------------------------------------------------------------------------------------------------------------

test('REST and MCP answer the same and write the same: a net-pay run with an offset, and a payroll draft with its calculation', () => {
  const calls = (t) => [
    ['payroll_net_pay', { runMonth: '2027-02', bankAccountId: t.bankAccountId, lines: LINES(t, 5000), idempotencyKey: 'look' }],
    ['payroll_net_pay', { runMonth: '2027-02', bankAccountId: t.bankAccountId, lines: LINES(t, 5000), confirm: true, idempotencyKey: 'feb' }],
    ['payroll_net_pay', { runMonth: '2027-02', bankAccountId: t.bankAccountId, lines: LINES(t, 5000), supplementary: true, overrideReason: 'x', confirm: true, idempotencyKey: 'again' }],
    ['list_payroll_net_claims', {}],
    ['list_payroll_net_pay_runs', {}],
  ];
  const through = (door) => {
    const t = book27();
    set(t, 'payroll.claim_offset', 'by_run');
    carry(t, '2027-01', -8000, 'jan');
    const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'user_1', embedder: true };
    const answers = calls(t).map(([verb, input]) => door(deps, verb, { workspaceId: t.workspaceId, ...input }));
    // The keys of the settings the helper sets are counted up from book to book; every other table must be the same.
    const { idempotency: _keys, ...rows } = tableChecksums(t.store.db);
    return { answers, rows };
  };
  const rest = through((deps, verb, input) => handleRest(verb, input, deps).body);
  const mcp = through((deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text));
  assert.deepEqual(rest.answers.map((a) => a.ok), [true, true, false, true, true]);
  assert.equal(rest.answers[2].error, 'employee_already_paid');
  assert.deepEqual(mcp.answers, rest.answers);
  assert.deepEqual(mcp.rows, rest.rows);
});

test('REST and MCP answer the same: payroll_run_create, calculate, get and list over one book', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire();
  const input = (more) => ({ workspaceId: w.fx.workspaceId, ...more });
  const tool = (verb, more) => JSON.parse(callTool(w.fx.deps, verb, input(more)).content[0].text);
  const web = (verb, more) => handleRest(verb, input(more), w.fx.deps).body;
  const create = { month: MONTH, idempotencyKey: key() };
  const made = tool('payroll_run_create', create);
  assert.equal(made.ok, true);
  assert.deepEqual(web('payroll_run_create', create), made, 'one key, one draft, whichever door');
  const calc = { draftId: made.draftId, entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 5005 }], idempotencyKey: key() };
  const computed = web('payroll_run_calculate', calc);
  assert.equal(computed.ok, true);
  assert.deepEqual(tool('payroll_run_calculate', calc), computed);
  for (const [verb, more] of [['payroll_run_get', { draftId: made.draftId, recalculate: true }], ['list_payroll_runs', { all: true }], ['payroll_run_release', { draftId: made.draftId, idempotencyKey: key() }]]) assert.deepEqual(tool(verb, more), web(verb, more), verb);
  assert.equal(w.rows('run_drafts').length, 2, 'created and calculated, each once');
});

// --- two workspaces in one file -------------------------------------------------------------------------------------------------------

test('§H-TENANT live: two workspaces run, pay, correct and take back the same month in the same tables, each for itself', (t) => {
  const w = runBook(t, { live: true });
  const a = w.hire({ amountMinor: 500000 });
  const wsB = w.call('create_workspace', { name: 'Zweite Muster GmbH' }).workspaceId;
  const b = (verb, input = {}) => {
    const { body } = w.raw(verb, { workspaceId: wsB, ...input });
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  b('create_account', { number: '1140', name: 'Vorschüsse', type: 'asset' });
  const ledgerAccountId = w.fx.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(wsB).id;
  const bankAccountId = b('create_bank_account', { name: 'Lohnkonto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId }).bankAccountId;
  b('settings_set', { key: 'payroll.pay_net', value: 'on' });
  w.fx.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio') ON CONFLICT (workspace_id, key) DO UPDATE SET value_json = excluded.value_json").run(wsB);
  w.promote(wsB);
  const other = b('hr_employee_upsert', { employee: { firstName: 'Nives', lastName: 'Probenhalder B', employmentPct: 100, startsOn: '2026-01-01' } }).employeeId;
  b('payroll_profile_set', { employeeId: other, profile: { residenceCanton: 'BE', workCanton: 'BE', birthDate: '2012-03-14' } });
  b('payroll_payout_profile_set', { employeeId: other, iban: IBAN });
  b('payroll_person_pay_set', { employeeId: other, kind: 'basis', basis: 'monthly', amountMinor: 700000, validFrom: '2026-01-01' });
  const runB = () => {
    const { draftId } = b('payroll_run_create', { month: MONTH });
    b('payroll_run_calculate', { draftId });
    b('payroll_run_review', { draftId });
    return b('payroll_run_release', { draftId }).runId;
  };
  const listA = () => w.read('list_payroll_runs', { month: MONTH }).runs.map((r) => [r.runId, r.state, r.sums.grossMinor]);
  const listB = () => b('list_payroll_runs', { month: MONTH }).runs.map((r) => [r.runId, r.state, r.sums.grossMinor]);

  const { runId: idA } = w.release();
  const idB = runB();
  assert.deepEqual([listA(), listB()], [[[idA, 'released', 500000]], [[idB, 'released', 700000]]]);
  // B is paid: A is not, and is taken back without touching B.
  b('payroll_net_pay', { runMonth: MONTH, bankAccountId, lines: [{ employeeId: other, netMinor: 700000 }], executionDate: '2026-07-15', overrideReason: 'Zahltag im Test', confirm: true });
  assert.deepEqual([listA()[0][1], listB()[0][1]], ['released', 'paid']);
  w.raise(a.id, 510000);
  const draftId = w.draft(MONTH, { reopenRunId: idA, reason: 'Neu' });
  w.calculate(draftId);
  w.review(draftId);
  const second = w.call('payroll_run_release', { draftId }).runId;
  assert.deepEqual([listA(), listB()], [[[second, 'released', 510000]], [[idB, 'paid', 700000]]]);
  // A's run booked is A's, never B's; B is corrected, A is not.
  w.call('payroll_run_post', { runId: second, confirm: true });
  assert.deepEqual([listA()[0][1], listB()[0][1]], ['posted', 'paid']);
  const row = b('payroll_person_pay_get', { employeeId: other });
  assert.equal(JSON.stringify(row).includes(a.id), false);
  const everything = [...w.rows('runs'), ...w.rows('run_lines')];
  assert.deepEqual([...new Set(everything.filter((r) => r.workspace_id === wsB).map((r) => r.employee_id ?? r.id))].sort(), [idB, other].sort());
  assert.deepEqual(settledWages({ ...w.ctx(), workspaceId: wsB }, {}).map((s) => s.employeeId), [other]);
  assert.equal(settledWages(w.ctx(), { runMonth: MONTH }).length, 0);
});

// --- 2270 -----------------------------------------------------------------------------------------------------------------------

test('2270 clears with the FAK\'s bill also when the allowance came with a correction', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire();
  const balance = (number) => w.fx.db.prepare('SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = ?').get(w.fx.workspaceId, number).n;
  const before = [balance('2270'), balance('5000'), balance('2260')];
  const { runId } = w.release();
  w.payOut(MONTH, [{ employeeId: p.id, netMinor: 600000 }], '2026-07-15');
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Kinderzulage', wagetypeNumber: '3500', amountMinor: 21500, validFrom: '2026-01-01' });
  const c = w.call('payroll_run_correct', { runId, reason: 'Zulage nachgemeldet' });
  w.review(c.draftId);
  const corrected = w.call('payroll_run_release', { draftId: c.draftId }).runId;
  // Both runs of the month posted on their own accounts, with 900.00 of contributions, then the bill of the FAK.
  const lines = [runId, corrected].flatMap((id) => w.read('payroll_run_get', { runId: id }).lines);
  assert.deepEqual(lines.map((l) => [l.accountNumber, l.amountMinor]), [['5000', 600000], ['2270', 21500]]);
  mustVerb(w.fx, 'wage_journal_post', {
    entryDate: '2026-06-30', confirm: true, idempotencyKey: key(),
    lines: [...lines.map((l) => ({ accountNumber: l.accountNumber, debitMinor: l.amountMinor, creditMinor: 0 })), { accountNumber: '5700', debitMinor: 90000, creditMinor: 0 }, { accountNumber: '2270', debitMinor: 0, creditMinor: 90000 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 621500 }],
  });
  mustVerb(w.fx, 'payroll_settlement_post', { kind: 'insurer_bill', insurer: 'fak', contributionsMinor: 90000, allowancesMinor: 21500, entryDate: '2026-07-10', confirm: true, idempotencyKey: key() });
  assert.deepEqual([balance('2270') - before[0], balance('5000') - before[1], balance('2260') - before[2]], [0, 600000, -21500], '2270 is clear, 2260 waits for the 215.00 of the correction');
});
