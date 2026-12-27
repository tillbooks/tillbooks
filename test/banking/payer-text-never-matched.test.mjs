// @ts-nocheck
// Train 6, the join of bank repair 1 (a reference beside an equal entry) and the hidden payer names (S20): an entry's text
// that is withheld from an agent is not MATCHED for it either. Before, the proposal of `list_bank_inbox` named the entry
// only when its hidden text named the invoice's customer, so the agent learnt who had paid. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { handleRest } from '../../dist/api/rest.js';
import { PROCESSOR, SYSTEM, julyFile, must, settlementWorld, templateKinds } from '../settlement/support.mjs';
import { importLines } from './bank-inbox-support.mjs';
import { customer, invoice } from './bank-reference-beside-entry-support.mjs';

/** A sale of the feed booked with `payer` in its text, and a bank line of the same amount that quotes Lena's open invoice. */
function proposals(payer, { shown = false } = {}) {
  const t = settlementWorld();
  must(settingsSet(t.ctx, { key: 'settlement.entry_text_payer', value: 'name', reason: 'Test', idempotencyKey: 'text' }));
  must(settingsSet(t.ctx, { key: 'settlement.clearing_on_bank_account', value: 'allow', reason: 'Test', idempotencyKey: 'on-bank' }));
  if (shown) must(settingsSet(t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'Test', idempotencyKey: 'shown' }));
  must(
    handleRest(
      'set_settlement_template',
      { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1020'), kinds: templateKinds(t), idempotencyKey: 'tpl' },
      { ...t.deps, actor: 'studio' },
    ).body,
  );
  const file = julyFile();
  const sale = file.events.find((e) => e.id === 'kw:sale:1001');
  sale.counterparty = payer;
  sale.description = 'Kundenzahlung';
  file.events = [sale];
  must(importSettlement(t.ctx, { settlement: file, idempotencyKey: 'imp' }));
  const inv = invoice(t, customer(t, 'Lena Beispiel'), 'i1', 20000);
  importLines(t, { statementId: 'S9', entries: [{ ref: 'L9', amountMinor: 21620, cd: 'CRDT', date: '2026-07-04', name: 'Zahlfix', qrr: inv.qrr, reference: inv.qrr }] });
  const as = (actor) => must(handleRest('list_bank_inbox', { workspaceId: t.workspaceId, status: 'all' }, { ...t.deps, actor }).body).lines[0].proposal;
  return { agent: as('agent'), studio: as('studio') };
}

/** What a proposal says, without the ids and numbers that differ between two worlds. */
const gist = (p) => ({ target: p.target?.kind ?? null, certainty: p.certainty, reason: p.reasonCode, params: Object.keys(p.reasonParams).sort(), text: p.reasonParams.description ?? null });

test('for an agent the proposal is the same whoever the hidden text names', () => {
  const lena = proposals('Lena Beispiel');
  const paul = proposals('Paul Anders');
  assert.deepEqual(gist(lena.agent), gist(paul.agent), 'the answer does not depend on the withheld name');
  assert.doesNotMatch(JSON.stringify(paul.agent), /Paul|Anders/);
  assert.notDeepEqual(gist(lena.studio), gist(paul.studio), 'a person still gets the proposal the text proves');
});

test('with `settlement.agent_sees_email` = shown the agent gets what a person gets', () => {
  for (const payer of ['Lena Beispiel', 'Paul Anders']) {
    const p = proposals(payer, { shown: true });
    assert.deepEqual(p.agent, p.studio);
  }
});
