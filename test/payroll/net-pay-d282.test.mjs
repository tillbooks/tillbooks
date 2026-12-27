// D282 point 3 and D281 (loh-run-release), 17.12.2026: the net-pay defects the owner confirmed, each fixed behind a
// setting with a default. The pay day rolls back to the bank day before (`payroll.pay_day_roll`); a zero line no
// longer blocks the run and a negative one is never transferred (`payroll.zero_net`, `payroll.negative_net`); a
// second run in a month may pay people already paid (`payroll.net_pay_once_per`); and the run's posting and file can
// wait for another person's release (`payroll.run_release_by_other`). Synthetic people, IBANs and dates only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, capCtx, secondWorkspace, must, setSetting, counts, debitBalance, xmlOf, IBAN_A, IBAN_B } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay, payDateFor, previousBankDay, parseBankHolidays, listPayrollNetPayRuns, parseNetPayList } from '../../dist/core/payroll/payout.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const PAY = ['hr.payroll', 'pay', 'post', 'hr.read'];

function twoPeople(t) {
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'da').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster', name: 'Noah Muster' }, 'db').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'dpa' }), 'profile a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: b, iban: IBAN_B, idempotencyKey: 'dpb' }), 'profile b');
  return { a, b };
}

// --- li-run-schedule: payroll.pay_day_roll ---------------------------------------------------------------

test('li-run-schedule: a pay day 31 never slips into the next month; previous is the default', () => {
  assert.equal(settingDef('payroll.pay_day_roll')?.default, 'previous');
  const t = world();
  setSetting(t.ctx, 'payroll.pay_day', 31);
  // 31.01.2027 is a Sunday: the bank day before is Friday 29.01.2027, never 01.02.2027 (the defect, F5).
  assert.equal(payDateFor(t.ctx, '2027-01'), '2027-01-29');
  // 31.10.2026 a Saturday: Friday 30.10.
  assert.equal(payDateFor(t.ctx, '2026-10'), '2026-10-30');
  // 31.12.2026 clears under SIC (a Thursday): it stays, in its year.
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-31');
  setSetting(t.ctx, 'payroll.pay_day', 25);
  // 25.12.2026 (Christmas, SIC closed): Thursday 24.12., not Monday 28.12.
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-24');
  // Whit Monday 25.05.2026: Friday 22.05.
  assert.equal(payDateFor(t.ctx, '2026-05'), '2026-05-22');
});

test('li-run-schedule: a pay day early in the month whose bank day before is in the last month stays in its month', () => {
  const t = world();
  setSetting(t.ctx, 'payroll.pay_day', 1);
  // 01.05.2028 is a Monday and SIC closed; the day before is in April, so the next bank day of May: 02.05.
  assert.equal(payDateFor(t.ctx, '2028-05'), '2028-05-02');
  // 01.01.2027 (Friday, SIC closed), 02.01. closed, then the weekend: Monday 04.01.2027, still January.
  assert.equal(payDateFor(t.ctx, '2027-01'), '2027-01-04');
});

test('li-run-schedule: previousBankDay skips the weekend, the own list and the SIC days', () => {
  const none = parseBankHolidays('');
  assert.equal(previousBankDay('2026-11-29', none, 'own_list'), '2026-11-27', 'a Sunday goes to Friday');
  assert.equal(previousBankDay('2026-11-25', none, 'sic'), '2026-11-25', 'an ordinary Wednesday stays');
  assert.equal(previousBankDay('2026-04-06', none, 'sic'), '2026-04-02', 'Easter Monday, the weekend and Good Friday');
  assert.equal(previousBankDay('2026-04-06', none, 'own_list'), '2026-04-06', 'own_list: Easter Monday stays');
  assert.equal(previousBankDay('2026-11-25', parseBankHolidays('11-25,11-24'), 'own_list'), '2026-11-23', 'the own list counts');
});

test('li-run-schedule: next keeps the roll forward and warns when it leaves the month', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.pay_day', 31);
  setSetting(t.ctx, 'payroll.pay_day_roll', 'next');
  assert.equal(payDateFor(t.ctx, '2027-01'), '2027-02-01');
  const pv = must(payrollNetPay(t.ctx, { runMonth: '2027-01', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'roll-n' }), 'preview');
  assert.equal(pv.preview.executionDate, '2027-02-01');
  assert.ok(pv.warnings.some((w) => w.code === 'pay_day_next_month'));
  setSetting(t.ctx, 'payroll.pay_day_roll', 'previous');
  const pv2 = must(payrollNetPay(t.ctx, { runMonth: '2027-01', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'roll-p' }), 'preview');
  assert.equal(pv2.preview.executionDate, '2027-01-29');
  assert.ok(!(pv2.warnings ?? []).some((w) => w.code === 'pay_day_next_month'));
});

// --- li-net-zero: payroll.zero_net and payroll.negative_net ------------------------------------------------

test('li-net-zero: a zero line is left out and named; the others are paid and booked; refuse restores the stop', () => {
  assert.equal(settingDef('payroll.zero_net')?.default, 'skip');
  const t = world();
  const { a, b } = twoPeople(t);
  const lines = [{ employeeId: a, netMinor: 250000 }, { employeeId: b, netMinor: 0 }];
  const res = must(payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines, controlTotalMinor: 250000, confirm: true, idempotencyKey: 'z1' }), 'run');
  assert.equal(res.run.fileTotalMinor, 250000);
  assert.equal(res.run.nbOfTxs, 1);
  assert.equal(res.run.persons.length, 1);
  assert.ok(!xmlOf(res).includes(IBAN_B), 'no transfer to the zero line');
  const skipped = res.warnings.find((w) => w.code === 'net_lines_skipped');
  assert.deepEqual(skipped.lines.map((l) => [l.employeeId, l.netMinor, l.reason]), [[b, 0, 'zero_net']]);
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 250000, 'the clearing debit is what is paid');
  // refuse: the behaviour before 17.12.2026.
  const t2 = world();
  const p2 = twoPeople(t2);
  setSetting(t2.ctx, 'payroll.zero_net', 'refuse');
  const refused = payrollNetPay(t2.ctx, { runMonth: '2026-11', bankAccountId: t2.bankAccountId, lines: [{ employeeId: p2.a, netMinor: 250000 }, { employeeId: p2.b, netMinor: 0 }], idempotencyKey: 'z2' });
  assert.equal(refused.error, 'invalid_amount');
  assert.equal(refused.setting, 'payroll.zero_net');
});

test('li-net-zero: a zero line needs no IBAN; a list of only zeros pays nothing', () => {
  const t = world();
  const { a } = twoPeople(t);
  const noIban = addEmployee(t.ctx, { firstName: 'Mia', lastName: 'Ohnekonto', name: 'Mia Ohnekonto' }, 'dz').employeeId;
  const pv = must(payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 1000 }, { employeeId: noIban, netMinor: 0 }], idempotencyKey: 'z3' }), 'preview');
  assert.equal(pv.preview.nbOfTxs, 1);
  const none = payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 0 }], confirm: true, idempotencyKey: 'z4' });
  assert.equal(none.error, 'nothing_to_pay');
});

test('li-net-zero: a negative net is never transferred: refuse (default) stops the run, skip leaves it out', () => {
  assert.equal(settingDef('payroll.negative_net')?.default, 'refuse');
  const t = world();
  const { a, b } = twoPeople(t);
  const before = counts(t.store, t.workspaceId);
  const lines = [{ employeeId: a, netMinor: 250000 }, { employeeId: b, netMinor: -12000 }];
  const refused = payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines, confirm: true, idempotencyKey: 'n1' });
  assert.equal(refused.error, 'negative_net');
  assert.equal(refused.employeeId, b);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
  setSetting(t.ctx, 'payroll.negative_net', 'skip');
  // The payroll program's control total is the list as listed, the negative line included.
  const res = must(payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines, controlTotalMinor: 238000, confirm: true, idempotencyKey: 'n2' }), 'run');
  assert.equal(res.run.fileTotalMinor, 250000);
  assert.equal(res.run.transfers.every((tr) => tr.amountMinor > 0), true);
  assert.ok(!xmlOf(res).includes(IBAN_B));
  assert.equal(res.warnings.find((w) => w.code === 'net_lines_skipped').lines[0].reason, 'negative_net');
});

test('li-net-zero: the CSV list reads a zero and a negative line; a non-integer still refuses', () => {
  const parsed = parseNetPayList('employee_id;net_rappen\nemp_a;150000\nemp_b;0\nemp_c;-500\n');
  assert.deepEqual(parsed.lines.map((l) => l.netMinor), [150000, 0, -500]);
  assert.equal(parseNetPayList('employee_id;net_rappen\nemp_a;12.50\n').error, 'invalid_amount');
  assert.equal(parseNetPayList('employee_id;net_rappen\nemp_a;--5\n').error, 'invalid_amount');
});

// --- li-netpay-per-run: payroll.net_pay_once_per --------------------------------------------------------

test('li-netpay-per-run: month (default) refuses a second run; run pays people already paid and names the run', () => {
  assert.equal(settingDef('payroll.net_pay_once_per')?.default, 'month');
  const t = world();
  const { a, b } = twoPeople(t);
  must(payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }], confirm: true, idempotencyKey: 'm1' }), 'first');
  const bonus = { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], confirm: true };
  assert.equal(payrollNetPay(t.ctx, { ...bonus, idempotencyKey: 'm2' }).error, 'month_already_paid');
  assert.equal(payrollNetPay(t.ctx, { ...bonus, supplementary: true, overrideReason: 'Bonus', idempotencyKey: 'm3' }).error, 'employee_already_paid');
  setSetting(t.ctx, 'payroll.net_pay_once_per', 'run');
  const before = counts(t.store, t.workspaceId);
  const res = must(payrollNetPay(t.ctx, { ...bonus, idempotencyKey: 'm4' }), 'bonus run');
  assert.equal(res.run.fileTotalMinor, 100000);
  assert.ok(res.warnings.some((w) => w.code === 'month_has_runs' && w.runIds.length === 1));
  // Idempotent on ROWS: the replay writes nothing.
  const after = counts(t.store, t.workspaceId);
  must(payrollNetPay(t.ctx, { ...bonus, idempotencyKey: 'm4' }), 'replay');
  assert.deepEqual(counts(t.store, t.workspaceId), after);
  assert.equal(after.runs, before.runs + 1);
  assert.equal(after.entries, before.entries + 1);
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 1000000);
});

// --- loh-run-release: payroll.run_release_by_other -------------------------------------------------------

test('loh-run-release: off (default) writes in one step; on prepares, books nothing, and only another person releases', () => {
  assert.equal(settingDef('payroll.run_release_by_other')?.default, 'off');
  const t = world();
  const { a, b } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const eva = capCtx(t, 'eva', PAY);
  const input = { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }] };
  const pv = must(payrollNetPay(tim, { ...input, idempotencyKey: 'r0' }), 'preview');
  assert.ok(pv.warnings.some((w) => w.code === 'release_by_other'));
  const before = counts(t.store, t.workspaceId);
  const prepared = must(payrollNetPay(tim, { ...input, confirm: true, idempotencyKey: 'r1' }), 'prepare');
  assert.equal(prepared.awaitingRelease, true);
  assert.equal(prepared.xmlBase64, undefined, 'no payment file before the release');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing booked, no file, no run');
  assert.deepEqual(must(payrollNetPay(tim, { ...input, confirm: true, idempotencyKey: 'r1' }), 'replay'), prepared, 'the prepare replays');
  const id = prepared.releaseRequestId;
  const listed = must(listPayrollNetPayRuns(t.ctx, {}), 'list');
  assert.deepEqual(listed.awaitingRelease.map((q) => [q.releaseRequestId, q.fileTotalMinor, q.preparedBy]), [[id, 900000, 'tim']]);

  const release = { releaseRequestId: id, runMonth: '2026-11', bankAccountId: t.bankAccountId };
  assert.equal(payrollNetPay(tim, { ...release, confirm: true, idempotencyKey: 'r2' }).error, 'release_by_creator');
  assert.equal(payrollNetPay(eva, { ...release, runMonth: '2026-10', confirm: true, idempotencyKey: 'r3' }).error, 'release_mismatch');
  assert.equal(payrollNetPay(eva, { ...release, lines: input.lines, confirm: true, idempotencyKey: 'r3b' }).error, 'invalid_input');
  const look = must(payrollNetPay(eva, { ...release, idempotencyKey: 'r4' }), 'release preview');
  assert.ok(look.warnings.some((w) => w.code === 'release_preview' && w.preparedBy === 'tim'));
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  const done = must(payrollNetPay(eva, { ...release, confirm: true, idempotencyKey: 'r5' }), 'release');
  assert.equal(done.preparedBy, 'tim');
  assert.match(xmlOf(done), /<CtrlSum>9000\.00<\/CtrlSum>/);
  const after = counts(t.store, t.workspaceId);
  assert.equal(after.runs, before.runs + 1);
  assert.equal(after.entries, before.entries + 1);
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 900000);
  // Idempotent on ROWS, and released once.
  must(payrollNetPay(eva, { ...release, confirm: true, idempotencyKey: 'r5' }), 'replay');
  assert.deepEqual(counts(t.store, t.workspaceId), after);
  assert.equal(payrollNetPay(eva, { ...release, confirm: true, idempotencyKey: 'r6' }).error, 'already_released');
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {}), 'list').awaitingRelease.length, 0);
  // §H-TENANT: another book neither sees nor releases it.
  const other = secondWorkspace(t);
  assert.equal(must(listPayrollNetPayRuns(other.ctx, {}), 'other list').awaitingRelease.length, 0);
});

test('loh-run-release: a release is bound to the prepared plan; a changed IBAN refuses it', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const eva = capCtx(t, 'eva', PAY);
  const prepared = must(payrollNetPay(tim, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 'b1' }), 'prepare');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_B, idempotencyKey: 'b-iban' }), 'iban change');
  const before = counts(t.store, t.workspaceId);
  const res = payrollNetPay(eva, { releaseRequestId: prepared.releaseRequestId, runMonth: '2026-11', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'b2' });
  assert.equal(res.error, 'release_plan_changed');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

test('loh-run-release: a released run is undone like any run, by reversing its entry', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const eva = capCtx(t, 'eva', PAY);
  const prepared = must(payrollNetPay(tim, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 'u1' }), 'prepare');
  const done = must(payrollNetPay(eva, { releaseRequestId: prepared.releaseRequestId, runMonth: '2026-11', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'u2' }), 'release');
  must(reverseEntry(t.ctx, { entryId: done.entryId, idempotencyKey: 'u3' }), 'reverse');
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 0);
});

// --- critic r1 (D281, loh-run-release) ---------------------------------------------------------------

test('loh-run-release: an agent seat may prepare and withdraw, never release', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const agent = capCtx(t, 'agent', PAY);
  const prepared = must(payrollNetPay(tim, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 'g1' }), 'prepare');
  const release = { releaseRequestId: prepared.releaseRequestId, runMonth: '2026-11', bankAccountId: t.bankAccountId };
  const before = counts(t.store, t.workspaceId);
  assert.equal(payrollNetPay(agent, { ...release, confirm: true, idempotencyKey: 'g2' }).error, 'person_only');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'the refused release wrote nothing');
});

test('loh-run-release: a prepared run is withdrawn for good; the right run is then released', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const eva = capCtx(t, 'eva', PAY);
  const base = { runMonth: '2026-11', bankAccountId: t.bankAccountId };
  const wrong = must(payrollNetPay(tim, { ...base, lines: [{ employeeId: a, netMinor: 3000000 }], confirm: true, idempotencyKey: 'w1' }), 'wrong prepare');
  const right = must(payrollNetPay(tim, { ...base, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 'w2' }), 'right prepare');
  const before = counts(t.store, t.workspaceId);
  const w = must(payrollNetPay(tim, { ...base, releaseRequestId: wrong.releaseRequestId, withdraw: true, confirm: true, idempotencyKey: 'w3' }), 'withdraw');
  assert.equal(w.withdrawn, true);
  assert.deepEqual(must(payrollNetPay(tim, { ...base, releaseRequestId: wrong.releaseRequestId, withdraw: true, confirm: true, idempotencyKey: 'w3' }), 'replay'), w);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a withdrawal books nothing and pays nothing');
  assert.equal(payrollNetPay(eva, { ...base, releaseRequestId: wrong.releaseRequestId, confirm: true, idempotencyKey: 'w4' }).error, 'release_withdrawn');
  assert.deepEqual(must(listPayrollNetPayRuns(t.ctx, {}), 'list').awaitingRelease.map((q) => q.releaseRequestId), [right.releaseRequestId]);
  const done = must(payrollNetPay(eva, { ...base, releaseRequestId: right.releaseRequestId, confirm: true, idempotencyKey: 'w5' }), 'release');
  assert.match(xmlOf(done), /<CtrlSum>3000\.00<\/CtrlSum>/);
  assert.equal(payrollNetPay(eva, { ...base, releaseRequestId: right.releaseRequestId, withdraw: true, confirm: true, idempotencyKey: 'w6' }).error, 'already_released');
});

test('loh-run-release: switching the rule off later does not let the preparer release his own prepared run', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const prepared = must(payrollNetPay(tim, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 's1' }), 'prepare');
  setSetting(t.ctx, 'payroll.run_release_by_other', 'off');
  const res = payrollNetPay(tim, { releaseRequestId: prepared.releaseRequestId, runMonth: '2026-11', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 's2' });
  assert.equal(res.error, 'release_by_creator');
});

test('loh-run-release: a releaser who reuses the preparer\'s key still releases (separate key scope)', () => {
  const t = world();
  const { a } = twoPeople(t);
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(t, 'tim', PAY);
  const eva = capCtx(t, 'eva', PAY);
  const prepared = must(payrollNetPay(tim, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 300000 }], confirm: true, idempotencyKey: 'same' }), 'prepare');
  const done = must(payrollNetPay(eva, { releaseRequestId: prepared.releaseRequestId, runMonth: '2026-11', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'same' }), 'release');
  assert.equal(done.awaitingRelease, undefined);
  assert.ok(done.runId);
});

test('payroll.run_release_lock=manage_members: a payer can no longer switch the rule off; the default keeps today', () => {
  assert.equal(settingDef('payroll.run_release_lock')?.default, 'pay');
  const t = world();
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const payer = capCtx(t, 'tim', [...PAY, 'manage_settings']);
  // Default: the payer switches it.
  must(settingsSet(payer, { key: 'payroll.run_release_by_other', value: 'off', idempotencyKey: 'l1' }), 'payer switches under the default');
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  setSetting(t.ctx, 'payroll.run_release_lock', 'manage_members');
  const refused = settingsSet(payer, { key: 'payroll.run_release_by_other', value: 'off', idempotencyKey: 'l2' });
  assert.equal(refused.error, 'setting_locked');
  const admin = capCtx(t, 'ada', [...PAY, 'manage_members']);
  must(settingsSet(admin, { key: 'payroll.run_release_by_other', value: 'off', idempotencyKey: 'l3' }), 'manage_members switches it');
});
