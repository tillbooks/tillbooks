// @ts-nocheck
/**
 * H2 and H3 (ERP-ERRORS-2312), US-A18.13: a proposal whose stored answer is a payment file.
 *  - H2: a second approval, or the agent's repeated call, gives the file only to whoever holds the rights of the verb.
 *  - H3: an act that ran closes its card, also when its run was paid or discarded, or its wage entry reversed, before the card closed.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers, people and amounts; the IBANs are published samples or built mod-97.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world as billWorld, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { world as wageWorld, addEmployee, IBAN_A, setSetting } from '../payroll/payout-support.mjs';
import { setCreditorBankProfile, setCreditorPaymentOptions, createPaymentBatch, discardPaymentBatch, generatePain001, markBatchPaid } from '../../dist/core/banking/index.js';
import { payrollNetPay, payrollPayoutProfileSet } from '../../dist/core/payroll/payout.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { approveClaim } from '../../dist/core/hr/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { submittedClaim } from '../hr/support.mjs';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';

const DAY = '2026-07-20';
const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);

/** A member who holds exactly `capabilities`. */
function seat(deps, workspaceId, name, capabilities) {
  const owner = { ...deps, actor: 'studio' };
  const email = `${name}@muster.example`;
  const role = must(call(owner, 'define_role', { workspaceId, name, capabilities, idempotencyKey: `r-${name}` }));
  const { token } = must(call(owner, 'invite_member', { workspaceId, email, role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: `i-${name}` }));
  const before = resolveServedActor(deps.store, email);
  must(call({ ...deps, ...before }, 'accept_invite', { token }));
  return { ...deps, ...resolveServedActor(deps.store, email) };
}

function proposal(t, verb, input) {
  const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'studio' };
  const { workspaceId } = t.ctx;
  const agent = () => handleRest(verb, { workspaceId, ...input, idempotencyKey: 'AG1' }, { ...deps, actor: 'agent' }).body;
  const { actionId } = must(agent());
  const approve = (as = deps) => getAction('approve_drafted_action').run(as, { workspaceId, actionId });
  const row = () => t.store.db.prepare('SELECT status, committed_at, result_json, resolved_by FROM agent_action WHERE workspace_id = ? AND id = ?').get(workspaceId, actionId);
  return {
    t, deps, workspaceId, actionId, agent, approve, row,
    reject: () => getAction('reject_drafted_action').run(deps, { workspaceId, actionId }),
    /** The process died between the act's commit and the closing of the card. */
    crash: () => t.store.db.prepare("UPDATE agent_action SET status = 'pending', result_json = NULL, resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(actionId),
    count: (table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
  };
}

function supplierFile() {
  const t = billWorld();
  const a = postedBill(t, { grossMinor: 100000, seed: 'a', vendorName: 'Malerei Erfunden AG' });
  must(setCreditorBankProfile(t.ctx, { vendorId: a.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'pa' }));
  const { batchId } = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [a.vendorBillId], executionDate: DAY, idempotencyKey: 'run' }));
  return { ...proposal(t, 'generate_pain001', { batchId }), batchId, vendorId: a.vendorId };
}

function wageFile(verb) {
  const t = wageWorld({ advances: true });
  const { employeeId } = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'e-a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId, iban: IBAN_A, idempotencyKey: 'p-a' }));
  // Whoever reads the agent's records freely still holds no payment file (`book_readers` opens the record, not the file).
  setSetting(t.ctx, 'access.agent_record_scope', 'book_readers');
  const input = verb === 'payroll_advance_post'
    ? { employeeId, amountMinor: 50000, date: '2026-11-10', bankAccountId: t.bankAccountId }
    : { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId, netMinor: 500000 }] };
  return proposal(t, verb, { ...input, confirm: true });
}

const xmlOf = (res) => res.xmlBase64 ?? res.result?.xmlBase64;
const FILES = [
  ['generate_pain001', supplierFile, 'pay'],
  ['payroll_advance_post', () => wageFile('payroll_advance_post'), 'hr.payroll'],
  ['payroll_net_pay', () => wageFile('payroll_net_pay'), 'hr.payroll'],
];

for (const [verb, make, right] of FILES) {
  test(`H2, ${verb}: a second approval gives the file to whoever holds the verb's rights, and tells anybody else which one is missing`, () => {
    const w = make();
    const xml = xmlOf(must(w.approve()));
    assert.equal(typeof xml, 'string');
    const decider = seat(w.deps, w.workspaceId, 'entscheid', ['read_books', 'manage_agent_dial']);
    const res = must(w.approve(decider));
    assert.deepEqual(res, { ok: true, actionId: w.actionId, status: 'executed', resultWithheld: right });
    assert.equal(xmlOf(must(w.approve())), xml, 'the one who may pay gets it, as before');
    assert.equal(xmlOf(must(w.agent())), xml);
  });
}

for (const [verb, make, capabilities] of [
  ['generate_pain001', supplierFile, ['pay']],
  ['payroll_advance_post', () => wageFile('payroll_advance_post'), ['hr.read', 'hr.payroll', 'pay', 'post']],
  ['payroll_net_pay', () => wageFile('payroll_net_pay'), ['hr.read', 'hr.payroll', 'pay', 'post']],
]) {
  test(`H2, ${verb}: a role whose action is blocked gets no file, whatever rights it holds`, () => {
    const w = make();
    const { workspaceId } = w;
    const xml = xmlOf(must(w.approve()));
    const member = seat(w.deps, workspaceId, 'rolle', ['read_books', 'manage_agent_dial', ...capabilities]);
    assert.equal(xmlOf(must(w.approve(member))), xml);
    const { id: roleId } = w.t.store.db.prepare("SELECT id FROM role_def WHERE workspace_id = ? AND name = 'rolle'").get(workspaceId);
    must(call(w.deps, 'set_role_action_rights', { workspaceId, roleId, blocked: [verb] }));
    must(call(w.deps, 'settings_set', { workspaceId, key: 'access.action_rights', value: 'on', idempotencyKey: 'ar' }));
    assert.deepEqual(must(w.approve(member)), { ok: true, actionId: w.actionId, status: 'executed', resultWithheld: verb, actionBlocked: true });
    assert.equal(xmlOf(must(w.approve())), xml, 'the owner carries no block');
  });
}

test('H2: the agent\'s repeated call, asked at the engine: no file without the right', () => {
  const w = supplierFile();
  const xml = xmlOf(must(w.approve()));
  const input = { actionTool: 'generate_pain001', dialCapability: 'pay', payload: { workspaceId: w.workspaceId, batchId: w.batchId, idempotencyKey: 'AG1' }, idempotencyKey: 'AG1' };
  const as = (held) => enqueueDraftedAction({ ...w.t.ctx, actor: 'agent', capabilities: { assert: (c) => (held(c) ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) } }, input);
  assert.equal(must(as(() => true)).result?.xmlBase64, xml);
  const without = must(as((c) => c !== 'pay'));
  assert.deepEqual([without.status, without.result], ['executed', undefined]);
});

test('H2: whoever holds every right but «pay» gets no wage file either', () => {
  const w = wageFile('payroll_net_pay');
  must(w.approve());
  const payroll = seat(w.deps, w.workspaceId, 'lohnoffice', ['read_books', 'manage_agent_dial', 'hr.read', 'hr.payroll', 'post']);
  assert.equal(must(w.approve(payroll)).resultWithheld, 'pay');
});

const paid = (w) => must(markBatchPaid(w.t.ctx, { batchId: w.batchId, confirmation: true, valueDate: DAY, idempotencyKey: 'paid' }));
const discarded = (w) => must(discardPaymentBatch(w.t.ctx, { batchId: w.batchId, confirmation: true, idempotencyKey: 'gone' }));
const reversed = (w) => must(reverseEntry(w.t.ctx, { entryId: w.entryId, date: '2026-11-30', idempotencyKey: 'undo' }));

for (const [name, make, end, error] of [
  ['generate_pain001, run paid', supplierFile, paid, 'already_paid'],
  ['generate_pain001, run discarded', supplierFile, discarded, 'batch_discarded'],
  ['payroll_advance_post, entry reversed', () => wageFile('payroll_advance_post'), reversed, 'entry_reversed'],
  ['payroll_net_pay, entry reversed', () => wageFile('payroll_net_pay'), reversed, 'entry_reversed'],
]) {
  test(`H3, ${name}: approving closes the card, gives no file and books nothing`, () => {
    const w = make();
    const first = must(w.approve());
    const xml = xmlOf(first);
    w.entryId = first.result.entryId;
    w.crash();
    end(w);
    assert.equal(w.reject().error, 'already_executed', 'the act ran, so a no would contradict the book');
    const before = [w.count('journal_entry'), w.count('payment')];

    // Somebody without the verb's rights does not close it.
    const decider = seat(w.deps, w.workspaceId, 'entscheid', ['read_books', 'manage_agent_dial']);
    assert.equal(w.approve(decider).error, 'permission_denied');
    assert.equal(w.row().status, 'pending');

    const res = must(w.approve());
    assert.deepEqual([res.status, res.fileRefused.error], ['executed', error]);
    assert.equal(JSON.stringify(res).includes(xml), false);
    assert.deepEqual([w.count('journal_entry'), w.count('payment')], before);
    assert.deepEqual([w.row().status, w.row().resolved_by], ['executed', 'studio']);
    // From now on it is an executed proposal like any other: its file stays here.
    assert.deepEqual([w.approve().error, w.agent().error], [error, error]);
  });
}

test('H3: a card that ran nothing is not closed as executed: its run is paid by hand, approving refuses, and it can be rejected', () => {
  const w = supplierFile();
  must(getAction('generate_pain001').run(w.deps, { workspaceId: w.workspaceId, batchId: w.batchId, idempotencyKey: 'by-hand' }));
  paid(w);
  const res = w.approve();
  assert.equal(res.ok, false);
  assert.notEqual(w.row().status, 'executed');
  if (w.row().status === 'pending') must(w.reject());
});

test('H3: the same act by hand under the very key of the card: the card ran nothing, so it stays open and can be rejected', () => {
  const w = supplierFile();
  // A store from before D165 can hold the kept answer under the proposal's own key without a mark on the card.
  must(generatePain001(w.t.ctx, { batchId: w.batchId, idempotencyKey: 'AG1' }));
  paid(w);
  assert.equal(w.row().committed_at, null);
  assert.equal(w.approve().ok, false);
  assert.notEqual(w.row().status, 'executed');
});

test('H3: a supplier put on hold since closes the card without the file, and the file comes out again once the hold is lifted', () => {
  const w = supplierFile();
  const xml = xmlOf(must(w.approve()));
  w.crash();
  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.vendorId, paymentHold: 'Mangel am Bau', idempotencyKey: 'h1' }));
  const res = must(w.approve());
  assert.deepEqual([res.fileRefused.error, w.row().status, xmlOf(res)], ['vendor_on_hold', 'executed', undefined]);
  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.vendorId, paymentHold: null, idempotencyKey: 'h2' }));
  assert.equal(xmlOf(must(w.approve())), xml);
});

test('H3: closed on the owner\'s word, the answer says so like any other approval', () => {
  const w = supplierFile();
  must(w.approve());
  w.crash();
  paid(w);
  setSetting(w.t.ctx, 'agent.approve_on_owner_word', 'on');
  const ownerWord = { quote: 'Ja, zahl die Malerei.', saidAt: '2026-07-19T00:00:00.000Z' };
  const res = must(call({ ...w.deps, actor: 'agent' }, 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: w.actionId, ownerWord }));
  assert.deepEqual([res.fileRefused.error, res.decidedOnOwnerWord, res.wayBack], ['already_paid', ownerWord, undefined]);
});

test('H3: closing a card gives no standing grant, and says so', () => {
  const w = supplierFile();
  must(w.approve());
  w.crash();
  paid(w);
  const dial = () => w.t.store.db.prepare("SELECT level FROM agent_dial WHERE workspace_id = ? AND capability = 'pay'").get(w.workspaceId)?.level;
  const before = dial();
  const res = must(getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId: w.actionId, allowFuture: true }));
  assert.deepEqual([res.fileRefused.error, res.grantSkipped, res.granted], ['already_paid', 'act_ran_before', undefined]);
  assert.equal(dial(), before);
  assert.notEqual(dial(), 'auto');
});

test('H3: a released wage run closes its card too, once its entry is reversed', () => {
  const t = wageWorld({ advances: true });
  const { employeeId } = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'e-a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId, iban: IBAN_A, idempotencyKey: 'p-a' }));
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const run = { runMonth: '2026-11', bankAccountId: t.bankAccountId, confirm: true };
  const { releaseRequestId } = must(payrollNetPay({ ...t.ctx, actor: 'beat' }, { ...run, lines: [{ employeeId, netMinor: 500000 }], idempotencyKey: 'prep' }));
  const w = proposal(t, 'payroll_net_pay', { ...run, releaseRequestId });
  const first = must(w.approve());
  assert.equal(typeof xmlOf(first), 'string');
  w.entryId = first.result.entryId;
  w.crash();
  reversed(w);
  const res = must(w.approve());
  assert.deepEqual([res.status, res.fileRefused.error, w.row().status], ['executed', 'entry_reversed', 'executed']);
  assert.equal(xmlOf(res), undefined);
});

test('H3: a wage run whose file also pays a Spesen claim closes its card once that payment is reversed', () => {
  const t = wageWorld({ advances: true });
  const { employeeId } = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'e-a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId, iban: IBAN_A, idempotencyKey: 'p-a' }));
  setSetting(t.ctx, 'payroll.spesen_with_salary', 'on');
  const { claimId } = submittedClaim(t.ctx, employeeId, { title: 'Reise Bern', amountMinor: 4000 }, 'c1');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'c1-ok' }));
  const w = proposal(t, 'payroll_net_pay', { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId, netMinor: 500000 }], confirm: true });
  const first = must(w.approve());
  w.crash();
  const { payment_id: paymentId } = t.store.db.prepare('SELECT payment_id FROM payroll_net_pay_claims WHERE run_id = ?').get(first.result.runId);
  must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rp' }));
  const before = [w.count('journal_entry'), w.count('payment')];
  const res = must(w.approve());
  assert.deepEqual([res.fileRefused.error, w.row().status, xmlOf(res)], ['payment_reversed', 'executed', undefined]);
  assert.deepEqual([w.count('journal_entry'), w.count('payment')], before);
});

test('H3: a run that still stands closes its card with its file, as before', () => {
  const w = supplierFile();
  const xml = xmlOf(must(w.approve()));
  w.crash();
  const res = must(w.approve());
  assert.equal(xmlOf(res), xml);
  assert.equal(res.fileRefused, undefined);
});
