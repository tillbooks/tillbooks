// @ts-nocheck
/**
 * A20's wrappers drafted by an agent seat READ as the one bank-line Vorschlag shape (18.11.2026 finding).
 *
 * `create_entry_for_txn` and `confirm_match` are wrappers over `book_bank_line` (A39 §5). An agent seat whose
 * call to one of them was drafted (the dial at ask) queues a Vorschlag under the WRAPPER's name and payload, and
 * every surface that reads a bank-line Vorschlag keys on `book_bank_line`: Pendenzen showed the generic title,
 * the raw line id, no D207 star, no counterparty, and counted the line a second time under "N Bankzeilen zu
 * buchen".
 *
 * Re-cut v3 (four critic FAILs on storing or running the canonical form): the Vorschlag is STORED, SCREENED and
 * RUN exactly as before (the wrapper call, under its own key), and READ as the bank-line decision it stands for
 * (`bankLineViewOf`): `list_drafted_actions` lists it as `book_bank_line` with `calledAs` keeping the stored call,
 * and the bank inbox counts its line as spoken for. The one write: a wrapper Vorschlag on a line someone else
 * decides closes "Zeile entschieden", as a `book_bank_line` one does, and an undo of that decision gives it back.
 *
 * Every test counts rows, never a returned `ok` alone. All data is synthetic (the seeded KMU chart of a fresh
 * in-memory workspace, invented bank lines).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { bankLineViewOf } from '../../dist/core/banking/camtReconcile.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;

/** A workspace with one bank account, three synthetic open debit lines and one credit line (the last). */
function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', `${seed}-ws`);
  const created = getAction('create_bank_account').run(asStudio(deps), {
    workspaceId, name: 'Testbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: `${seed}-bank`,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const imported = getAction('import_bank_statement').run(asStudio(deps), {
    workspaceId, bankAccountId: created.bankAccountId,
    content: 'Datum;Gegenpartei;Text;Betrag\n02.03.2026;Kaffee Beispiel;Kaffee;-8.50\n03.03.2026;Velo Muster;Velo;-120.00\n04.03.2026;Druck Beispiel;Flyer;-45.00\n05.03.2026;Kunde Beispiel;Zahlung;200.00\n',
    mapping: { columns: { bookingDate: 'Datum', counterparty: 'Gegenpartei', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' }, idempotencyKey: `${seed}-csv`,
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  // D216 W8: this suite proves the wrapper's DRAFTED text is what its approval posts, so it pins
  // `bank.booking_text` = `agent` (the default `bank_style` posts the line's Bank-style text instead; that
  // behaviour is held by test/banking/w8-booking-text.test.mjs).
  const pinned = getAction('settings_set').run(asStudio(deps), { workspaceId, key: 'bank.booking_text', value: 'agent', reason: 'D216 W8: the drafted text posts', idempotencyKey: `${seed}-w8` });
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  const lines = deps.store.db.prepare('SELECT id, amount_minor AS amt FROM bank_txn WHERE workspace_id = ? ORDER BY booking_date').all(workspaceId);
  return { deps, ws: workspaceId, accId, lines };
}

const pendingRows = (w) =>
  w.deps.store.db
    .prepare("SELECT id, action_tool AS tool, payload_json, dial_capability AS dial, idempotency_key AS k FROM agent_action WHERE workspace_id = ? AND status = 'pending' ORDER BY rowid")
    .all(w.ws)
    .map((r) => ({ ...r, payload: JSON.parse(r.payload_json) }));
const actionRow = (w, id) => w.deps.store.db.prepare('SELECT status, action_tool AS tool, reject_reason FROM agent_action WHERE workspace_id = ? AND id = ?').get(w.ws, id);
const entriesOn = (w, txn) => count(w.deps.store.db, "SELECT COUNT(*) AS n FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL AND state = 'booked'", w.ws, txn);
const decidedOn = (w, txn) => count(w.deps.store.db, 'SELECT COUNT(*) AS n FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL', w.ws, txn);
const journalCount = (w) => count(w.deps.store.db, "SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'", w.ws);
const queueCount = (w, id) => rest(asStudio(w.deps), 'attention_summary', { workspaceId: w.ws }).queues.find((q) => q.queueId === id)?.count ?? 0;
const listed = (w, actionId, status = 'pending') => rest(asStudio(w.deps), 'list_drafted_actions', { workspaceId: w.ws, status }).actions.find((a) => a.actionId === actionId);
function attentionItem(w, actionId) {
  let found;
  const walk = (o) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o !== null && typeof o === 'object') {
      if (o.entityId === actionId && o.subtitleParams !== undefined) found ??= o;
      Object.values(o).forEach(walk);
    }
  };
  walk(rest(asStudio(w.deps), 'attention_list', { workspaceId: w.ws }));
  assert.ok(found !== undefined, `the Pendenzen row of ${actionId}`);
  return found;
}
function postedEntry(w, tag) {
  const posted = getAction('post_entry').run(asStudio(w.deps), {
    workspaceId: w.ws, date: '2026-03-03', source: 'manual', description: 'Velo bar bezahlt',
    lines: [{ account: w.accId('6200'), debit: 12000 }, { account: w.accId('1020'), credit: 12000 }], idempotencyKey: `${tag}-pe`,
  });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  return posted.entryId;
}

// --- The reproduction (failed on develop): how the Vorschlag reads ----------------------------------------------

test('create_entry_for_txn drafted by an agent seat is stored as called and listed as the book_bank_line decision it stands for', () => {
  const w = world('cef');
  const [line] = w.lines;
  const waitingBefore = queueCount(w, 'bank_lines_waiting');
  const call = { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), taxCode: 'VB81', idempotencyKey: 'cef-1' };

  const r = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  assert.equal(r.drafted, true, JSON.stringify(r));

  const [row] = pendingRows(w);
  assert.equal(pendingRows(w).length, 1, 'one Vorschlag');
  assert.equal(row.tool, 'create_entry_for_txn', 'stored as the call the agent made (what approval runs)');
  assert.equal(row.k, 'cef-1', 'under its own key');
  assert.equal(row.payload.contraAccountId, w.accId('6500'));

  const a = listed(w, r.actionId);
  assert.equal(a.actionTool, 'book_bank_line', 'listed as the bank-line decision');
  assert.deepEqual(a.payload.target, { kind: 'accounts', legs: [{ accountId: w.accId('6500'), amountMinor: line.amt, taxCode: 'VB81' }] });
  assert.equal(a.payload.bankTxnId, line.id);
  assert.equal(a.payload.contraAccountId, undefined, 'no wrapper field in the listed shape');
  assert.equal(a.payload.text, `Bankbuchung ${line.id}`, "no description: the wrapper's own default text, as it will post it (a CSV line has no bank reference)");
  assert.deepEqual(a.calledAs, { actionTool: 'create_entry_for_txn', payload: row.payload }, 'the stored call rides along');
  assert.equal(a.lineFacts?.counterparty, 'Kaffee Beispiel', 'the row names the counterparty (lineFacts)');
  assert.ok(a.evidence !== undefined, 'A41.2 evidence is judged on it');
  assert.equal(a.batchable, false, 'batchable is judged on the stored verb, as the batch gate judges it');
  assert.equal(queueCount(w, 'agent_action_bank'), 1, 'the bank Vorschläge queue counts it');
  assert.equal(queueCount(w, 'bank_lines_waiting'), waitingBefore - 1, 'and the line is not counted again under Bankzeilen zu buchen');
  const item = attentionItem(w, r.actionId);
  assert.equal(item.subtitleParams.tool, 'book_bank_line', 'the Pendenzen row reads as the bank-line decision');
  assert.equal(item.subtitleParams.counterparty, 'Kaffee Beispiel');
  assert.equal(item.batchable, false, 'the batch reach stays on the stored verb');
});

test('confirm_match { entryId } drafted by an agent seat is listed as book_bank_line { existing_entry }; approving matches once', () => {
  const w = world('cm');
  const line = w.lines[1];
  const entryId = postedEntry(w, 'cm');
  const waitingBefore = queueCount(w, 'bank_lines_waiting');
  const r = rest(asAgent(w.deps), 'confirm_match', { workspaceId: w.ws, bankTxnId: line.id, entryId, idempotencyKey: 'cm-1' });
  assert.equal(r.drafted, true, JSON.stringify(r));
  assert.equal(pendingRows(w)[0].tool, 'confirm_match');

  const a = listed(w, r.actionId);
  assert.equal(a.actionTool, 'book_bank_line');
  assert.deepEqual(a.payload.target, { kind: 'existing_entry', entryId });
  assert.equal(a.calledAs.actionTool, 'confirm_match');
  assert.equal(a.lineFacts?.counterparty, 'Velo Muster');
  assert.equal(a.batchable, true, 'confirm_match is batchable, as before');
  assert.equal(queueCount(w, 'bank_lines_waiting'), waitingBefore - 1);

  const journalBefore = journalCount(w);
  const approved = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: r.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.result.kind, 'journal_entry', "the wrapper's own answer: the wrapper ran");
  assert.equal(journalCount(w), journalBefore, 'a match posts nothing');
  const link = w.deps.store.db.prepare('SELECT entry_id FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL').get(w.ws, line.id);
  assert.equal(link?.entry_id, entryId, 'the line is linked to the entry');
});

test('the view is read only and total: the shapes a wrapper drafts, and null for everything else', () => {
  const w = world('view');
  const ctx = { store: w.deps.store, workspaceId: w.ws };
  const [line] = w.lines;
  assert.deepEqual(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: line.id, vendorBillId: 'vb_1', idempotencyKey: 'k' }), {
    bankTxnId: line.id, target: { kind: 'open_item', documentId: 'vb_1' },
  }, 'no idempotency key: the view is no call anyone sends');
  assert.equal(bankLineViewOf(ctx, 'create_entry_for_txn', { bankTxnId: line.id, contraAccountId: 'acc_x' }).text, `Bankbuchung ${line.id}`);
  assert.equal(bankLineViewOf(ctx, 'create_entry_for_txn', { bankTxnId: line.id, contraAccountId: 'acc_x', description: '' }).text, '', "an empty description posts empty (the wrapper's ??)");
  assert.equal(bankLineViewOf(ctx, 'create_entry_for_txn', { bankTxnId: line.id, contraAccountId: 'acc_x', description: 'x'.repeat(700) }).text.length, 500, 'cut as the booking cuts it');
  assert.equal(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: w.lines[3].id, vendorBillId: 'vb_1' }), null, 'a bill on money arriving: the wrapper refuses it wrong_direction');
  assert.ok(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: w.lines[3].id, entryId: 'je_1' }) !== null, 'an entry match stays open to both directions');
  assert.equal(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: 'btxn_nope', entryId: 'je_1' }), null, 'an entry match on a line this workspace does not hold');
  assert.deepEqual(bankLineViewOf(ctx, 'create_entry_for_txn', { bankTxnId: line.id, contraAccountId: 'acc_x', description: 'Kaffee', agentReason: 'weil' }), {
    agentReason: 'weil', bankTxnId: line.id, target: { kind: 'accounts', legs: [{ accountId: 'acc_x', amountMinor: line.amt }] }, text: 'Kaffee',
  });
  assert.equal(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: line.id, allocations: [{ vendorBillId: 'vb_1', amountMinor: 1 }] }), null, 'the multi-bill split has no bank-line form');
  assert.equal(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: line.id, vendorBillId: 'vb_1', entryId: 'je_1' }), null, 'both: the wrapper refuses it');
  assert.equal(bankLineViewOf(ctx, 'confirm_match', { bankTxnId: line.id }), null, 'neither');
  assert.equal(bankLineViewOf(ctx, 'create_entry_for_txn', { bankTxnId: 'btxn_nope', contraAccountId: 'acc_x' }), null, 'a line this workspace does not hold');
  assert.equal(bankLineViewOf(ctx, 'book_bank_line', { bankTxnId: line.id, target: { kind: 'accounts', legs: [] } }), null, 'any other verb lists as stored');
});

// --- The money path is develop's: approval runs the wrapper under its own key ----------------------------------

test('approving runs the wrapper the agent called: one entry, its legs, approve-twice adds nothing', () => {
  const w = world('cef-approve');
  const [line] = w.lines;
  const call = { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), description: 'Kaffee Büro', idempotencyKey: 'cef-2' };
  const first = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  const again = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  assert.equal(again.actionId, first.actionId, 'a same-key retry answers the same Vorschlag');
  assert.equal(pendingRows(w).length, 1);
  assert.equal(listed(w, first.actionId).payload.text, 'Kaffee Büro', 'the description is the listed booking text');

  const journalBefore = journalCount(w);
  const approved = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: first.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(typeof approved.result.entryId, 'string', "the wrapper's own answer");
  assert.equal(actionRow(w, first.actionId).status, 'executed', 'its own approval never closes it as decided');
  assert.equal(entriesOn(w, line.id), 1);
  assert.equal(journalCount(w), journalBefore + 1);
  const legs = w.deps.store.db
    .prepare("SELECT l.account_id AS acc, l.base_debit_minor AS d, l.base_credit_minor AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.description = 'Kaffee Büro' ORDER BY l.base_debit_minor DESC")
    .all(w.ws);
  assert.deepEqual(legs, [{ acc: w.accId('6500'), d: 850, c: 0 }, { acc: w.accId('1020'), d: 0, c: 850 }]);

  rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: first.actionId });
  assert.equal(journalCount(w), journalBefore + 1, 'approve-twice never double-posts');

  // Paper critic v2 #2: the agent's honest same-key retry after approval answers the act, never a stale proposal.
  const retry = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(journalCount(w), journalBefore + 1);
});

for (const seat of ['person', 'agent at auto']) {
  test(`critic round 3 R3-1: approve, reopen the line, then the same-key create_entry_for_txn (${seat}) books nothing new`, () => {
    const w = world(`r31-${seat === 'person' ? 'p' : 'a'}`);
    const [line] = w.lines;
    const call = { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'r31-1' };
    const d = rest(asAgent(w.deps), 'create_entry_for_txn', call);
    const ap = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
    assert.equal(ap.ok, true, JSON.stringify(ap));
    const reopened = getAction('reopen_bank_line').run(asStudio(w.deps), { workspaceId: w.ws, bankTxnId: line.id, reason: 'doch anders', idempotencyKey: 'r31-reopen' });
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    assert.equal(entriesOn(w, line.id), 0, 'the line is open again');
    if (seat !== 'person') {
      const dial = getAction('set_agent_dial').run(asStudio(w.deps), { workspaceId: w.ws, capability: d.dialCapability, level: 'auto', idempotencyKey: 'r31-dial' });
      assert.equal(dial.ok, true, JSON.stringify(dial));
    }
    const caller = seat === 'person' ? asStudio(w.deps) : asAgent(w.deps);
    const journalBefore = journalCount(w);
    const same = rest(caller, 'create_entry_for_txn', call);
    assert.equal(same.ok, true, JSON.stringify(same));
    assert.equal(same.entryId, ap.result.entryId, 'the spent key replays its first answer');
    const other = rest(caller, 'create_entry_for_txn', { ...call, contraAccountId: w.accId('6570') });
    assert.equal(other.ok, false, JSON.stringify(other));
    assert.equal(journalCount(w), journalBefore, 'no new act under the spent key');
    assert.equal(entriesOn(w, line.id), 0, 'the line stays open');
  });
}

const automationRuns = (w) => count(w.deps.store.db, 'SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ?', w.ws);
function ruleOn(w, event, prefix) {
  const r = getAction('create_automation_rule').run(asStudio(w.deps), {
    workspaceId: w.ws, name: `Regel ${event}`, trigger: { event }, action: { tool: 'create_item', inputTemplate: { name: `${prefix} {{input.bankTxnId}}`, defaultUnitPriceMinor: 0 } }, idempotencyKey: `rule-${event}`,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
}

test("an approved wrapper Vorschlag fires the wrapper's own G01 rules, once (bank_txn.booked, bank_txn.matched)", () => {
  const w = world('g01');
  ruleOn(w, 'bank_txn.booked', 'Gebucht');
  ruleOn(w, 'bank_txn.matched', 'Abgeglichen');
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: w.lines[0].id, contraAccountId: w.accId('6500'), idempotencyKey: 'g01-1' });
  assert.equal(automationRuns(w), 0, 'drafting fires nothing');
  rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
  assert.equal(automationRuns(w), 1);
  rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
  assert.equal(automationRuns(w), 1, 'approve-twice fires nothing again');
  const m = rest(asAgent(w.deps), 'confirm_match', { workspaceId: w.ws, bankTxnId: w.lines[1].id, entryId: postedEntry(w, 'g01'), idempotencyKey: 'g01-2' });
  rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: m.actionId });
  assert.equal(automationRuns(w), 2);
});

test('code critic v3 #1: the listed Buchungstext is the text approval posts (no description given)', () => {
  const w = world('text');
  const line = w.lines[1];
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'tx-1' });
  const shownText = listed(w, d.actionId).payload.text;
  const ap = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
  assert.equal(ap.ok, true, JSON.stringify(ap));
  const posted = w.deps.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(w.ws, ap.result.entryId);
  assert.equal(posted.description, shownText, 'approved as shown');
});

test('code critic v3 #2: a wrapper Vorschlag whose own key the seat already spent is not revived by an undo', () => {
  const w = world('spent');
  const [line] = w.lines;
  const call = { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'sp-1' };
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  assert.equal(d.drafted, true, JSON.stringify(d));
  getAction('set_agent_dial').run(asStudio(w.deps), { workspaceId: w.ws, capability: d.dialCapability, level: 'auto', idempotencyKey: 'sp-dial' });
  const ran = rest(asAgent(w.deps), 'create_entry_for_txn', call);
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(actionRow(w, d.actionId).reject_reason, 'Zeile entschieden');
  const reopened = getAction('reopen_bank_line').run(asStudio(w.deps), { workspaceId: w.ws, bankTxnId: line.id, reason: 'doch anders', idempotencyKey: 'sp-reopen' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(actionRow(w, d.actionId).status, 'rejected', 'not revived: approving it would answer the spent act and book nothing');
});

test('a direct wrapper call (no draft) is unchanged: it books and answers { bankTxnId, entryId }', () => {
  const w = world('cef-direct');
  const [line] = w.lines;
  const r = rest(asStudio(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'cef-d' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.bankTxnId, line.id);
  assert.equal(typeof r.entryId, 'string');
  assert.equal(pendingRows(w).length, 0, 'nothing drafted');
  assert.equal(entriesOn(w, line.id), 1);
});

// --- The one write: a line someone else decides closes the wrapper Vorschlag ----------------------------------

test('a person books the line with edits instead: the wrapper Vorschlag closes "Zeile entschieden"; an undo gives it back', () => {
  const w = world('edit');
  const [line] = w.lines;
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'ed-1' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  // What the Studio sends on an edited commit (`bookingWithEdits`): the person's own book_bank_line, a fresh key.
  const own = rest(asStudio(w.deps), 'book_bank_line', {
    workspaceId: w.ws, bankTxnId: line.id, target: { kind: 'accounts', legs: [{ accountId: w.accId('6570'), amountMinor: line.amt }] }, idempotencyKey: 'ed-own',
  });
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.deepEqual([actionRow(w, d.actionId).status, actionRow(w, d.actionId).reject_reason], ['rejected', 'Zeile entschieden']);
  assert.equal(listed(w, d.actionId, 'rejected')?.actionTool, 'create_entry_for_txn', 'a decided row lists as stored (its history names the call)');

  const journalBefore = journalCount(w);
  const again = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
  assert.equal(again.ok, false, `a closed Vorschlag runs nothing: ${JSON.stringify(again)}`);
  assert.equal(journalCount(w), journalBefore);

  const reopened = getAction('reopen_bank_line').run(asStudio(w.deps), { workspaceId: w.ws, bankTxnId: line.id, reason: 'doch anders', idempotencyKey: 'ed-reopen' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.deepEqual([actionRow(w, d.actionId).status, actionRow(w, d.actionId).reject_reason], ['pending', null], 'the undo restores the Vorschlag, as on develop it outlived the decision');
  assert.equal(decidedOn(w, line.id), 0);
  assert.equal(listed(w, d.actionId)?.actionTool, 'book_bank_line', 'and it reads as the bank-line decision again');

  const ap = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: d.actionId });
  assert.equal(ap.ok, true, JSON.stringify(ap));
  assert.equal(entriesOn(w, line.id), 1, 'approving the revived Vorschlag runs the wrapper: the line is booked once');
});

test('paper critic v3 #2: a line whose Vorschlag the batch cannot approve is never bulk-bookable', () => {
  const w = world('bulk');
  const [line] = w.lines;
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'bk-1' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  const inbox = rest(asStudio(w.deps), 'list_bank_inbox', { workspaceId: w.ws });
  const row = (inbox.lines ?? inbox.items ?? []).find((l) => l.bankTxnId === line.id);
  assert.ok(row !== undefined, JSON.stringify(Object.keys(inbox)));
  assert.notEqual(row.bulkBookable, true, 'approve_drafted_actions refuses create_entry_for_txn not_batchable');
});

test('the agent at auto booking the line itself closes its own older wrapper Vorschlag of that line', () => {
  const w = world('auto');
  const line = w.lines[2];
  const d = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6500'), idempotencyKey: 'au-1' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  const dial = getAction('set_agent_dial').run(asStudio(w.deps), { workspaceId: w.ws, capability: d.dialCapability, level: 'auto', idempotencyKey: 'au-dial' });
  assert.equal(dial.ok, true, JSON.stringify(dial));
  const ran = rest(asAgent(w.deps), 'create_entry_for_txn', { workspaceId: w.ws, bankTxnId: line.id, contraAccountId: w.accId('6570'), idempotencyKey: 'au-2' });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(entriesOn(w, line.id), 1);
  assert.equal(actionRow(w, d.actionId).status, 'rejected', 'the older Vorschlag of the decided line is closed');
});
