// D216 W8: ONE booking text on Bank and Pendenzen, as Bank does it. Approving an agent's bank-line Vorschlag
// posts "<Gegenpartei>, <Text der Bank>" under `bank.booking_text` = `bank_style` (the default) and the agent's
// drafted text under `agent`; a text the person edits always wins; the agent's text stays on the Vorschlag.
// The tests marked [INVARIANT] are money-path assertions for the non-author critic: each names the code it
// guards, so a mutation of that code fails it.
//
// SYNTHETIC DATA ONLY: every counterparty, text and amount below is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setBankStandard } from '../../dist/core/banking/index.js';
import { makeContext } from '../../dist/core/context.js';
import { approveDraftedAction } from '../../dist/core/agent/index.js';
import { bankStyleText, vorschlagBookingText } from '../../dist/core/banking/bookingText.js';
import { world, secondWorkspace, importLines, must, refused, rowCounts, assertClaimInvariantHolds } from './bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

const SHOP = 'Papeterie Lindenhof GmbH';
const BANK_STYLE = `${SHOP}, Rechnung L1`;
const AGENT_TEXT = 'Büromaterial laut Agent';

const studio = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' });
const call = (t, name, input) => getAction(name).run(studio(t), { workspaceId: t.workspaceId, ...input });
const governed = (t, name, input) => runGoverned({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' }, getAction(name), { workspaceId: t.workspaceId, ...input });
const entryDescription = (t, entryId) => t.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(t.workspaceId, entryId).description;
const payloadOf = (t, id) => t.store.db.prepare('SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id).payload_json;
const entryOfLine = (t, line) => must(call(t, 'list_bank_inbox', { status: 'all' })).lines.find((l) => l.bankTxnId === line).decision.entryId;
const setMode = (t, value, key) => must(settingsSet(t.ctx, { key: 'bank.booking_text', value, reason: 'W8 test', idempotencyKey: key }), `set ${value}`);

/** Each line on its own statement month, so no statement covers another's days (no duplicate question). */
const MONTH_OF = { L1: '07', L2: '08', L3: '09' };
function shopLine(t, key = 'L1', amountMinor = 5240) {
  const m = MONTH_OF[key] ?? '07';
  return importLines(t, {
    statementId: `W8-${key}`,
    from: `2026-${m}-01`,
    to: `2026-${m}-28`,
    entries: [{ ref: key, amountMinor, cd: 'DBIT', name: SHOP, ustrd: `Rechnung ${key}`, date: `2026-${m}-20` }],
  }).lines[key];
}

function agentDraft(t, line, key = 'w8-d1', { text = AGENT_TEXT, amountMinor = 5240 } = {}) {
  const drafted = must(
    governed(t, 'book_bank_line', {
      bankTxnId: line,
      target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor }] },
      ...(text !== undefined ? { text } : {}),
      idempotencyKey: key,
    }),
  );
  assert.equal(drafted.drafted, true, 'the agent seat drafts');
  return drafted.actionId;
}

test('[INVARIANT W8-1] bank_style (default): approving posts the Bank-style text, the Vorschlag keeps the agent\'s text', () => {
  const t = world();
  const line = shopLine(t);
  const actionId = agentDraft(t, line);
  const storedBefore = payloadOf(t, actionId);
  const approved = must(call(t, 'approve_drafted_action', { actionId }));
  assert.equal(approved.status, 'executed');
  // Guards the replay rewrite in `approveOnce` (draftedActions.ts) and `vorschlagBookingText` (bookingText.ts).
  assert.equal(entryDescription(t, approved.result.entryId), BANK_STYLE, 'the entry reads as Bank books it');
  assert.equal(payloadOf(t, actionId), storedBefore, 'the stored proposal is never rewritten: the agent\'s text stays');
  assert.equal(JSON.parse(storedBefore).text, AGENT_TEXT);
});

test('[INVARIANT W8-2] agent: approving posts the agent\'s drafted text, as before', () => {
  const t = world();
  setMode(t, 'agent', 'w8-agent');
  const line = shopLine(t);
  const actionId = agentDraft(t, line);
  const approved = must(call(t, 'approve_drafted_action', { actionId }));
  assert.equal(entryDescription(t, approved.result.entryId), AGENT_TEXT);
});

test('[INVARIANT W8-3] an edited text always wins, in both modes', () => {
  for (const mode of ['bank_style', 'agent']) {
    const t = world();
    if (mode === 'agent') setMode(t, 'agent', 'w8-agent-e');
    const line = shopLine(t);
    const actionId = agentDraft(t, line);
    const approved = must(call(t, 'approve_drafted_action', { actionId, text: '  Toner Lindenhof  ' }), `approve with edit (${mode})`);
    assert.equal(entryDescription(t, approved.result.entryId), 'Toner Lindenhof', `${mode}: the person's edit, trimmed`);
  }
});

test('[INVARIANT W8-4] idempotent on ROWS: a second approval (even with another text) books nothing more', () => {
  const t = world();
  const line = shopLine(t);
  const actionId = agentDraft(t, line);
  const first = must(call(t, 'approve_drafted_action', { actionId }));
  const after = rowCounts(t.store, t.workspaceId);
  const second = must(call(t, 'approve_drafted_action', { actionId, text: 'Ein anderer Text' }));
  assert.deepEqual(rowCounts(t.store, t.workspaceId), after, 'no row written by the replay');
  // An executed row answers its stored result: the replayed verb's own answer.
  assert.equal(second.entryId, first.result.entryId, 'the stored result replays');
  assert.equal(entryDescription(t, first.result.entryId), BANK_STYLE, 'the posted text did not move (append-only)');
});

test('[INVARIANT W8-5] the batch approval follows the setting too', () => {
  const t = world();
  const a = shopLine(t, 'L1', 5240);
  const b = shopLine(t, 'L2', 1810);
  const da = agentDraft(t, a, 'w8-ba');
  const db = agentDraft(t, b, 'w8-bb', { amountMinor: 1810, text: undefined });
  must(settingsSet(t.ctx, { key: 'attention.approval_batch_mode', value: 'tick', reason: 'W8 test', idempotencyKey: 'w8-batch' }));
  const res = must(call(t, 'approve_drafted_actions', { ids: [da, db] }));
  assert.equal(res.okCount, 2, JSON.stringify(res));
  assert.equal(entryDescription(t, entryOfLine(t, a)), BANK_STYLE);
  assert.equal(entryDescription(t, entryOfLine(t, b)), `${SHOP}, Rechnung L2`, 'a draft with no text books the Bank-style text too');
});

test('W8: book_bank_line by a person keeps the person\'s text in both modes (the Bank path)', () => {
  for (const mode of ['bank_style', 'agent']) {
    const t = world();
    if (mode === 'agent') setMode(t, 'agent', 'w8-agent-b');
    const line = shopLine(t);
    agentDraft(t, line);
    const booked = must(call(t, 'book_bank_line', { bankTxnId: line, target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: 5240 }] }, text: BANK_STYLE, idempotencyKey: `w8-book-${mode}` }));
    assert.equal(entryDescription(t, booked.entryId), BANK_STYLE);
  }
});

test('W8: the listing carries postsText (what approving posts) and the mode; the payload keeps the agent\'s text', () => {
  const t = world();
  const line = shopLine(t);
  const actionId = agentDraft(t, line);
  const row = must(call(t, 'list_drafted_actions', {})).actions.find((a) => a.actionId === actionId || a.id === actionId);
  assert.ok(row !== undefined, 'the Vorschlag is listed');
  assert.equal(row.postsText, BANK_STYLE);
  assert.equal(row.bookingTextMode, 'bank_style');
  assert.equal(row.payload.text, AGENT_TEXT);
  setMode(t, 'agent', 'w8-agent-l');
  const again = must(call(t, 'list_drafted_actions', {})).actions.find((a) => a.actionId === actionId || a.id === actionId);
  assert.equal(again.postsText, AGENT_TEXT);
  assert.equal(again.bookingTextMode, 'agent');
});

test('W8 refusals: an agent seat may not pass an edited text, nor may anyone on a Vorschlag that posts no text; nothing is written', () => {
  const t = world();
  const line = shopLine(t);
  const actionId = agentDraft(t, line);
  const before = rowCounts(t.store, t.workspaceId);
  // At the door an agent seat cannot approve at all (A24, manage_agent_dial); in the engine itself, even a seat the
  // owner's grant would let approve is refused an edited text before anything is read.
  refused(governed(t, 'approve_drafted_action', { actionId, text: 'vom Agenten' }), 'permission_denied');
  const agentCtx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  refused(approveDraftedAction(agentCtx, () => { throw new Error('never invoked'); }, { actionId, text: 'vom Agenten' }), 'invalid_input');
  refused(call(t, 'approve_drafted_action', { actionId, text: 'x'.repeat(501) }), 'invalid_input');
  const other = shopLine(t, 'L3', 990);
  const ignore = must(governed(t, 'ignore_bank_line', { bankTxnId: other, reason: 'other', idempotencyKey: 'w8-ign' }));
  const afterDraft = rowCounts(t.store, t.workspaceId);
  refused(call(t, 'approve_drafted_action', { actionId: ignore.actionId, text: 'Text' }), 'invalid_input');
  assert.deepEqual(rowCounts(t.store, t.workspaceId), afterDraft, 'a refusal writes nothing');
  assert.equal(before.entries, afterDraft.entries);
});

test('W8 §H-TENANT: the Bank-style text is read from this workspace only', () => {
  const t = world();
  const b = secondWorkspace(t);
  const line = shopLine(t);
  assert.equal(bankStyleText(t.ctx, line), BANK_STYLE);
  assert.equal(bankStyleText(b.ctx, line), null, 'another workspace does not read this line');
  assert.equal(vorschlagBookingText(b.ctx, 'book_bank_line', { bankTxnId: line, target: { kind: 'accounts', legs: [] } }), null);
  assert.deepEqual(vorschlagBookingText(t.ctx, 'book_bank_line', { bankTxnId: line, target: { kind: 'accounts', legs: [] } }), { field: 'text', text: BANK_STYLE });
  assert.equal(vorschlagBookingText(t.ctx, 'book_bank_line', { bankTxnId: line, target: { kind: 'open_item', documentId: 'x' } }), null, 'a settlement posts no text of its own');
  assert.deepEqual(vorschlagBookingText(t.ctx, 'create_entry_for_txn', { bankTxnId: line }), { field: 'description', text: BANK_STYLE });
});

test('[INVARIANT critic F5] bank_style never overrides a Buchungsregel\'s own text while bank.entry_text_from_leg = leg', () => {
  const t = world();
  const line = shopLine(t, 'L1');
  const ruleText = 'Büromaterial laut Regel';
  const rule = must(setBankStandard(t.ctx, { bankTxnId: line, legs: [{ accountId: t.acc('6570'), taxCode: null, amount: { kind: 'rest' }, description: ruleText }], idempotencyKey: 'f5-rule' })).standard.id;
  const drafted = must(governed(t, 'book_bank_line', { bankTxnId: line, target: { kind: 'rule', standardId: rule, asks: {} }, text: AGENT_TEXT, idempotencyKey: 'f5-d' }));
  const approved = must(call(t, 'approve_drafted_action', { actionId: drafted.actionId }));
  assert.equal(entryDescription(t, approved.result.entryId), ruleText, 'the explicit leg setting wins: the rule\'s text');
  // With bank.entry_text_from_leg = bank, the Bank style applies again.
  const t2 = world();
  must(settingsSet(t2.ctx, { key: 'bank.entry_text_from_leg', value: 'bank', reason: 'F5 test', idempotencyKey: 'f5-bank' }));
  const line2 = shopLine(t2, 'L1');
  const rule2 = must(setBankStandard(t2.ctx, { bankTxnId: line2, legs: [{ accountId: t2.acc('6570'), taxCode: null, amount: { kind: 'rest' }, description: ruleText }], idempotencyKey: 'f5-rule2' })).standard.id;
  const d2 = must(governed(t2, 'book_bank_line', { bankTxnId: line2, target: { kind: 'rule', standardId: rule2, asks: {} }, text: AGENT_TEXT, idempotencyKey: 'f5-d2' }));
  const a2 = must(call(t2, 'approve_drafted_action', { actionId: d2.actionId }));
  assert.equal(entryDescription(t2, a2.result.entryId), BANK_STYLE);
});
