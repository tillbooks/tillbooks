// @ts-nocheck
/**
 * US-A14.29: `app/src/surfaces/Payments/duplicate-payment.fixture.json` is what the engine answers about a payment that looks
 * typed twice: the preview's warning with one and with two earlier payments, without the right to read them, the refusal once
 * another came in, and the refusal of a waiting proposal. `TILL_WRITE_FIXTURE=1` writes the file anew. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { onlyPay, world } from './refund-world.mjs';

const FILE = new URL('../../app/src/surfaces/Payments/duplicate-payment.fixture.json', import.meta.url);

function live() {
  const w = world('twice');
  w.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason' });
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 50000, bankAccountId: w.acc('1020'), counterpartyId: w.kunde };
  const look = () => w.read('preview_payment', call);
  const first = w.receive(w.kunde, 50000, { date: '2026-12-01' }).paymentId;
  const one = look();
  const drafted = handleRest('record_payment', { workspaceId: w.workspaceId, ...call, intent: 'post_payment', duplicateReason: 'Zwei Raten', idempotencyKey: 'ag' }, { ...w.deps, actor: 'agent' }).body;
  w.receive(w.kunde, 50000, { reference: 'Schalter', duplicateReason: 'Zwei Raten', duplicateReasonFor: [first] });
  const changed = w.raw('record_payment', { ...call, intent: 'post_payment', duplicateReason: 'Zwei Raten', duplicateReasonFor: [first] });
  const row = w.read('list_drafted_actions').actions.find((a) => a.actionId === drafted.actionId);
  const approval = getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId: drafted.actionId });
  const two = look();
  // Who may not read sales gets no preview at all; they meet the warning on a waiting proposal.
  const { roleId } = w.c('define_role', { name: 'Prüft', capabilities: ['read_books', 'pay', 'post', 'manage_agent_dial'] });
  onlyPay(w.deps, w.workspaceId)(roleId);
  const cut = w.read('list_drafted_actions').actions.find((a) => a.actionId === drafted.actionId);
  const said = (p) => ({ error: p.error, warnings: p.warnings });
  return JSON.parse(JSON.stringify({ one: said(one), two: said(two), cut: { warnings: cut.warnings }, changed, waiting: row.warnings, approval }));
}

test('what the Studio tests render about a payment typed twice is the engine’s own', () => {
  const now = live();
  if (process.env.TILL_WRITE_FIXTURE === '1') writeFileSync(FILE, `${JSON.stringify(now, null, 2)}\n`);
  assert.deepEqual([now.changed.error, now.approval.error], ['duplicate_payments_changed', 'duplicate_payments_changed']);
  assert.deepEqual([now.one.warnings[0].count, now.two.warnings[0].count, now.cut.warnings[0].payments], [1, 2, []]);
  assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8')), now);
});
