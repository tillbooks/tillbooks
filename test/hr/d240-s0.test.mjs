// D240 S0 (E02 US-E02.7): the money goes to the right person, approved by someone else, seen first.
// The Fix rows sp-rep-four-eyes (person AND agent path), sp-rep-sole, sp-use-snap-payee, sp-perm-own-writes,
// sp-pay-currency, sp-exp-fx-base, sp-use-project-tenant, sp-rep-cancel, sp-rep-return. Every refusal writes
// nothing (asserted on ROWS). Synthetic data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import {
  createClaim,
  upsertLine,
  submitClaim,
  approveClaim,
  reimburseClaim,
  cancelClaim,
  returnClaim,
  getClaim,
  upsertEmployee,
} from '../../dist/core/hr/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { createProject } from '../../dist/core/projects/projects.js';
import { mergeContacts, CONTACT_REF_CLASSES } from '../../dist/core/sales/contactMerge.js';
import { setup, addEmployee, addVendorContact, submittedClaim, capCtx, counts, claimRow, secondWorkspace, payablesBalance } from './support.mjs';

function setSetting(t, key, value) {
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
}

function as(t, actor) {
  return makeContext(t.store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: t.ids });
}

// --- four-eyes: the person path ------------------------------------------------------------------

test('D240 four-eyes: the creator, the linked login and the linked contact are each refused self_approval, nothing written', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'anna' }, 'e1');
  // drafted by Anna herself
  const own = submittedClaim(t.ctx, employeeId, { claimant: 'anna' }, 'c1');
  const before = counts(t.store, t.workspaceId);
  const r1 = approveClaim(as(t, 'anna'), { claimId: own.claimId, confirm: true, idempotencyKey: 'a1' });
  assert.equal(r1.error, 'self_approval');
  // drafted by a colleague, approved by Anna: still her own claim (linked login)
  const drafted = submittedClaim(t.ctx, employeeId, { claimant: 'bob' }, 'c2');
  const r2 = approveClaim(as(t, 'anna'), { claimId: drafted.claimId, confirm: true, idempotencyKey: 'a2' });
  assert.equal(r2.error, 'self_approval');
  assert.equal(counts(t.store, t.workspaceId).entries, before.entries);
  assert.equal(claimRow(t.store, t.workspaceId, drafted.claimId).status, 'submitted');
});

test('D240 four-eyes (the defect): an UNLINKED claimant cannot be approved through a claim someone else drafted, without the confirmation', () => {
  const t = setup();
  // Carla has no login link. The bookkeeper drafted her claim; Carla (actor carla) tries to approve it.
  const { employeeId } = addEmployee(t.ctx, { actorRef: null }, 'e2');
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimant: 'bookkeeper' }, 'c3');
  const before = counts(t.store, t.workspaceId);
  const refused = approveClaim(as(t, 'carla'), { claimId, confirm: true, idempotencyKey: 'a3' });
  assert.equal(refused.error, 'claimant_unlinked');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a refused approval writes no row');
  // The preview is refused too: nothing is shown as approvable.
  assert.equal(approveClaim(as(t, 'carla'), { claimId, idempotencyKey: 'a3p' }).error, 'claimant_unlinked');
  // A person who states they are not the claimant passes; the statement is kept on the claim.
  const passed = approveClaim(as(t, 'dora'), { claimId, confirm: true, confirmNotClaimant: true, reason: 'Dora ist die Vorgesetzte', idempotencyKey: 'a4' });
  assert.equal(passed.ok, true, JSON.stringify(passed));
  const row = claimRow(t.store, t.workspaceId, claimId);
  assert.equal(row.approved_by, 'dora');
  assert.equal(row.approval_reason, 'Dora ist die Vorgesetzte');
});

// --- four-eyes: the agent path -------------------------------------------------------------------

test('D240 four-eyes: the agent never approves (agent_cannot_approve), not even someone else`s claim, and drafts fine', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'anna' }, 'e3');
  // The agent drafts and submits Anna's claim (it holds every right in this ctx).
  const agent = as(t, 'agent');
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimantCtx: agent }, 'c4');
  const before = counts(t.store, t.workspaceId);
  const refused = approveClaim(agent, { claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: 'a5' });
  assert.equal(refused.error, 'agent_cannot_approve');
  assert.equal(approveClaim(agent, { claimId, idempotencyKey: 'a5p' }).error, 'agent_cannot_approve', 'no preview either');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  // Anna cannot approve the claim the agent drafted for her: it is her own.
  assert.equal(approveClaim(as(t, 'anna'), { claimId, confirm: true, idempotencyKey: 'a6' }).error, 'self_approval');
  // A colleague can.
  assert.equal(approveClaim(as(t, 'bob'), { claimId, confirm: true, idempotencyKey: 'a7' }).ok, true);
});

// --- sole owner ----------------------------------------------------------------------------------

test('D240 sp-rep-sole: refuse by default; allow_with_reason lets the only person approve their own claim with the confirmation', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'owner1' }, 'e4');
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimant: 'owner1' }, 'c5');
  const me = as(t, 'owner1');
  assert.equal(approveClaim(me, { claimId, confirm: true, confirmSelfApproval: true, idempotencyKey: 'a8' }).error, 'self_approval', 'default refuse');
  setSetting(t, 'spesen.self_approval', 'allow_with_reason');
  assert.equal(approveClaim(me, { claimId, confirm: true, idempotencyKey: 'a9' }).error, 'self_approval', 'the confirmation is needed');
  // Critic 25.11 P1: the reason is the person's own, never a stand-in text.
  assert.equal(approveClaim(me, { claimId, confirm: true, confirmSelfApproval: true, idempotencyKey: 'a9r' }).error, 'needs_reason');
  const ok = approveClaim(me, { claimId, confirm: true, confirmSelfApproval: true, reason: 'eigene Abrechnung, niemand sonst', idempotencyKey: 'a10' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.match(claimRow(t.store, t.workspaceId, claimId).approval_reason, /eigene Abrechnung/);
  // The agent never takes this door.
  const { claimId: c2 } = submittedClaim(t.ctx, employeeId, { claimant: 'owner1' }, 'c6');
  assert.equal(approveClaim(as(t, 'agent'), { claimId: c2, confirm: true, confirmSelfApproval: true, idempotencyKey: 'a11' }).error, 'agent_cannot_approve');
});

// --- the payee snapshot --------------------------------------------------------------------------

test('D240 sp-use-snap-payee: approve fixes the payee; a contact changed afterwards is refused payee_changed until a person confirms', () => {
  const t = setup();
  const { employeeId, contactId } = addEmployee(t.ctx, {}, 'e5');
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'c7');
  assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'ap' }).ok, true);
  assert.equal(claimRow(t.store, t.workspaceId, claimId).payee_contact_id, contactId);
  // The contact on the person is swapped after approval.
  const other = addVendorContact(t.ctx, 'Neues Konto', 'k2');
  assert.equal(upsertEmployee(t.ctx, { employee: { id: employeeId, contactId: other }, idempotencyKey: 'swap' }).ok, true);
  const before = counts(t.store, t.workspaceId);
  const refused = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'rb1' });
  assert.equal(refused.error, 'payee_changed');
  assert.equal(refused.approvedPayeeContactId, contactId);
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  // The agent cannot confirm a new payee.
  assert.equal(reimburseClaim(as(t, 'agent'), { claimId, bankAccountId: t.bankId, confirm: true, confirmPayeeChange: true, idempotencyKey: 'rb2' }).error, 'payee_changed');
  const paid = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, confirmPayeeChange: true, idempotencyKey: 'rb3' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(paid.artifact.creditorContactId, other);
  assert.equal(paid.artifact.currency, 'CHF');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0, '2260 nets to zero');
});

test('D240 sp-use-snap-payee after a contact merge: the approved payee is historic, so a person confirms the survivor at reimburse', () => {
  // US-C00.8: `expense_claim.payee_contact_id` is classed historic. The merge moves the employee's contact
  // (repoint) but never the payee an approver fixed, so the reimbursement names the change and waits for a
  // person, exactly as for a contact swapped by hand. A merge is never a silent way to move a payee.
  const byKey = Object.fromEntries(CONTACT_REF_CLASSES.map((c) => [`${c.table}.${c.column}`, c]));
  assert.equal(byKey['expense_claim.payee_contact_id'].class, 'historic');
  const t = setup();
  const { employeeId, contactId } = addEmployee(t.ctx, {}, 'e5m');
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'c7m');
  assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'apm' }).ok, true);
  const survivor = addVendorContact(t.ctx, 'Mira Beispiel (Duplikat)', 'k2m');
  const merged = mergeContacts(t.ctx, { sourceId: contactId, targetId: survivor, idempotencyKey: 'mm' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(claimRow(t.store, t.workspaceId, claimId).payee_contact_id, contactId, 'the approved payee stays as approved');
  const before = counts(t.store, t.workspaceId);
  const refused = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'rbm1' });
  assert.equal(refused.error, 'payee_changed', JSON.stringify(refused));
  assert.equal(refused.currentContactId, survivor);
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  assert.equal(reimburseClaim(as(t, 'agent'), { claimId, bankAccountId: t.bankId, confirm: true, confirmPayeeChange: true, idempotencyKey: 'rbm2' }).error, 'payee_changed');
  const paid = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, confirmPayeeChange: true, idempotencyKey: 'rbm3' });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(paid.artifact.creditorContactId, survivor);
  assert.equal(payablesBalance(t.store, t.workspaceId), 0, '2260 nets to zero');
});

// --- own writes -----------------------------------------------------------------------------------

test('D240 sp-perm-own-writes: a bare submitter cannot create, edit or submit a colleague`s claim (not_found), and writes nothing', () => {
  const t = setup();
  const mine = addEmployee(t.ctx, { actorRef: 'eva' }, 'e6');
  const theirs = addEmployee(t.ctx, { actorRef: 'finn' }, 'e7');
  const eva = capCtx(t, 'eva', ['spesen.submit', 'hr.read']);
  const before = counts(t.store, t.workspaceId);
  assert.equal(createClaim(eva, { employeeId: theirs.employeeId, title: 'x', idempotencyKey: 'x1' }).error, 'not_found');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  const colleague = submittedClaim(t.ctx, theirs.employeeId, { noSubmit: true, claimant: 'finn' }, 'c8');
  assert.equal(upsertLine(eva, { claimId: colleague.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 100 }, idempotencyKey: 'x2' }).error, 'not_found');
  assert.equal(submitClaim(eva, { claimId: colleague.claimId, idempotencyKey: 'x3' }).error, 'not_found');
  assert.equal(cancelClaim(eva, { claimId: colleague.claimId, idempotencyKey: 'x4' }).error, 'not_found');
  // Her own works.
  const own = createClaim(eva, { employeeId: mine.employeeId, title: 'Bahn', idempotencyKey: 'x5' });
  assert.equal(own.ok, true);
});

// --- currency and FX -------------------------------------------------------------------------------

test('D240 sp-pay-currency: a claim stands in the book currency; a foreign claim currency is refused', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'e8');
  const r = createClaim(t.ctx, { employeeId, title: 'x', currency: 'EUR', idempotencyKey: 'cur1' });
  assert.equal(r.error, 'claim_currency_is_base');
  const ok = createClaim(t.ctx, { employeeId, title: 'x', idempotencyKey: 'cur2' });
  assert.equal(ok.claim.currency, 'CHF');
});

test('D240 sp-exp-fx-base: a typed CHF amount stores the rate it implies, so the trio agrees', () => {
  const t = setup();
  assert.equal(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-15', idempotencyKey: 'r' }).ok, true);
  const { employeeId } = addEmployee(t.ctx, {}, 'e9');
  const c = createClaim(t.ctx, { employeeId, title: 'Paris', idempotencyKey: 'fx1' });
  const l = upsertLine(t.ctx, { claimId: c.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 10000, currency: 'EUR', amountBaseMinor: 9387 }, idempotencyKey: 'fx2' });
  assert.equal(l.ok, true, JSON.stringify(l));
  const row = t.store.db.prepare('SELECT amount_minor, amount_base_minor, fx_rate FROM expense_line WHERE id = ?').get(l.lineId);
  assert.equal(row.amount_base_minor, 9387);
  assert.equal(row.fx_rate, '0.938700');
  assert.equal(Math.round(row.amount_minor * Number(row.fx_rate)), row.amount_base_minor);
});

// --- project tenant ---------------------------------------------------------------------------------

test('D240 sp-use-project-tenant: a line refuses another workspace`s project id', () => {
  const t = setup();
  const other = secondWorkspace(t);
  const foreign = createProject(other.ctx, { name: 'Fremd', contactId: other.customerId, idempotencyKey: 'p1' });
  assert.equal(foreign.ok, true, JSON.stringify(foreign));
  const { employeeId } = addEmployee(t.ctx, {}, 'e10');
  const c = createClaim(t.ctx, { employeeId, title: 'x', idempotencyKey: 'pt1' });
  const before = counts(t.store, t.workspaceId);
  const r = upsertLine(t.ctx, { claimId: c.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 100, projectId: foreign.projectId ?? foreign.project?.id }, idempotencyKey: 'pt2' });
  assert.equal(r.error, 'invalid_reference');
  assert.equal(r.field, 'projectId');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

// --- cancel and return ------------------------------------------------------------------------------

test('D240 sp-rep-cancel: a draft is cancelled (terminal, kept); a submitted claim is not; a replay writes nothing', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'e11');
  const draft = submittedClaim(t.ctx, employeeId, { noSubmit: true }, 'c9');
  const r = cancelClaim(t.ctx, { claimId: draft.claimId, idempotencyKey: 'cc1' });
  assert.equal(r.ok, true);
  assert.equal(r.claim.status, 'cancelled');
  const before = counts(t.store, t.workspaceId);
  assert.equal(cancelClaim(t.ctx, { claimId: draft.claimId, idempotencyKey: 'cc1' }).ok, true);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'replay');
  assert.equal(submitClaim(t.ctx, { claimId: draft.claimId, idempotencyKey: 'cc2' }).error, 'invalid_transition');
  const sub = submittedClaim(t.ctx, employeeId, {}, 'c10');
  assert.equal(cancelClaim(t.ctx, { claimId: sub.claimId, idempotencyKey: 'cc3' }).error, 'invalid_transition');
  assert.throws(() => t.store.db.prepare("UPDATE expense_claim SET status = 'draft' WHERE id = ?").run(draft.claimId), /terminal_is_one_way/);
});

test('D240 sp-rep-return: a submitted claim goes back to draft with its reason, is edited and resubmitted, then approved', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'e12');
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'c11');
  const r = returnClaim(t.ctx, { claimId, reason: 'Quittung fehlt', idempotencyKey: 'rt1' });
  assert.equal(r.ok, true);
  assert.equal(r.claim.status, 'draft');
  assert.equal(r.claim.returnReason, 'Quittung fehlt');
  const claimant = as(t, 'claimant');
  assert.equal(upsertLine(claimant, { claimId, line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 1500 }, idempotencyKey: 'rt2' }).ok, true);
  assert.equal(submitClaim(claimant, { claimId, idempotencyKey: 'rt3' }).ok, true);
  assert.equal(getClaim(t.ctx, { claimId }).claim.totalBaseMinor, 5500);
  assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'rt4' }).ok, true);
  assert.equal(returnClaim(t.ctx, { claimId, idempotencyKey: 'rt5' }).error, 'invalid_transition', 'an approved claim is reversed, never returned');
});
