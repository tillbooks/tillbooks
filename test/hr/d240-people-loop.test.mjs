// D240 (E02 US-E02.7, .9, .11, .12): the capture onto your own draft (a Fix row), people (AHV check, contact
// creation, archive), absences (kinds, half day, open end, hours), and the claim loop (number, month, Pendenz,
// reject copy, filters, history, CSV export, bulk approve, the billable seam). Synthetic data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import {
  upsertEmployee,
  archiveEmployee,
  listEmployees,
  normaliseAhv,
  recordAbsence,
  endAbsence,
  cancelAbsence,
  listAbsences,
  createClaim,
  upsertLine,
  submitClaim,
  approveClaim,
  rejectClaim,
  returnClaim,
  getClaim,
  listClaims,
  exportClaims,
  approveMany,
  billableExpenseLines,
  markExpenseLinesBilled,
  releaseExpenseLineBilling,
  projectExpenseCost,
  claimsForPaymentRun,
  payAdvance,
} from '../../dist/core/hr/index.js';
import { captureIntake, captureExtract, captureCommit } from '../../dist/core/purchase/index.js';
import { createProject } from '../../dist/core/projects/projects.js';
import { createContact } from '../../dist/core/sales/index.js';
import { buildScorReference } from '../../dist/core/sales/qrbill.js';
import { setup, addEmployee, submittedClaim, counts, claimRow } from './support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

function setSetting(t, key, value) {
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
}
const as = (t, actor) => makeContext(t.store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: t.ids });

// --- capture onto your own draft (sp-exp-capture-studio, a Fix row) ----------------------------------

function capturedReceipt(t, key) {
  const raster = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 4, key.length, 8]).toString('base64');
  const intake = captureIntake(t.ctx, { contentBase64: raster, mime: 'image/png', filename: `${key}.png`, idempotencyKey: `in-${key}` });
  assert.equal(intake.ok, true, JSON.stringify(intake));
  const payload = ['SPC', '0200', '1', 'CH9300762011623852957', 'S', 'Beispiel Bahn AG', 'Seeweg', '12', '6000', 'Luzern', 'CH', '', '', '', '', '', '', '', '42.00', 'CHF', '', '', '', '', '', '', '', 'SCOR', buildScorReference(`SP${key}`), '', 'EPD'].join('\n');
  const x = captureExtract(t.ctx, { captureId: intake.captureId, source: 'operator', qrPayload: payload, idempotencyKey: `x-${key}` });
  assert.equal(x.ok, true, JSON.stringify(x));
  return intake.captureId;
}

test('D240 capture: Spesen with no claim lands on the caller\'s own newest draft, a fresh one when none is open', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: t.ctx.actor }, 'cap');
  const first = captureCommit(t.ctx, { captureId: capturedReceipt(t, 'k1'), target: { kind: 'expense_line', category: 'other', expenseDate: '2026-07-01' }, idempotencyKey: 'cap-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const claims = t.store.db.prepare("SELECT id FROM expense_claim WHERE workspace_id = ? AND employee_id = ? AND status = 'draft'").all(t.workspaceId, employeeId);
  assert.equal(claims.length, 1, 'a draft was made for the caller');
  const second = captureCommit(t.ctx, { captureId: capturedReceipt(t, 'k22'), target: { kind: 'expense_line', category: 'other', expenseDate: '2026-07-02' }, idempotencyKey: 'cap-2' });
  assert.equal(second.ok, true, JSON.stringify(second));
  const lines = t.store.db.prepare('SELECT claim_id FROM expense_line WHERE workspace_id = ?').all(t.workspaceId);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.claim_id === claims[0].id), 'the second receipt joins the same open draft');
});

test('D240 capture: a caller who is no employee is told needs_employee_link, nothing written', () => {
  const t = setup();
  addEmployee(t.ctx, { actorRef: 'someone-else' }, 'cap2');
  const captureId = capturedReceipt(t, 'k3');
  const before = counts(t.store, t.workspaceId);
  const r = captureCommit(t.ctx, { captureId, target: { kind: 'expense_line', category: 'other' }, idempotencyKey: 'cap-3' });
  assert.equal(r.error, 'needs_employee_link', JSON.stringify(r));
  assert.equal(counts(t.store, t.workspaceId).claims, before.claims);
  assert.equal(counts(t.store, t.workspaceId).lines, before.lines);
});

// --- people ----------------------------------------------------------------------------------------

test('D240 AHV: the EAN-13 check digit is enforced and the number stored dotted', () => {
  assert.equal(normaliseAhv('7561234567897'), '756.1234.5678.97');
  assert.equal(normaliseAhv('756.1234.5678.97'), '756.1234.5678.97');
  assert.equal(normaliseAhv('756.1234.5678.98'), null);
  assert.equal(normaliseAhv('757.1234.5678.97'), null);
  const t = setup();
  // hr.ahv_check = off keeps a number as typed (a book migrating unchecked data).
  setSetting(t, 'hr.ahv_check', 'off');
  assert.equal(upsertEmployee(t.ctx, { employee: { firstName: 'A', lastName: 'B', employmentPct: 50, startsOn: '2026-01-01', ahvNr: '756.1234.5678.90' }, idempotencyKey: 'ahv-off' }).ok, true);
  setSetting(t, 'hr.ahv_check', 'refuse');
  const bad = upsertEmployee(t.ctx, { employee: { firstName: 'A', lastName: 'B', employmentPct: 50, startsOn: '2026-01-01', ahvNr: '756.1234.5678.90' }, idempotencyKey: 'ahv-bad' });
  assert.equal(bad.error, 'invalid_ahv');
  const good = upsertEmployee(t.ctx, { employee: { firstName: 'A', lastName: 'B', employmentPct: 50, startsOn: '2026-01-01', ahvNr: '7561234567897' }, idempotencyKey: 'ahv-ok' });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(t.store.db.prepare('SELECT ahv_nr FROM employee WHERE id = ?').get(good.employeeId).ahv_nr, '756.1234.5678.97');
});

test('D240 contact: createContact makes a vendor contact and links it, so the claim can be approved (the Fix row)', () => {
  const t = setup();
  const made = upsertEmployee(t.ctx, { employee: { firstName: 'Mia', lastName: 'Beispiel', employmentPct: 100, startsOn: '2026-01-01', actorRef: 'mia', createContact: true }, idempotencyKey: 'mk' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const contactId = made.employee.contactId;
  assert.ok(contactId);
  const contact = t.store.db.prepare('SELECT party_role, name FROM contact WHERE workspace_id = ? AND id = ?').get(t.workspaceId, contactId);
  assert.equal(contact.party_role, 'vendor');
  assert.equal(contact.name, 'Mia Beispiel');
  const { claimId } = submittedClaim(t.ctx, made.employeeId, { claimant: 'mia' }, 'mk');
  assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'mk-ap' }).ok, true);
  const roster = listEmployees(t.ctx, {});
  assert.equal(roster.employees[0].contactName, 'Mia Beispiel');
});

test('D240 archive: the person drops out of the list, the row stays, and comes back', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'ar');
  assert.equal(archiveEmployee(t.ctx, { employeeId, idempotencyKey: 'ar-1' }).ok, true);
  assert.equal(listEmployees(t.ctx, {}).employees.length, 0);
  assert.equal(listEmployees(t.ctx, { includeArchived: true }).employees.length, 1);
  assert.equal(archiveEmployee(t.ctx, { employeeId, archived: false, idempotencyKey: 'ar-2' }).ok, true);
  assert.equal(listEmployees(t.ctx, {}).employees.length, 1);
});

// --- absences ------------------------------------------------------------------------------------

test('D240 absences: the new kinds, a half day, an open end closed later, hours behind their setting', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'ab');
  for (const kind of ['accident', 'military_civil_service', 'maternity', 'training', 'compensation']) {
    const r = recordAbsence(t.ctx, { employeeId, kind, fromDate: '2026-03-02', toDate: '2026-03-02', idempotencyKey: `k-${kind}` });
    assert.equal(r.ok, true, `${kind}: ${JSON.stringify(r)}`);
  }
  const half = recordAbsence(t.ctx, { employeeId, kind: 'vacation', fromDate: '2026-04-01', toDate: '2026-04-01', halfDay: 'pm', idempotencyKey: 'half' });
  assert.equal(half.absence.halfDay, 'pm');
  assert.equal(recordAbsence(t.ctx, { employeeId, kind: 'vacation', fromDate: '2026-04-01', toDate: '2026-04-02', halfDay: 'am', idempotencyKey: 'half2' }).error, 'invalid_dates');
  const open = recordAbsence(t.ctx, { employeeId, kind: 'sick', fromDate: '2026-05-04', idempotencyKey: 'open' });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.absence.openEnd, true);
  assert.equal(open.absence.toDate, null);
  const ended = endAbsence(t.ctx, { absenceId: open.absenceId, toDate: '2026-06-30', idempotencyKey: 'end' });
  assert.equal(ended.absence.toDate, '2026-06-30');
  assert.equal(endAbsence(t.ctx, { absenceId: open.absenceId, toDate: '2026-07-30', idempotencyKey: 'end2' }).error, 'invalid_transition');
  assert.equal(recordAbsence(t.ctx, { employeeId, kind: 'other', fromDate: '2026-08-03', toDate: '2026-08-03', hours: 2.5, idempotencyKey: 'h1' }).error, 'setting_off');
  setSetting(t, 'hr.absence_hours', 'on');
  assert.equal(recordAbsence(t.ctx, { employeeId, kind: 'other', fromDate: '2026-08-03', toDate: '2026-08-03', hours: 2.5, idempotencyKey: 'h2' }).absence.hours, 2.5);
  assert.equal(cancelAbsence(t.ctx, { absenceId: half.absenceId, idempotencyKey: 'c1' }).absence.status, 'cancelled');
  assert.ok(listAbsences(t.ctx, {}).ok);
});

test('D240 absence after the exit date warns after_exit and is recorded', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'ex');
  upsertEmployee(t.ctx, { employee: { id: employeeId, endsOn: '2026-06-30' }, idempotencyKey: 'ex-end' });
  const r = recordAbsence(t.ctx, { employeeId, kind: 'vacation', fromDate: '2026-07-06', toDate: '2026-07-07', idempotencyKey: 'ex-1' });
  assert.equal(r.ok, true);
  assert.equal(r.warnings[0].code, 'after_exit');
});

// --- the claim loop ------------------------------------------------------------------------------

test('D240 number and month: the mask numbers at submit, once; month mode needs the period', () => {
  const t = setup();
  setSetting(t, 'spesen.number_mask', 'SP-{YYYY}-{NNN}');
  const { employeeId } = addEmployee(t.ctx, {}, 'nm');
  const a = submittedClaim(t.ctx, employeeId, {}, 'nm1');
  const b = submittedClaim(t.ctx, employeeId, {}, 'nm2');
  assert.equal(claimRow(t.store, t.workspaceId, a.claimId).number, 'SP-2026-001');
  assert.equal(claimRow(t.store, t.workspaceId, b.claimId).number, 'SP-2026-002');
  returnClaim(t.ctx, { claimId: a.claimId, idempotencyKey: 'nm-ret' });
  submitClaim(as(t, 'claimant'), { claimId: a.claimId, idempotencyKey: 'nm-resub' });
  assert.equal(claimRow(t.store, t.workspaceId, a.claimId).number, 'SP-2026-001', 'a resubmit keeps its number');
  setSetting(t, 'spesen.period', 'month');
  assert.equal(createClaim(t.ctx, { employeeId, title: 'Juli', idempotencyKey: 'pm1' }).error, 'needs_period');
  assert.equal(createClaim(t.ctx, { employeeId, title: 'Juli', period: '2026-07', idempotencyKey: 'pm2' }).ok, true);
});

test('D240 Pendenz: the approver gets one on submit, the claimant one on return', () => {
  const t = setup();
  // Two logins of this book: the approver and the claimant (synthetic users).
  const ins = fixtureDb(t.store).prepare('INSERT INTO user (id, actor_id, email, created_at) VALUES (?, ?, ?, ?)');
  ins.run('u_appr', 'approver', 'approver@example.org', '2026-01-01T00:00:00Z');
  ins.run('u_clm', 'claimant', 'claimant@example.org', '2026-01-01T00:00:00Z');
  const { employeeId } = addEmployee(t.ctx, {}, 'pz');
  upsertEmployee(t.ctx, { employee: { id: employeeId, approverActor: 'approver' }, idempotencyKey: 'pz-appr' });
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'pz');
  const tasks = () => t.store.db.prepare("SELECT title FROM task WHERE workspace_id = ? AND entity_id = ? ORDER BY created_at, id").all(t.workspaceId, claimId).map((r) => r.title);
  assert.deepEqual(tasks(), ['Spesen genehmigen: Reise Zürich']);
  returnClaim(t.ctx, { claimId, reason: 'Quittung fehlt', idempotencyKey: 'pz-ret' });
  assert.deepEqual(tasks(), ['Spesen genehmigen: Reise Zürich', 'Spesen korrigieren: Reise Zürich']);
});

test('D240 reject copy (off by default): on, the rejected lines go into a new draft, atomically', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'rc');
  const off = submittedClaim(t.ctx, employeeId, {}, 'rc0');
  const r0 = rejectClaim(t.ctx, { claimId: off.claimId, idempotencyKey: 'rc0-r' });
  assert.equal(r0.copyClaimId, undefined);
  setSetting(t, 'spesen.reject_copy', 'on');
  const on = submittedClaim(t.ctx, employeeId, {}, 'rc1');
  const r1 = rejectClaim(t.ctx, { claimId: on.claimId, reason: 'falsches Projekt', idempotencyKey: 'rc1-r' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.ok(r1.copyClaimId);
  assert.equal(claimRow(t.store, t.workspaceId, r1.copyClaimId).status, 'draft');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM expense_line WHERE claim_id = ?').get(r1.copyClaimId).n, 1);
});

test('D240 filters, history and export: month, project, amount; who did what; the CSV', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'fl');
  const customer = createContact(t.ctx, { partyRole: 'customer', name: 'Kundin AG', idempotencyKey: 'cu' }).contact.id;
  const project = createProject(t.ctx, { name: 'Umbau', contactId: customer, idempotencyKey: 'pr' });
  assert.equal(project.ok, true, JSON.stringify(project));
  const projectId = project.projectId ?? project.project?.id;
  // The fixture's own ctx carries the real audit port (the history reads it), so it drafts here.
  const claimant = t.ctx;
  const c = createClaim(claimant, { employeeId, title: 'Juni', idempotencyKey: 'fl-c' });
  upsertLine(claimant, { claimId: c.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000, projectId, merchant: 'Bahn; AG' }, idempotencyKey: 'fl-l' });
  submitClaim(claimant, { claimId: c.claimId, idempotencyKey: 'fl-s' });
  submittedClaim(t.ctx, employeeId, { expenseDate: '2026-05-10', amountMinor: 5000 }, 'fl2');
  assert.deepEqual(listClaims(t.ctx, { period: '2026-06' }).claims.map((x) => x.id), [c.claimId]);
  assert.deepEqual(listClaims(t.ctx, { projectId }).claims.map((x) => x.id), [c.claimId]);
  assert.equal(listClaims(t.ctx, { minTotalMinor: 4500 }).claims.length, 1);
  assert.equal(listClaims(t.ctx, { maxTotalMinor: 4500 }).claims[0].id, c.claimId);
  assert.equal(listClaims(t.ctx, {}).claims[0].lineCount, 1);

  returnClaim(t.ctx, { claimId: c.claimId, reason: 'Projekt prüfen', idempotencyKey: 'fl-ret' });
  const got = getClaim(t.ctx, { claimId: c.claimId });
  assert.deepEqual(got.history.map((h) => h.action), ['create', 'submit', 'return']);
  assert.equal(got.history[2].reason, 'Projekt prüfen');
  assert.equal(got.history[2].actor, t.ctx.actor);

  const csv = exportClaims(t.ctx, { period: '2026-06' });
  assert.equal(csv.ok, true);
  assert.equal(csv.rows, 1);
  assert.match(csv.csv, /^Nummer;Abrechnung;Person/);
  assert.match(csv.csv, /"Bahn; AG"/, 'a separator inside a cell is quoted');
  assert.match(csv.csv, /;40\.00;CHF;40\.00;/);
});

test('D240 bulk approve: off by default; on, each claim passes four-eyes on its own', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'bk');
  const mine = addEmployee(t.ctx, { actorRef: t.ctx.actor, firstName: 'Ich' }, 'bk-me');
  const a = submittedClaim(t.ctx, employeeId, {}, 'bk1');
  const b = submittedClaim(t.ctx, mine.employeeId, {}, 'bk2');
  assert.equal(approveMany(t.ctx, { claimIds: [a.claimId], confirm: true, idempotencyKey: 'bk-off' }).error, 'setting_off');
  setSetting(t, 'spesen.bulk_approve', 'on');
  const r = approveMany(t.ctx, { claimIds: [a.claimId, b.claimId], confirm: true, idempotencyKey: 'bk-on' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.approved, 1);
  assert.equal(r.results.find((x) => x.claimId === b.claimId).error, 'self_approval', 'my own claim is refused inside the bulk call');
  assert.equal(claimRow(t.store, t.workspaceId, a.claimId).status, 'approved');
  assert.equal(claimRow(t.store, t.workspaceId, b.claimId).status, 'submitted');
  const entries = counts(t.store, t.workspaceId).entries;
  approveMany(t.ctx, { claimIds: [a.claimId, b.claimId], confirm: true, idempotencyKey: 'bk-on' });
  assert.equal(counts(t.store, t.workspaceId).entries, entries, 'the replay posts nothing twice');
});

test('D240 billable seam: an approved billable line is offered once, billed once, released by a cancelled invoice', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'bl');
  const customer = createContact(t.ctx, { partyRole: 'customer', name: 'Kunde X AG', idempotencyKey: 'cux' }).contact.id;
  const project = createProject(t.ctx, { name: 'Kunde X', contactId: customer, idempotencyKey: 'blp' });
  const projectId = project.projectId ?? project.project?.id;
  const claimant = as(t, 'claimant');
  const c = createClaim(claimant, { employeeId, title: 'Kunde', idempotencyKey: 'bl-c' });
  const line = upsertLine(claimant, { claimId: c.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000, projectId, billable: true }, idempotencyKey: 'bl-l' });
  submitClaim(claimant, { claimId: c.claimId, idempotencyKey: 'bl-s' });
  assert.deepEqual(billableExpenseLines(t.ctx, { projectId }), [], 'a submitted claim is no cost yet');
  approveClaim(t.ctx, { claimId: c.claimId, confirm: true, idempotencyKey: 'bl-ap' });
  const offered = billableExpenseLines(t.ctx, { projectId });
  assert.deepEqual(offered.map((l) => l.lineId), [line.lineId]);
  assert.equal(projectExpenseCost(t.ctx, projectId), 4000);
  assert.equal(markExpenseLinesBilled(t.ctx, [line.lineId], 'doc_1').ok, true);
  assert.deepEqual(billableExpenseLines(t.ctx, { projectId }), []);
  assert.equal(markExpenseLinesBilled(t.ctx, [line.lineId], 'doc_2').error, 'already_billed');
  assert.equal(releaseExpenseLineBilling(t.ctx, 'doc_1'), 1);
  assert.deepEqual(billableExpenseLines(t.ctx, { projectId }).map((l) => l.lineId), [line.lineId]);
});

test('D240 payment run seam: separate (default) offers nothing; with_bills lists approved claims', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'pr');
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'pr');
  approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'pr-ap' });
  assert.deepEqual(claimsForPaymentRun(t.ctx), []);
  setSetting(t, 'spesen.payment_run', 'with_bills');
  const run = claimsForPaymentRun(t.ctx);
  assert.equal(run.length, 1);
  assert.equal(run[0].claimId, claimId);
  assert.equal(run[0].amountMinor, 4000);
});

test('critic 25.11 RC2: the payment run seam offers each claim net of the open expense advance; a covered claim is no line', () => {
  const t = setup();
  setSetting(t, 'spesen.payment_run', 'with_bills');
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'pa');
  const ids = [1000, 4000].map((amountMinor, i) => {
    const { claimId } = submittedClaim(t.ctx, employeeId, { amountMinor }, `pa${i}`);
    approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: `pa${i}-ap` });
    return claimId;
  });
  assert.ok(payAdvance(t.ctx, { employeeId, amountMinor: 1500, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'pa-adv' }).ok);
  assert.deepEqual(
    claimsForPaymentRun(t.ctx).map((c) => [c.claimId, c.amountMinor, c.claimTotalMinor, c.advanceOffsetMinor]),
    [[ids[1], 2500, 4000, 1500]],
  );
});
