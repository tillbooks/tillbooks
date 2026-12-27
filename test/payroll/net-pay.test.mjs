// Q02, Nettolöhne auszahlen: the net-pay run (lo-imp-netpay, lo-use-netpay, lo-use-net-clearing, lo-pay-date,
// lo-pay-split, lo-pay-garnish, lo-pay-advance). The money invariants are asserted on ROWS: a preview writes
// nothing and does not consume the key (P8), a replay creates no second row, entry or file, the file total is
// the list total minus the offsets shown, every row is append-only, and a second workspace sees nothing.
//
// SYNTHETIC BY CONSTRUCTION: invented people, amounts and mod-97 IBANs (`payout-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  world, addEmployee, capCtx, secondWorkspace, must, setSetting, counts, debitBalance, xmlOf,
  IBAN_A, IBAN_A2, IBAN_B, IBAN_AMT, QR_IBAN,
} from './payout-support.mjs';
import {
  payrollPayoutProfileSet, payrollPayoutProfileGet, payrollNetPay, listPayrollNetPayRuns, payrollAdvancePost,
  payDateFor, nextWeekday, shareOf, parseNetPayList,
} from '../../dist/core/payroll/payout.js';
import { validatePain001 } from '../../dist/core/banking/pain001.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { uploadFile, getFileContent, deleteFile } from '../../dist/core/files/index.js';

function twoPeople(t) {
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'ea').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster', name: 'Noah Muster' }, 'eb').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, personnelRef: 'P-001', idempotencyKey: 'pa' }), 'profile a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: b, iban: IBAN_B, idempotencyKey: 'pb' }), 'profile b');
  return { a, b };
}

const NOV = '2026-11';

test('Q02: the preview lists every transfer and the posting, writes nothing and does not consume the key', () => {
  const t = world();
  const { a, b } = twoPeople(t);
  const before = counts(t.store, t.workspaceId);
  const input = { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 512345 }, { employeeId: b, netMinor: 430010 }], idempotencyKey: 'run-1' };
  const preview = must(payrollNetPay(t.ctx, input), 'preview');
  assert.equal(preview.preview.totalNetMinor, 942355);
  assert.equal(preview.preview.fileTotalMinor, 942355);
  assert.equal(preview.preview.nbOfTxs, 2);
  assert.equal(preview.preview.executionDate, '2026-11-25');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a preview writes no row');
  // The same key then confirms (P8: the preview did not consume it).
  const done = must(payrollNetPay(t.ctx, { ...input, confirm: true }), 'confirm');
  assert.ok(done.runId && done.entryId);
  const after = counts(t.store, t.workspaceId);
  assert.equal(after.runs, before.runs + 1);
  assert.equal(after.items, before.items + 2);
  assert.equal(after.entries, before.entries + 1);
});

test('Q02: confirm writes ONE pain.001 through A18 whose CtrlSum is the list total, and ONE entry Debit 2260 / Credit bank', () => {
  const t = world();
  const { a, b } = twoPeople(t);
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 512345 }, { employeeId: b, netMinor: 430010 }], confirm: true, idempotencyKey: 'run-2' }), 'run');
  const xml = xmlOf(res);
  assert.equal(validatePain001(xml).ok, true);
  assert.match(xml, /<NbOfTxs>2<\/NbOfTxs>/);
  assert.match(xml, /<CtrlSum>9423\.55<\/CtrlSum>/);
  assert.match(xml, /<ReqdExctnDt><Dt>2026-11-25<\/Dt><\/ReqdExctnDt>/);
  assert.ok(xml.includes(`<IBAN>${IBAN_A}</IBAN>`) && xml.includes(`<IBAN>${IBAN_B}</IBAN>`));
  assert.match(xml, /<Ustrd>Lohn 2026-11<\/Ustrd>/);
  assert.equal(res.transmitted, false);
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 942355, 'the clearing account is debited with the list total');
  assert.equal(debitBalance(t.store, t.workspaceId, '1020'), -942355, 'the bank is credited with the file total');
  const runs = must(listPayrollNetPayRuns(t.ctx), 'list').runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'standing');
  assert.equal(runs[0].fileTotalMinor, 942355);
});

test('Q02: a replay under the same key answers the same run and creates no second row, entry or file', () => {
  const t = world();
  const { a } = twoPeople(t);
  const input = { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], confirm: true, idempotencyKey: 'run-3' };
  const first = must(payrollNetPay(t.ctx, input), 'first');
  const mid = counts(t.store, t.workspaceId);
  const again = must(payrollNetPay(t.ctx, input), 'replay');
  assert.equal(again.runId, first.runId);
  assert.equal(again.entryId, first.entryId);
  assert.deepEqual(counts(t.store, t.workspaceId), mid);
  // A new key for the same month is refused while the run stands.
  const second = payrollNetPay(t.ctx, { ...input, idempotencyKey: 'run-3b' });
  assert.equal(second.ok, false);
  assert.equal(second.error, 'month_already_paid');
  assert.deepEqual(counts(t.store, t.workspaceId), mid);
});

test('Q02: reversing the run entry frees the month; the run reads reversed and its rows stay', () => {
  const t = world();
  const { a } = twoPeople(t);
  const first = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], confirm: true, idempotencyKey: 'r4' }), 'first');
  must(reverseEntry(t.ctx, { entryId: first.entryId, idempotencyKey: 'rev-r4' }), 'reverse');
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 0);
  assert.equal(must(listPayrollNetPayRuns(t.ctx), 'list').runs[0].status, 'reversed');
  must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100500 }], confirm: true, idempotencyKey: 'r4b' }), 'rerun');
  assert.equal(must(listPayrollNetPayRuns(t.ctx), 'list').runs.length, 2);
});

test('Q02: off by default, and refused until every paid person has an IBAN (l9)', () => {
  const t = world({ payNet: false });
  const { a } = twoPeople(t);
  const off = payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100 }], idempotencyKey: 'k' });
  assert.equal(off.error, 'net_pay_off');
  setSetting(t.ctx, 'payroll.pay_net', 'on');
  const c = addEmployee(t.ctx, { firstName: 'Mia', lastName: 'Ohnekonto', name: 'Mia Ohnekonto' }, 'ec').employeeId;
  const res = payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100 }, { employeeId: c, netMinor: 200 }], idempotencyKey: 'k2' });
  assert.equal(res.error, 'needs_employee_iban');
  assert.deepEqual(res.employees.map((e) => e.employeeId), [c]);
});

test('Q02: an IBAN in the list that differs from the recorded one is refused, or paid to the recorded one under warn', () => {
  const t = world();
  const { a } = twoPeople(t);
  const lines = [{ employeeId: a, netMinor: 100000, iban: IBAN_A2 }];
  const refused = payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines, confirm: true, idempotencyKey: 'm1' });
  assert.equal(refused.error, 'iban_mismatch');
  assert.equal(refused.mismatches[0].storedIban, IBAN_A);
  assert.equal(counts(t.store, t.workspaceId).runs, 0);
  setSetting(t.ctx, 'payroll.net_pay_iban_check', 'warn');
  const warned = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines, confirm: true, idempotencyKey: 'm2' }), 'warn');
  assert.equal(warned.warnings[0].code, 'iban_mismatch');
  assert.ok(xmlOf(warned).includes(`<IBAN>${IBAN_A}</IBAN>`));
  assert.ok(!xmlOf(warned).includes(IBAN_A2));
});

test('Q02: a control total that differs from the list is refused with the Rappen difference, writing nothing', () => {
  const t = world();
  const { a, b } = twoPeople(t);
  const res = payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }, { employeeId: b, netMinor: 50005 }], controlTotalMinor: 150000, confirm: true, idempotencyKey: 'ct' });
  assert.equal(res.error, 'control_total_mismatch');
  assert.equal(res.differenceMinor, 5);
  assert.equal(counts(t.store, t.workspaceId).runs, 0);
});

test('Q02: the list is read from a stored CSV by personnel_ref, linked to the run and kept for the retention period', () => {
  const t = world();
  const { b } = twoPeople(t);
  const csv = `personnel_ref;employee_id;net_rappen;iban\nP-001;;512345;${IBAN_A}\n;${b};430010;\n`;
  const up = must(uploadFile(t.ctx, { contentBase64: Buffer.from(csv).toString('base64'), filename: 'nettolohn.csv', mime: 'text/csv' }), 'upload');
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, fileRef: up.file.id, controlTotalMinor: 942355, confirm: true, idempotencyKey: 'csv' }), 'csv run');
  const row = t.store.db.prepare('SELECT entity_kind, retention_until FROM stored_file WHERE workspace_id = ? AND id = ?').get(t.workspaceId, up.file.id);
  assert.equal(row.entity_kind, 'payroll_net_pay_run');
  assert.equal(row.retention_until, '2036-12-31');
  const pain = t.store.db.prepare('SELECT entity_kind, retention_until FROM stored_file WHERE workspace_id = ? AND id = ?').get(t.workspaceId, res.painFileId);
  assert.deepEqual({ ...pain }, { entity_kind: 'payroll_net_pay_run', retention_until: '2036-12-31' });
  const del = deleteFile(t.ctx, { fileId: res.painFileId, confirmed: true });
  assert.equal(del.ok, false, 'a payroll file inside the retention period is not erasable');
  assert.deepEqual(parseNetPayList('employee_id,net_rappen\nx,12.50\n').error, 'invalid_amount');
});

test('Q02: reading a run file back needs hr.payroll', () => {
  const t = world();
  const { a } = twoPeople(t);
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 1000 }], confirm: true, idempotencyKey: 'gate' }), 'run');
  const reader = capCtx(t, 'bookkeeper', ['read_files', 'files.read', 'read_master_data']);
  const denied = getFileContent(reader, { fileId: res.painFileId });
  assert.equal(denied.ok, false);
  assert.equal(denied.capability, 'hr.payroll');
  const payroll = capCtx(t, 'owner2', ['hr.payroll']);
  assert.equal(getFileContent(payroll, { fileId: res.painFileId }).ok, true);
});

test('Q02: split and garnishment re-route the net; the parts sum to the net and the garnishment goes to the Betreibungsamt', () => {
  const t = world();
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'ga').employeeId;
  must(payrollPayoutProfileSet(t.ctx, {
    employeeId: a, iban: IBAN_A, splitIban: IBAN_A2, splitShareBp: 2500,
    garnishment: { payeeName: 'Betreibungsamt Musterstadt', iban: IBAN_AMT, amountMinor: 80000, reference: 'Betreibung Nr. 26-1234' },
    reason: 'Pfändungsankündigung vom 01.11.2026', idempotencyKey: 'gp',
  }), 'profile');
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500001 }], confirm: true, idempotencyKey: 'g1' }), 'run');
  const tr = res.run.transfers;
  const by = Object.fromEntries(tr.map((x) => [x.kind, x]));
  assert.equal(by.garnish.amountMinor, 80000);
  assert.equal(by.garnish.creditorIban, IBAN_AMT);
  assert.equal(by.garnish.reference, 'Betreibung Nr. 26-1234');
  assert.equal(by.split.amountMinor, shareOf(420001, 2500));
  assert.equal(by.net.amountMinor + by.split.amountMinor + by.garnish.amountMinor, 500001);
  assert.match(xmlOf(res), /<CtrlSum>5000\.01<\/CtrlSum>/);
  assert.match(xmlOf(res), /<Nm>Betreibungsamt Musterstadt<\/Nm>/);
  const audits = t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_garnishment'").get(t.workspaceId);
  assert.equal(audits.n, 1);
});

test('Q02: an advance books Debit 1140 / Credit bank and the next run offsets it; the file total is net minus the offset', () => {
  const t = world({ advances: true });
  const { a } = twoPeople(t);
  const preview = must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 150000, date: '2026-11-10', bankAccountId: t.bankAccountId, idempotencyKey: 'adv' }), 'preview');
  assert.equal(counts(t.store, t.workspaceId).advances, 0);
  assert.equal(preview.preview.amountMinor, 150000);
  const adv = must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 150000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv' }), 'advance');
  assert.equal(validatePain001(xmlOf(adv)).ok, true);
  assert.equal(debitBalance(t.store, t.workspaceId, '1140'), 150000);
  const again = must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 150000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv' }), 'replay');
  assert.equal(again.advanceId, adv.advanceId);
  assert.equal(counts(t.store, t.workspaceId).advances, 1);
  const run = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }], confirm: true, idempotencyKey: 'adv-run' }), 'run');
  assert.equal(run.run.totalOffsetMinor, 150000);
  assert.equal(run.run.fileTotalMinor, 350000);
  assert.match(xmlOf(run), /<CtrlSum>3500\.00<\/CtrlSum>/);
  assert.equal(debitBalance(t.store, t.workspaceId, '1140'), 0, 'the receivable is cleared by the offset');
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 500000);
});

test('Q02: advances are off by default and need the account in the chart', () => {
  const t = world();
  const { a } = twoPeople(t);
  assert.equal(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 100, date: '2026-11-10', bankAccountId: t.bankAccountId, idempotencyKey: 'x' }).error, 'advances_off');
  setSetting(t.ctx, 'payroll.advances', 'on');
  const res = payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 100, date: '2026-11-10', bankAccountId: t.bankAccountId, idempotencyKey: 'x' });
  assert.equal(res.error, 'account_not_found');
  assert.equal(res.setting, 'payroll.advance_account');
});

test('Q02: the payout profile is versioned, refuses a QR-IBAN and a bad check digit, and is append-only', () => {
  const t = world();
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'pv').employeeId;
  assert.equal(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: QR_IBAN, idempotencyKey: 'q' }).error, 'qr_iban_not_for_salary');
  const bad = IBAN_A.slice(0, 2) + (IBAN_A[2] === '9' ? '8' : '9') + IBAN_A.slice(3);
  assert.equal(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: bad, idempotencyKey: 'b' }).error, 'invalid_iban');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'v1' }), 'v1');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A2, idempotencyKey: 'v2' }), 'v2');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A2, idempotencyKey: 'v2' }), 'v2 replay');
  const got = must(payrollPayoutProfileGet(t.ctx, { employeeId: a }), 'get');
  assert.equal(got.profile.iban, IBAN_A2);
  assert.equal(got.profile.version, 2);
  assert.equal(got.history.length, 1);
  assert.throws(() => t.store.db.prepare('UPDATE payroll_payout_profiles SET iban = ? WHERE workspace_id = ?').run(IBAN_B, t.workspaceId), /immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_payout_profiles WHERE workspace_id = ?').run(t.workspaceId), /immutable/);
});

test('Q02: without hr.payroll every verb is refused, and a second workspace sees nothing (§H-TENANT)', () => {
  const t = world();
  const { a } = twoPeople(t);
  must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 1000 }], confirm: true, idempotencyKey: 'ten' }), 'run');
  const noRight = capCtx(t, 'bookkeeper', ['hr.read', 'hr.manage', 'pay', 'post']);
  assert.equal(payrollPayoutProfileGet(noRight, { employeeId: a }).error, 'permission_denied');
  assert.equal(listPayrollNetPayRuns(noRight).error, 'permission_denied');
  assert.equal(payrollNetPay(noRight, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [], idempotencyKey: 'n' }).error, 'permission_denied');
  const other = secondWorkspace(t);
  assert.equal(must(listPayrollNetPayRuns(other.ctx), 'other').runs.length, 0);
  assert.equal(payrollPayoutProfileGet(other.ctx, { employeeId: a }).error, 'not_found');
});

test('Q02: the pay date is payroll.pay_day clamped to the month end on the next weekday; an override needs a reason', () => {
  const t = world();
  assert.equal(nextWeekday('2026-10-25'), '2026-10-26'); // a Sunday
  assert.equal(payDateFor(t.ctx, '2026-11'), '2026-11-25');
  setSetting(t.ctx, 'payroll.pay_day', 31);
  // Clamped to 28.02.2026, a Saturday: the bank day before by default (D282 point 3, payroll.pay_day_roll).
  assert.equal(payDateFor(t.ctx, '2026-02'), '2026-02-27');
  setSetting(t.ctx, 'payroll.pay_day_roll', 'next');
  // `next`, the roll before 17.12.2026: on to the next weekday.
  assert.equal(payDateFor(t.ctx, '2026-02'), '2026-03-02');
  const { a } = twoPeople(t);
  const lines = [{ employeeId: a, netMinor: 1000 }];
  assert.equal(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines, executionDate: '2026-11-20', idempotencyKey: 'o' }).error, 'override_reason_required');
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines, executionDate: '2026-11-20', overrideReason: 'Weihnachtsferien der Buchhaltung', confirm: true, idempotencyKey: 'o2' }), 'override');
  assert.match(xmlOf(res), /<Dt>2026-11-20<\/Dt>/);
  const audit = t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_pay_date_override'").get(t.workspaceId);
  assert.equal(audit.n, 1);
});

// --- critic 25.11.2026, area 12 (D242) ---------------------------------------------------------------------

test('Q02 (critic 25.11): a second run in a paid month is refused by default; supplementary:true with an audited reason pays only the people not yet paid', () => {
  const t = world();
  const { a, b } = twoPeople(t);
  const base = { runMonth: NOV, bankAccountId: t.bankAccountId };
  must(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: a, netMinor: 500000 }], confirm: true, idempotencyKey: 'sup-1' }), 'first run');
  const before = counts(t.store, t.workspaceId);
  // Default: refused, as before.
  assert.equal(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: b, netMinor: 400000 }], confirm: true, idempotencyKey: 'sup-2' }).error, 'month_already_paid');
  // The override needs a reason.
  const noReason = payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: b, netMinor: 400000 }], supplementary: true, confirm: true, idempotencyKey: 'sup-3' });
  assert.equal(noReason.error, 'override_reason_required');
  // It never pays a person the month's standing run already paid, in the preview or on confirm.
  const twice = payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: a, netMinor: 100000 }, { employeeId: b, netMinor: 400000 }], supplementary: true, overrideReason: 'Eintritt vergessen', confirm: true, idempotencyKey: 'sup-4' });
  assert.equal(twice.error, 'employee_already_paid');
  assert.deepEqual(twice.employees.map((e) => e.employeeId), [a]);
  assert.equal(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: a, netMinor: 100000 }], supplementary: true, overrideReason: 'x', idempotencyKey: 'sup-4p' }).error, 'employee_already_paid');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'every refusal writes nothing');
  // The person not yet paid is paid, audited, the reason in the entry text.
  const sup = must(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: b, netMinor: 400000 }], supplementary: true, overrideReason: 'Eintritt vergessen', confirm: true, idempotencyKey: 'sup-5' }), 'supplementary');
  assert.equal(sup.run.supplementary, true);
  const text = t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(sup.entryId).description;
  assert.equal(text, 'Nettolöhne 2026-11, Nachzahlung', 'the entry carries the fixed marker only');
  assert.doesNotMatch(text, /Eintritt|vergessen/, 'no reason text where read_books reads it');
  const listed = must(listPayrollNetPayRuns(t.ctx), 'list').runs.find((r) => r.runId === sup.runId);
  assert.equal(listed.supplementaryReason, 'Eintritt vergessen', 'the reason stays on the audited run record');
  const audit = t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_net_pay_supplementary' AND entity_id = ?").get(t.workspaceId, sup.runId);
  assert.equal(audit.n, 1);
  const again = must(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: b, netMinor: 400000 }], supplementary: true, overrideReason: 'Eintritt vergessen', confirm: true, idempotencyKey: 'sup-5' }), 'replay');
  assert.equal(again.runId, sup.runId, 'a replay pays nothing twice');
  assert.equal(must(listPayrollNetPayRuns(t.ctx), 'list').runs.length, 2);
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 900000);
});

test('Q02 (security review 25.11): a person whose whole net an advance offset in run one is refused in a supplementary run', () => {
  const t = world({ advances: true });
  const { a, b } = twoPeople(t);
  must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 500000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-full' }), 'advance');
  const base = { runMonth: NOV, bankAccountId: t.bankAccountId };
  const first = must(payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }], confirm: true, idempotencyKey: 'off-1' }), 'run one');
  assert.equal(first.run.totalOffsetMinor, 500000);
  assert.equal(first.run.transfers.some((x) => x.employeeId === a), false, 'the offset left no transfer for the person');
  must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 100, date: '2026-11-12', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-2' }), 'second advance');
  const before = counts(t.store, t.workspaceId);
  const again = payrollNetPay(t.ctx, { ...base, lines: [{ employeeId: a, netMinor: 500000 }], supplementary: true, overrideReason: 'nochmals', confirm: true, idempotencyKey: 'off-2' });
  assert.equal(again.error, 'employee_already_paid');
  assert.deepEqual(again.employees.map((e) => e.employeeId), [a]);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
});

test('Q02 (critic 25.11): payroll.advance_deducted_by_provider: false (default) offsets with a double-dock warning; true leaves the net whole', () => {
  const t = world({ advances: true });
  const { a } = twoPeople(t);
  must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 150000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-d' }), 'advance');
  const input = { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }], idempotencyKey: 'dd-1' };
  const p = must(payrollNetPay(t.ctx, input), 'preview');
  assert.equal(p.preview.totalOffsetMinor, 150000);
  const w = (p.warnings ?? []).find((x) => x.code === 'advance_double_dock_risk');
  assert.ok(w, 'the offset names the double-dock risk');
  assert.equal(w.setting, 'payroll.advance_deducted_by_provider');
  setSetting(t.ctx, 'payroll.advance_deducted_by_provider', true);
  const p2 = must(payrollNetPay(t.ctx, { ...input, idempotencyKey: 'dd-2' }), 'preview provider');
  assert.equal(p2.preview.totalOffsetMinor, 0, 'the provider already deducted it: TILL does not offset');
  assert.equal(p2.preview.fileTotalMinor, 500000);
  assert.equal((p2.warnings ?? []).some((x) => x.code === 'advance_double_dock_risk'), false);
});
