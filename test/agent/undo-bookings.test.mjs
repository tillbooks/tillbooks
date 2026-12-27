// @ts-nocheck
/**
 * Picks u3 and u4 (23.12.2026): `undo_bookings` and `agent_booked`, measured on rows.
 *
 * Written for a NON-AUTHOR critic to read. The invariants held here:
 *  - append-only: taking back never changes or deletes a posted row, it adds the reversal; each account ends where it began;
 *  - once: a second call, on either door, writes no entry and no Vorschlag;
 *  - exactly the act: an approval is undone only while its line carries the decision it made; a line that was only MATCHED
 *    with an entry keeps its match and the entry stands;
 *  - per item, never all or nothing, and one item's refusal leaves nothing half done;
 *  - the caller's own rights: the agent under an asking dial proposes, a closed month refuses, the setting `off` refuses;
 *  - §H-TENANT: another company's ids read as not_found, and its bookings are in no answer;
 *  - no verb books again by reversing a reversal (what hung on the booking would not come back with it);
 *  - `agent_booked` names only what nobody said yes to, and signs an amount only by the money that moved.
 *
 * All data is synthetic (the seeded KMU chart, invented suppliers).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace, manualPost } from '../api/support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const mcp = (deps, name, input) => JSON.parse(callTool(deps, name, input).content[0].text);
const studio = (w, name, input) => rest({ ...w.deps, actor: 'studio' }, name, { workspaceId: w.ws, ...input });
const agent = (w, name, input) => rest({ ...w.deps, actor: 'agent' }, name, { workspaceId: w.ws, ...input });
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

let n = 0;
function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId, accId, seed };
}
const secondCompany = (w) => {
  const { workspaceId, accId } = mintWorkspace(w.deps, 'Andere AG', `${w.seed}-ws2`);
  return { deps: w.deps, ws: workspaceId, accId, seed: `${w.seed}2` };
};
const setting = (w, key, value) => must(studio(w, 'settings_set', { key, value, reason: 'Test', idempotencyKey: `s-${(n += 1)}` }));
const agentBooks = (w) => {
  for (const capability of ['post', 'cancel']) must(studio(w, 'set_agent_dial', { capability, level: 'auto', idempotencyKey: `dial-${(n += 1)}` }));
};

const entryRows = (w) => w.deps.store.db.prepare("SELECT * FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY rowid").all(w.ws);
const pending = (w) => w.deps.store.db.prepare("SELECT * FROM agent_action WHERE workspace_id = ? AND status = 'pending' ORDER BY rowid").all(w.ws);
const actionRow = (w, id) => w.deps.store.db.prepare('SELECT * FROM agent_action WHERE id = ?').get(id);
const digestOf = (rows) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const linesOf = (w) =>
  w.deps.store.db.prepare('SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.rowid').all(w.ws);
/** Every account's balance over the posted entries, zeros left out. */
const balances = (w) =>
  w.deps.store.db
    .prepare(
      `SELECT a.number, SUM(l.base_debit_minor) - SUM(l.base_credit_minor) AS b FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' GROUP BY a.number HAVING b <> 0 ORDER BY a.number`,
    )
    .all(w.ws)
    .map((r) => [r.number, r.b]);

/** Open debit lines on one Bankkonto from one CSV statement, a day apart. */
function openLines(w, amounts) {
  const bank = must(studio(w, 'create_bank_account', { name: 'Musterbank Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: w.accId('1020'), idempotencyKey: `${w.seed}-bank` }));
  const rows = amounts.map((a, i) => `0${i + 2}.03.2026;Lieferant ${i + 1};-${(a / 100).toFixed(2)}`).join('\n');
  must(
    studio(w, 'import_bank_statement', {
      bankAccountId: bank.bankAccountId,
      content: `Datum;Text;Betrag\n${rows}\n`,
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: `${w.seed}-csv`,
    }),
  );
  return w.deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? ORDER BY booking_date').all(w.ws).map((r) => r.id);
}
const target = (minor, accountId) => ({ kind: 'accounts', legs: [{ accountId, amountMinor: minor }] });
const book = (w, as, line, minor, number = '6500') => as(w, 'book_bank_line', { bankTxnId: line, target: target(minor, w.accId(number)), idempotencyKey: `${w.seed}-b-${(n += 1)}` });
const lineState = (w, line) => must(studio(w, 'list_bank_inbox', { bankTxnId: line, status: 'all' })).lines[0].state;
/** The agent proposes each line, a person approves them together. */
function approvedGroup(w, amounts) {
  const lines = openLines(w, amounts);
  const ids = lines.map((line, i) => {
    const d = book(w, agent, line, amounts[i]);
    assert.equal(d.drafted, true, JSON.stringify(d));
    return d.actionId;
  });
  const r = must(studio(w, 'approve_drafted_actions', { ids }));
  assert.equal(r.okCount, ids.length, JSON.stringify(r));
  return { lines, ids };
}

test('a group approval goes back by reversal, every account ends where it began, and the same proposals wait again', () => {
  const w = world('grp');
  const { lines, ids } = approvedGroup(w, [2500, 1200]);
  const before = entryRows(w);
  const beforeLines = linesOf(w);
  assert.equal(before.length, 2);

  const r = must(studio(w, 'undo_bookings', { actionIds: ids, reason: 'zu schnell freigegeben' }));
  assert.deepEqual([r.count, r.okCount, r.refusedCount], [2, 2, 0]);
  const after = entryRows(w);
  assert.equal(after.length, 4);
  assert.equal(digestOf(after.slice(0, 2)), digestOf(before), 'the booked rows are untouched');
  assert.equal(digestOf(linesOf(w).slice(0, beforeLines.length)), digestOf(beforeLines));
  assert.deepEqual(after.slice(2).map((e) => e.reverses_entry_id).sort(), before.map((e) => e.id).sort());
  assert.deepEqual(balances(w), []);
  for (const line of lines) assert.notEqual(lineState(w, line), 'booked');

  const waiting = pending(w);
  assert.deepEqual(waiting.map((p) => p.id), r.items.map((i) => i.result.refiledActionId));
  for (const [i, p] of waiting.entries()) {
    const was = actionRow(w, ids[i]);
    assert.equal(was.status, 'executed', 'the approval stays on record');
    assert.deepEqual([p.actor, p.action_tool, p.dial_capability, p.needs_json], [was.actor, was.action_tool, was.dial_capability, was.needs_json]);
    const { idempotencyKey: newKey, ...now } = JSON.parse(p.payload_json);
    const { idempotencyKey: oldKey, ...then } = JSON.parse(was.payload_json);
    assert.deepEqual(now, then);
    assert.notEqual(newKey, oldKey);
  }

  // Approving them again books them again, once: the spent key does not answer for the new act.
  const again = must(studio(w, 'approve_drafted_actions', { ids: waiting.map((p) => p.id) }));
  assert.equal(again.okCount, 2, JSON.stringify(again));
  assert.equal(entryRows(w).length, 6);
  assert.deepEqual(balances(w), [['1020', -3700], ['6500', 3700]]);
});

test('taking back twice writes nothing the second time, on both doors and with an id named twice', () => {
  const w = world('twc');
  const { ids } = approvedGroup(w, [2500]);
  const first = must(studio(w, 'undo_bookings', { actionIds: [ids[0], ids[0]] }));
  assert.equal(first.items[1].refusal.error, 'duplicate_in_batch');
  const rows = digestOf([entryRows(w), pending(w)]);
  const second = mcp({ ...w.deps, actor: 'studio' }, 'undo_bookings', { workspaceId: w.ws, actionIds: ids });
  assert.equal(second.items[0].result.alreadyUndone, true, JSON.stringify(second));
  assert.equal(second.items[0].result.refiledActionId, first.items[0].result.refiledActionId);
  assert.equal(digestOf([entryRows(w), pending(w)]), rows);
});

test('an approval is not undone once its line was decided again', () => {
  const w = world('redo');
  const { lines, ids } = approvedGroup(w, [2500]);
  must(studio(w, 'reopen_bank_line', { bankTxnId: lines[0], idempotencyKey: 'redo-open' }));
  must(book(w, studio, lines[0], 2500, '6570'));
  const rows = digestOf([entryRows(w), pending(w)]);
  const r = must(studio(w, 'undo_bookings', { actionIds: ids }));
  assert.equal(r.items[0].refusal.error, 'line_not_open', JSON.stringify(r));
  assert.equal(digestOf([entryRows(w), pending(w)]), rows);
  assert.deepEqual(balances(w), [['1020', -2500], ['6570', 2500]]);
});

test('an approval whose line a person already reopened answers as undone and files nothing', () => {
  const w = world('opn');
  const { lines, ids } = approvedGroup(w, [2500]);
  must(studio(w, 'reopen_bank_line', { bankTxnId: lines[0], idempotencyKey: 'opn-open' }));
  const rows = digestOf([entryRows(w), pending(w)]);
  const r = must(studio(w, 'undo_bookings', { actionIds: ids }));
  assert.equal(r.items[0].result.alreadyUndone, true);
  assert.equal(digestOf([entryRows(w), pending(w)]), rows);
});

test('a closed month refuses its item whole, and the others still go', () => {
  const w = world('lck');
  const { lines, ids } = approvedGroup(w, [2500]);
  const free = must(studio(w, 'post_entry', { ...manualPost(w.accId, 'lck-apr', 900), date: '2026-04-02' }));
  must(studio(w, 'lock_period', { period: '2026-03', kind: 'hard', idempotencyKey: 'lck-1' }));
  const rows = digestOf([entryRows(w), pending(w)]);
  const r = must(studio(w, 'undo_bookings', { actionIds: ids }));
  assert.equal(r.items[0].ok, false, JSON.stringify(r));
  assert.equal(digestOf([entryRows(w), pending(w)]), rows, 'no half undo');
  const march = entryRows(w)[0].id;
  const both = must(studio(w, 'undo_bookings', { entryIds: [march, free.entryId] }));
  assert.deepEqual(both.items.map((i) => i.ok), [false, true], JSON.stringify(both));
  assert.equal(lineState(w, lines[0]), 'booked');
});

test('attention.batch_undo off refuses an approval before any row, and leaves the single reversals', () => {
  const w = world('off');
  const { ids } = approvedGroup(w, [2500]);
  setting(w, 'attention.batch_undo', 'off');
  const r = studio(w, 'undo_bookings', { actionIds: ids });
  assert.equal(r.error, 'batch_undo_off');
  assert.equal(entryRows(w).length, 1);
  assert.equal(must(studio(w, 'undo_bookings', { entryIds: [entryRows(w)[0].id] })).okCount, 1);
});

test('an entry goes back by the verb that owns it: a manual one, a bank line; a matched line keeps its match', () => {
  const w = world('own');
  const [one, two] = openLines(w, [2500, 1200]);
  must(book(w, studio, one, 2500));
  const manual = must(studio(w, 'post_entry', manualPost(w.accId, 'own-m', 700)));
  // Posted by hand first, then the bank line was matched with it.
  const byHand = must(studio(w, 'post_entry', { date: '2026-03-03', source: 'manual', idempotencyKey: 'own-h', lines: [{ account: '6570', debit: 1200 }, { account: '1020', credit: 1200 }] }));
  const matched = studio(w, 'book_bank_line', { bankTxnId: two, target: { kind: 'existing_entry', entryId: byHand.entryId }, idempotencyKey: 'own-t' });
  must(matched);
  const count = entryRows(w).length;
  const [booked] = entryRows(w);
  const r = must(studio(w, 'undo_bookings', { entryIds: [booked.id, manual.entryId, byHand.entryId, 'je_nope'] }));
  assert.deepEqual(r.items.map((i) => i.ok), [true, true, false, false], JSON.stringify(r));
  assert.equal(r.items[0].result.bankTxnId, one);
  assert.equal(r.items[2].refusal.error, 'not_undoable');
  assert.equal(r.items[2].refusal.reason, 'matched_line');
  assert.equal(r.items[3].refusal.error, 'not_found');
  assert.equal(entryRows(w).length, count + 2);
  const live = w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL').get(w.ws, two).n;
  assert.equal(live, 1, 'the match stands');
  assert.deepEqual(balances(w), [['1020', -1200], ['6570', 1200]]);
});

test('the agent under an asking dial proposes each reversal, and nothing moves', () => {
  const w = world('dial');
  const manual = must(studio(w, 'post_entry', manualPost(w.accId, 'dial-m', 700)));
  const r = must(agent(w, 'undo_bookings', { entryIds: [manual.entryId] }));
  assert.equal(r.draftedCount, 1, JSON.stringify(r));
  assert.deepEqual(r.items[0].result.reversedEntryIds, []);
  assert.equal(entryRows(w).length, 1);
  assert.deepEqual(pending(w).map((p) => p.action_tool), ['reverse_entry']);
  // Asked again, the proposal that waits is the answer: no second one.
  assert.equal(must(agent(w, 'undo_bookings', { entryIds: [manual.entryId] })).draftedCount, 1);
  assert.equal(pending(w).length, 1);
});

test('a key spent on reverse_entry beforehand is never answered as taken back', () => {
  const w = world('squat');
  agentBooks(w);
  const mine = must(studio(w, 'post_entry', manualPost(w.accId, 'squat-1', 700)));
  const decoy = must(studio(w, 'post_entry', manualPost(w.accId, 'squat-2', 900)));
  // Every key a caller could build from what it can read.
  for (const key of [`undo_bookings:${mine.entryId}`]) agent(w, 'reverse_entry', { entryId: decoy.entryId, idempotencyKey: key });
  const r = must(studio(w, 'undo_bookings', { entryIds: [mine.entryId] }));
  assert.equal(r.okCount, 1, JSON.stringify(r));
  const back = w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted'").get(w.ws, mine.entryId);
  assert.equal(back.n, 1);
});

test('another company\'s ids are not found, and its bookings are in no answer', () => {
  const w = world('ten');
  const other = secondCompany(w);
  const { ids } = approvedGroup(w, [2500]);
  agentBooks(w);
  must(agent(w, 'post_entry', manualPost(w.accId, 'ten-a', 700)));
  const rows = digestOf(entryRows(w));
  const byAction = must(studio(other, 'undo_bookings', { actionIds: ids }));
  const byEntry = must(studio(other, 'undo_bookings', { entryIds: entryRows(w).map((e) => e.id) }));
  for (const item of [...byAction.items, ...byEntry.items]) assert.equal(item.refusal.error, 'not_found');
  assert.equal(digestOf(entryRows(w)), rows);
  assert.equal(must(studio(other, 'agent_booked', { since: '2020-01-01' })).count, 0);
  assert.equal(must(studio(w, 'agent_booked', { since: '2020-01-01' })).count, 1);
});

test('the input is one list of ids, never both and never none', () => {
  const w = world('inp');
  for (const input of [{}, { entryIds: ['a'], actionIds: ['b'] }, { entryIds: [] }, { entryIds: 'a' }]) assert.equal(studio(w, 'undo_bookings', input).error, 'invalid_input', JSON.stringify(input));
  assert.equal(studio(w, 'agent_booked', { since: 'gestern' }).error, 'invalid_input');
});

test('agent_booked names what the agent booked without a yes: not a person\'s, not an approved one, not one taken back', () => {
  const w = world('bkd');
  approvedGroup(w, [2500]);
  must(studio(w, 'post_entry', manualPost(w.accId, 'bkd-person', 300)));
  const since = '2020-01-01';
  assert.equal(must(studio(w, 'agent_booked', { since })).count, 0, 'an approval is a yes');
  agentBooks(w);
  const paid = must(agent(w, 'post_entry', manualPost(w.accId, 'bkd-1', 700)));
  const noMoney = must(agent(w, 'post_entry', { date: '2026-03-04', source: 'manual', idempotencyKey: 'bkd-2', lines: [{ account: '6500', debit: 400 }, { account: '6570', credit: 400 }] }));
  const r = must(studio(w, 'agent_booked', { since }));
  assert.deepEqual([r.count, r.volumeMinor, r.direction, r.complete], [2, 1100, null, true]);
  const by = new Map(r.bookings.map((b) => [b.entryIds[0], b]));
  assert.deepEqual([by.get(paid.entryId).amountMinor, by.get(paid.entryId).moved], [-700, 'out']);
  assert.deepEqual([by.get(noMoney.entryId).amountMinor, by.get(noMoney.entryId).moved], [400, null]);
  assert.deepEqual(by.get(paid.entryId).accounts.map((a) => a.number), ['6500']);

  must(studio(w, 'undo_bookings', { entryIds: [noMoney.entryId] }));
  const left = must(studio(w, 'agent_booked', { since }));
  assert.deepEqual([left.count, left.volumeMinor, left.direction], [1, 700, 'out']);
  // The agent taking its own booking back leaves neither the booking nor its reversal.
  must(agent(w, 'undo_bookings', { entryIds: [paid.entryId] }));
  assert.equal(must(studio(w, 'agent_booked', { since })).count, 0);
  assert.equal(must(studio(w, 'agent_booked', { since: '2999-01-01' })).count, 0);
});

test('agent_booked asks for a look only from what the book holds, and In Ordnung ends it', () => {
  const w = world('look');
  agentBooks(w);
  const e = must(agent(w, 'post_entry', manualPost(w.accId, 'look-1', 700)));
  const read = () => must(studio(w, 'agent_booked', { since: '2020-01-01' }));
  assert.deepEqual(read().bookings[0].look, [{ code: 'no_receipt' }]);
  must(studio(w, 'flag_entry', { entryId: e.entryId, reason: 'Welches Projekt?', idempotencyKey: 'look-f' }));
  assert.deepEqual(read().bookings[0].look, [{ code: 'flagged', text: 'Welches Projekt?' }, { code: 'no_receipt' }]);
  must(studio(w, 'approve_entry', { entryId: e.entryId, idempotencyKey: 'look-a' }));
  const after = read();
  assert.deepEqual([after.count, after.lookCount, after.bookings[0].look.length], [1, 0, 0]);
});

test('one released on the owner\'s word is a yes, one the agent released under the standing grant is not', () => {
  const w = world('wrd');
  const [a, b] = openLines(w, [2500, 1200]);
  const one = book(w, agent, a, 2500);
  const two = book(w, agent, b, 1200);
  setting(w, 'agent.approve_on_owner_word', 'on');
  must(agent(w, 'approve_drafted_action', { actionId: one.actionId, ownerWord: { quote: 'Ja, buche das.', saidAt: '2026-07-16T00:00:00Z' } }));
  setting(w, 'agent.decide_proposals', 'decide');
  must(agent(w, 'approve_drafted_action', { actionId: two.actionId }));
  const r = must(studio(w, 'agent_booked', { since: '2020-01-01' }));
  assert.deepEqual([r.count, r.bookings[0]?.amountMinor, r.bookings[0]?.wayBack], [1, -1200, 'reopen_bank_line'], JSON.stringify(r));
});

test('undo_bookings follows the whole chain: a booking standing again by hand goes back once more, and once', () => {
  const w = world('rbm');
  const e = must(studio(w, 'post_entry', manualPost(w.accId, 'rbm-1', 700)));
  const stood = balances(w);
  const undo = () => must(studio(w, 'undo_bookings', { entryIds: [e.entryId] })).items[0].result;
  undo();
  assert.deepEqual(balances(w), []);
  const reversal = entryRows(w)[1];
  must(studio(w, 'reverse_entry', { entryId: reversal.id, idempotencyKey: 'rbm-hand' }));
  assert.deepEqual(balances(w), stood);
  assert.equal(undo().alreadyUndone, false);
  assert.equal(undo().alreadyUndone, true);
  assert.deepEqual(balances(w), []);
  assert.equal(entryRows(w).length, 4);
});

const fxLegs = (w, account) => ({
  kind: 'accounts',
  legs: [
    { accountId: w.accId(account), amountMinor: 9237, fx: { currency: 'USD', amountMinor: 10000 } },
    { accountId: w.accId('6900'), amountMinor: 185 },
  ],
  acknowledgeFx: true,
});
const bookTo = (w, who, line, target) => must(who(w, 'book_bank_line', { bankTxnId: line, target, idempotencyKey: `to-${(n += 1)}` }));
test('a foreign card line is one booking and goes back whole from either entry', () => {
  const w = world('rfx');
  agentBooks(w);
  const [line] = openLines(w, [9422]);
  const first = bookTo(w, agent, line, fxLegs(w, '6500'));
  assert.equal(first.entryIds.length, 2);
  const seen = must(studio(w, 'agent_booked', { since: '2020-01-01' }));
  assert.deepEqual([seen.count, seen.volumeMinor, seen.direction, seen.lookCount], [1, 9422, 'out', 1]);
  assert.deepEqual([...seen.bookings[0].entryIds].sort(), [...first.entryIds].sort());
  assert.equal(seen.bookings[0].wayBack, 'reopen_bank_line');
  for (const pick of [0, 1]) {
    const made = pick === 0 ? first : bookTo(w, agent, line, fxLegs(w, '6500'));
    const back = must(studio(w, 'undo_bookings', { entryIds: [made.entryIds[pick]] })).items[0].result;
    assert.ok(back.reversedEntryIds.includes(made.entryIds[pick]));
    assert.deepEqual(balances(w), []);
  }
});

test('who may not read the bank gets the booking without its name and without its line', () => {
  const w = world('rname');
  agentBooks(w);
  const account = must(studio(w, 'create_bank_account', { name: 'Musterbank Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: w.accId('1020'), idempotencyKey: 'rname-bank' }));
  must(
    studio(w, 'import_bank_statement', {
      bankAccountId: account.bankAccountId,
      content: 'Datum;Text;Name;Betrag\n02.03.2026;Zahlung;Erika Beispiel;-25.00\n',
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag', counterparty: 'Name' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: 'rname-csv',
    }),
  );
  const line = w.deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ?').get(w.ws).id;
  must(book(w, agent, line, 2500));
  const own = must(studio(w, 'agent_booked', { since: '2020-01-01' })).bookings[0];
  assert.equal(own.bankTxnId, line);
  assert.equal(own.party, 'Erika Beispiel');
  const role = must(studio(w, 'define_role', { name: 'Nur Bücher', capabilities: ['read_books'], idempotencyKey: 'rname-role' }));
  const invite = must(studio(w, 'invite_member', { email: 'leser@example.ch', role: role.roleId, idempotencyKey: 'rname-inv' }));
  const reader = (name, input) => {
    const seat = resolveServedActor(w.deps.store, 'leser@example.ch');
    return rest({ ...w.deps, actor: seat.actor, subject: seat.subject, identitySource: seat.identitySource }, name, name === 'accept_invite' ? input : { workspaceId: w.ws, ...input });
  };
  must(reader('accept_invite', { token: invite.token }));
  assert.equal(reader('list_bank_inbox', {}).error, 'permission_denied');
  const seen = must(reader('agent_booked', { since: '2020-01-01' })).bookings[0];
  assert.deepEqual([seen.bankTxnId, seen.party, seen.amountMinor], [null, null, own.amountMinor]);
});

test('[INVARIANT] a reversal is never taken back here: the row gives it no way back and the verb refuses it', () => {
  const w = world('rrev');
  agentBooks(w);
  const mine = must(agent(w, 'post_entry', manualPost(w.accId, 'rrev-agent', 700)));
  const theirs = must(studio(w, 'post_entry', manualPost(w.accId, 'rrev-person', 300)));
  must(agent(w, 'undo_bookings', { entryIds: [mine.entryId, theirs.entryId] }));
  assert.deepEqual(balances(w), []);
  // Booked by a person: the agent's reversal is its act and is listed, without a way back.
  const listed = must(studio(w, 'agent_booked', { since: '2020-01-01' })).bookings;
  const back = entryRows(w).filter((e) => e.reverses_entry_id !== null);
  assert.deepEqual(listed.map((b) => [b.entryIds, b.wayBack]), [[[back.find((e) => e.reverses_entry_id === theirs.entryId).id], null]]);
  const rows = digestOf(entryRows(w));
  for (const e of back) {
    const item = must(studio(w, 'undo_bookings', { entryIds: [e.id] })).items[0];
    assert.deepEqual([item.refusal?.error, item.refusal?.reason, item.refusal?.reversesEntryId], ['not_undoable', 'is_reversal', e.reverses_entry_id], JSON.stringify(item));
  }
  assert.equal(digestOf(entryRows(w)), rows);
  assert.deepEqual(balances(w), []);
});

test('what another page booked is refused and names the verb that takes it back', () => {
  const w = world('rown');
  const vendor = must(studio(w, 'create_contact', { name: 'Beispiel Papeterie', partyRole: 'vendor', idempotencyKey: 'rown-v' }));
  const bill = must(
    studio(w, 'record_expense', {
      vendorId: vendor.contact.id,
      billDate: '2026-03-04',
      dueDate: '2026-04-03',
      lines: [{ text: 'Papier', accountId: w.accId('6500'), amountMinor: 1200, taxCode: 'none' }],
      idempotencyKey: 'rown-1',
    }),
  );
  const [entry] = entryRows(w);
  assert.ok(entry !== undefined, JSON.stringify(bill));
  const rows = digestOf(entryRows(w));
  const undo = must(studio(w, 'undo_bookings', { entryIds: [entry.id] })).items[0];
  assert.deepEqual([undo.refusal?.error, undo.refusal?.reason, undo.refusal?.wayBack], ['not_undoable', 'own_place', ['void_vendor_bill']], JSON.stringify(undo));
  assert.equal(digestOf(entryRows(w)), rows);
});

test('the agent asking twice about a bank line leaves one Vorschlag', () => {
  const w = world('rtwice');
  agentBooks(w);
  const [line] = openLines(w, [2500]);
  const e = must(book(w, agent, line, 2500));
  must(studio(w, 'set_agent_dial', { capability: 'post', level: 'ask', idempotencyKey: `dial-${(n += 1)}` }));
  for (let i = 0; i < 2; i += 1) assert.equal(must(agent(w, 'undo_bookings', { entryIds: [e.entryId] })).items[0].result.drafted, true);
  assert.deepEqual(pending(w).map((a) => a.action_tool), ['reopen_bank_line']);
  must(studio(w, 'approve_drafted_action', { actionId: pending(w)[0].id }));
  assert.deepEqual(balances(w), []);
});
