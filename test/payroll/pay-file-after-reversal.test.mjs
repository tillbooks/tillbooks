/**
 * US-Q02.3 (H1, ERP-ERRORS-2312): a wage file whose entry was reversed does not come out again, neither for
 * the verb's repeated call, nor for the agent's, nor for a second approval. Held on the answers and on ROWS.
 *
 * SYNTHETIC BY CONSTRUCTION: invented people and amounts, mod-97 IBANs from `payout-support.mjs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, secondWorkspace, must, setSetting, IBAN_A, IBAN_B } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay } from '../../dist/core/payroll/payout.js';
import { storedPayFileRefusal } from '../../dist/core/payroll/payFileRefusal.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { approveClaim } from '../../dist/core/hr/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { submittedClaim } from '../hr/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';

function book() {
  const t = world({ advances: true });
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'e-a').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster', name: 'Noah Muster' }, 'e-b').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'p-a' }), 'profile a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: b, iban: IBAN_B, idempotencyKey: 'p-b' }), 'profile b');
  return { t, a, b };
}

/** Every table's rows: a refusal leaves no trace. */
const dump = (t) =>
  JSON.stringify(t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({ name }) => [name, t.store.db.prepare(`SELECT * FROM "${name}"`).all()]));
const fileOf = (res) => res.xmlBase64 ?? res.result?.xmlBase64;
const undo = (t, entryId, key) => must(reverseEntry(t.ctx, { entryId, date: '2026-11-30', idempotencyKey: key }), key).reversalId;

const VERBS = {
  payroll_advance_post: ({ t, a }) => ({ employeeId: a, amountMinor: 50000, date: '2026-11-10', bankAccountId: t.bankAccountId }),
  payroll_net_pay: ({ t, a, b }) => ({ runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }] }),
};

for (const [verb, input] of Object.entries(VERBS)) {
  test(`${verb}: the file stops with its entry, for the person's repeated call, the agent's and a second approval`, () => {
    const w = book();
    const { t } = w;
    const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'user' };
    const body = { workspaceId: t.workspaceId, ...input(w), confirm: true, idempotencyKey: 'AG1' };
    const agent = () => handleRest(verb, body, { ...deps, actor: 'agent' }).body;
    const { actionId } = must(agent(), 'propose');
    const approve = () => getAction('approve_drafted_action').run(deps, { workspaceId: t.workspaceId, actionId });
    const person = () => getAction(verb).run(deps, body);
    const first = must(approve(), 'approve').result;
    assert.equal(typeof first.xmlBase64, 'string');
    for (const call of [agent, approve, person]) assert.equal(fileOf(must(call(), 'again')), first.xmlBase64, 'while the entry stands: the stored file');

    const reversal = undo(t, first.entryId, 'undo-1');
    const before = dump(t);
    for (const call of [agent, approve, person]) {
      const res = call();
      assert.deepEqual([res.ok, res.error, res.entryId], [false, 'entry_reversed', first.entryId]);
      assert.equal(JSON.stringify(res).includes(first.xmlBase64), false);
    }
    assert.equal(dump(t), before, 'nothing written, nothing paid a second time');

    // The reversal reversed: the wage is owed as booked again, and it is the same file.
    undo(t, reversal, 'undo-2');
    for (const call of [agent, approve, person]) assert.equal(fileOf(must(call(), 'stands again')), first.xmlBase64);

    // §H-TENANT: another book knows neither the run nor the advance.
    assert.equal(storedPayFileRefusal(secondWorkspace(t).ctx, first).error, 'not_found');
  });
}

test('payroll_net_pay: a run whose file also pays a Spesen claim stops when that payment is reversed', () => {
  const w = book();
  const { t } = w;
  setSetting(t.ctx, 'payroll.spesen_with_salary', 'on');
  const { claimId } = submittedClaim(t.ctx, w.a, { title: 'Reise Bern', amountMinor: 4000 }, 'c1');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'c1-ok' }), 'claim');
  const pay = () => payrollNetPay(t.ctx, { ...VERBS.payroll_net_pay(w), confirm: true, idempotencyKey: 'run' });
  const first = must(pay(), 'run');
  const { payment_id: paymentId } = t.store.db.prepare('SELECT payment_id FROM payroll_net_pay_claims WHERE run_id = ?').get(first.runId);
  must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rp' }), 'reverse the Spesen');
  const res = pay();
  assert.deepEqual([res.error, res.paymentIds, res.xmlBase64], ['payment_reversed', [paymentId], undefined]);
});

test('payroll_net_pay: a prepared run repeats its answer, its release gives no file once the entry is reversed', () => {
  const w = book();
  const { t } = w;
  setSetting(t.ctx, 'payroll.run_release_by_other', 'on');
  const other = { ...t.ctx, actor: 'beat' };
  const prepare = () => payrollNetPay(t.ctx, { ...VERBS.payroll_net_pay(w), confirm: true, idempotencyKey: 'prep' });
  const { releaseRequestId } = must(prepare(), 'prepare');
  const release = () => payrollNetPay(other, { runMonth: '2026-11', bankAccountId: t.bankAccountId, releaseRequestId, confirm: true, idempotencyKey: 'rel' });
  const first = must(release(), 'release');
  assert.equal(must(release(), 'again').xmlBase64, first.xmlBase64);
  undo(t, first.entryId, 'undo');
  assert.equal(release().error, 'entry_reversed');
  assert.equal(must(prepare(), 'the preparation paid nothing').releaseRequestId, releaseRequestId);
});
