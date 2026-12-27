// @ts-nocheck
/**
 * D284 point 4, D287 point 5 (`agent.money_release`) and D284 point 5 (`approvals.threshold_rule`), the creditor
 * side, asserted to BITE: under `person_only` an agent seat is refused transmitting a payment run and marking one
 * paid at the verb, writing nothing; under `allowed` (today) it reaches the act. A bill and a run exactly at their
 * threshold now wait («ab»), and `above` brings back «über». Every name and IBAN is invented or a published sample.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, postedBill, must, rowCounts, importLines, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import { frozenPmtInfId } from './frozen-refs-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { setCreditorBankProfile, createPaymentBatch, generatePain001 } from '../../dist/core/banking/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

/** A generated run of one posted bill, ready to transmit or mark paid. */
function generatedRun(seed, { moneyRelease } = {}) {
  const t = world();
  if (moneyRelease !== undefined) must(settingsSet(t.ctx, { key: 'agent.money_release', value: moneyRelease, idempotencyKey: `${seed}-mr` }));
  const bill = postedBill(t, { grossMinor: 100000, seed });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: `${seed}-cbp` }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: `${seed}-b` }));
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: `${seed}-g` }));
  return { t, batchId: batch.batchId };
}

const asAgent = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' });
const statusOf = (t, batchId) => t.store.db.prepare('SELECT status FROM payment_batch WHERE workspace_id = ? AND id = ?').get(t.workspaceId, batchId).status;

test('agent.money_release = allowed (today): the agent marks a generated run paid', () => {
  const { t, batchId } = generatedRun('mra');
  const r = getAction('mark_batch_paid').run(asAgent(t), { workspaceId: t.workspaceId, batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'mra-paid' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(statusOf(t, batchId), 'paid');
});

test('agent.money_release = person_only: the agent is refused marking a run paid and transmitting it, nothing written', () => {
  const { t, batchId } = generatedRun('mrp', { moneyRelease: 'person_only' });
  const before = rowCounts(t.store, t.workspaceId);
  const paid = getAction('mark_batch_paid').run(asAgent(t), { workspaceId: t.workspaceId, batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'mrp-paid' });
  assert.equal(paid.ok, false);
  assert.equal(paid.error, 'person_only');
  assert.equal(paid.setting, 'agent.money_release');
  const sent = getAction('payment_batch_transmit').run(asAgent(t), { workspaceId: t.workspaceId, batchId, confirm: true, idempotencyKey: 'mrp-tx' });
  assert.equal(sent.ok, false);
  assert.equal(sent.error, 'person_only');
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before, 'zero rows');
  assert.equal(statusOf(t, batchId), 'generated');
  // A person still marks it paid.
  const person = getAction('mark_batch_paid').run({ store: t.store, clock: t.clock, ids: t.ids, actor: t.ctx.actor }, { workspaceId: t.workspaceId, batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'mrp-person' });
  assert.equal(person.ok, true, JSON.stringify(person));
});

test('agent.money_release = allowed: transmitting as the agent reaches the act (no person_only)', () => {
  const { t, batchId } = generatedRun('mrt');
  const sent = getAction('payment_batch_transmit').run(asAgent(t), { workspaceId: t.workspaceId, batchId, confirm: true, idempotencyKey: 'mrt-tx' });
  assert.notEqual(sent.error, 'person_only', JSON.stringify(sent));
});

test('approvals.threshold_rule: a bill exactly at bills.approval_threshold_minor waits (from); above posts it', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bills.approval_threshold_minor', value: 50000, idempotencyKey: 'bt-t' }));
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Papeterie Beispiel AG', idempotencyKey: 'bt-v' })).contact.id;
  const bill = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 50000, expenseAccountId: t.acc('6500'), idempotencyKey: 'bt-b' }));
  const waiting = postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: 'bt-p1' });
  assert.equal(waiting.error, 'needs_approval', '«ab»: the threshold amount itself needs a second person');
  must(settingsSet(t.ctx, { key: 'approvals.threshold_rule', value: 'above', idempotencyKey: 'bt-r' }));
  must(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: 'bt-p2' }), '«über»: it posts');
});

test('approvals.threshold_rule: a run whose total equals creditor_payments.release_threshold_minor waits for a release (from); above does not', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_threshold_minor', value: 100000, idempotencyKey: 'rt-t' }));
  const bill = postedBill(t, { grossMinor: 100000, seed: 'rt' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'rt-cbp' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rt-b' }));
  assert.equal(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rt-g1' }).error, 'needs_release');
  must(settingsSet(t.ctx, { key: 'approvals.threshold_rule', value: 'above', idempotencyKey: 'rt-r' }));
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rt-g2' }));
});

// --- critic on the governance fix ---------------------------------------------------------------------------------

test('agent.money_release = person_only: the bank inbox cannot mark a run paid for the agent either; a person books the line', () => {
  const { t, batchId } = generatedRun('mrb', { moneyRelease: 'person_only' });
  const { lines } = importLines(t, { statementId: 'MRB', entries: [{ ref: 'RUN', amountMinor: 100000, cd: 'DBIT', pmtInfId: frozenPmtInfId(t, batchId) }] });
  const before = rowCounts(t.store, t.workspaceId);
  const input = { workspaceId: t.workspaceId, bankTxnId: lines.RUN, target: { kind: 'payment_batch', batchId }, idempotencyKey: 'mrb-book' };
  const refused = getAction('book_bank_line').run(asAgent(t), input);
  assert.equal(refused.error, 'person_only', JSON.stringify(refused));
  assert.equal(refused.verb, 'book_bank_line');
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before, 'zero rows');
  assert.equal(statusOf(t, batchId), 'generated');
  const person = getAction('book_bank_line').run({ store: t.store, clock: t.clock, ids: t.ids, actor: t.ctx.actor }, { ...input, idempotencyKey: 'mrb-person' });
  assert.equal(person.ok, true, JSON.stringify(person));
  assert.equal(statusOf(t, batchId), 'paid');
});

test('agent.money_release: a retry of a run the agent marked paid under allowed answers from its record after the switch', () => {
  const { t, batchId } = generatedRun('mrr');
  const input = { workspaceId: t.workspaceId, batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'mrr-paid' };
  must(getAction('mark_batch_paid').run(asAgent(t), input));
  must(settingsSet(t.ctx, { key: 'agent.money_release', value: 'person_only', idempotencyKey: 'mrr-mr' }));
  const retry = getAction('mark_batch_paid').run(asAgent(t), input);
  assert.equal(retry.ok, true, JSON.stringify(retry));
});
