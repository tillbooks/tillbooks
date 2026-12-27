// @ts-nocheck
/**
 * A second person for cancelling (owner, 26.12.2026): `approvals.cancel_bookings`, off by default. Switched on, one person alone
 * takes back nothing that is booked: the call becomes a request, and somebody else with the right carries it out by approving it.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CAPABILITY_IDS as ALL } from '../../dist/core/access/capabilities.js';
import { CANCEL_RIGHT } from '../../dist/core/access/cancelRight.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTS, book } from '../automation/cancel-acts-support.mjs';
import { call, defineRule } from '../automation/support.mjs';

const KEY = 'approvals.cancel_bookings';
const NEEDED = 'second_person_needed';

/** A member of the book `b`; the answer calls verbs as them. */
function member(b, email, capabilities = [...ALL]) {
  const { roleId } = b.must('define_role', { name: `Rolle ${email}`, capabilities });
  const inv = b.must('invite_member', { email, role: roleId });
  const deps = { ...b.deps, actor: email };
  assert.equal(call(deps, 'accept_invite', { token: inv.token, idempotencyKey: `acc-${email}` }).ok, true);
  return seat(b, email);
}
let n = 0;
const seat = (b, actor) => (verb, input = {}) => handleRest(verb, { workspaceId: b.workspaceId, idempotencyKey: `sp-${(n += 1)}`, ...input }, { ...b.deps, actor }).body;
/** A book with the setting on, Mira and Jonas in it, and something to take back. */
function twoPeople(verb = 'reverse_entry') {
  const b = book();
  const act = ACTS[verb](b);
  const [mira, jonas] = [member(b, 'mira@muster.example'), member(b, 'jonas@muster.example')];
  b.set(KEY, 'other_person');
  return { b, act, mira, jonas, waiting: () => b.count("SELECT COUNT(*) FROM agent_action WHERE workspace_id = ? AND status = 'pending'") };
}
const says = (r) => JSON.stringify(r).slice(0, 400);

test('off by default: one person cancels at once', () => {
  const b = book();
  const act = ACTS.reverse_entry(b);
  const mira = member(b, 'mira@muster.example');
  member(b, 'jonas@muster.example');
  assert.deepEqual([mira('reverse_entry', act.input).ok, act.undone()], [true, 1]);
});

for (const verb of Object.keys(ACTS)) {
  test(`${verb}: the call becomes a request, and the yes of another person carries it out once`, () => {
    const { act, mira, jonas, waiting } = twoPeople(verb);
    const asked = mira(verb, act.input);
    assert.deepEqual([asked.ok, asked.error, asked.requested, act.undone(), waiting()], [false, NEEDED, true, 0, 1], says(asked));
    const [row] = jonas('list_drafted_actions', { status: 'pending' }).actions;
    assert.deepEqual([row.actor, row.askedBy], ['mira@muster.example', { kind: 'member', name: 'mira@muster.example' }]);
    const own = mira('approve_drafted_action', { actionId: asked.actionId });
    assert.deepEqual([own.ok, act.undone()], [false, 0], says(own));
    const yes = jonas('approve_drafted_action', { actionId: asked.actionId });
    assert.deepEqual([yes.ok, act.undone(), waiting()], [true, 1, 0], says(yes));
    jonas('approve_drafted_action', { actionId: asked.actionId });
    assert.equal(act.undone(), 1);
  });
}

test('asked twice, one request waits; the same key after the yes answers what was done', () => {
  const { act, mira, jonas, waiting } = twoPeople();
  const first = mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' });
  assert.equal(mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' }).actionId, first.actionId);
  assert.equal(mira('reverse_entry', { ...act.input, idempotencyKey: 'k2' }).actionId, first.actionId);
  assert.equal(waiting(), 1);
  assert.equal(jonas('approve_drafted_action', { actionId: first.actionId }).ok, true);
  const late = mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' });
  assert.deepEqual([late.ok, act.undone()], [true, 1], says(late));
});

test('undo_bookings files one request per booking, asked twice it is the same one, and the yes takes it back', () => {
  const { b, act, mira, jonas, waiting } = twoPeople();
  const undo = () => mira('undo_bookings', { entryIds: [act.input.entryId] });
  const first = undo();
  assert.deepEqual([first.items[0].ok, first.items[0].result?.drafted, waiting(), act.undone()], [true, true, 1, 0], says(first));
  undo();
  assert.equal(waiting(), 1);
  const { id } = b.deps.store.db.prepare("SELECT id FROM agent_action WHERE workspace_id = ? AND status = 'pending'").get(b.workspaceId);
  assert.equal(jonas('approve_drafted_action', { actionId: id }).ok, true);
  assert.deepEqual([act.undone(), undo().items[0].result.alreadyUndone], [1, true]);
});

test('what cannot be cancelled is refused at once with its own reason, and no request waits', () => {
  const { b, act, mira, jonas, waiting } = twoPeople();
  const unknown = mira('reverse_entry', { entryId: 'entry_nope' });
  assert.deepEqual([unknown.error, waiting()], ['not_found', 0], says(unknown));
  const run = ACTS.asset_depreciation_run_reverse(b);
  const owned = b.count("SELECT id FROM journal_entry WHERE workspace_id = ? AND source <> 'manual' ORDER BY created_at DESC, id DESC LIMIT 1");
  assert.deepEqual([mira('reverse_entry', { entryId: owned }).error, run.undone(), waiting()], ['owned_by', 0, 0]);
  const { actionId } = mira('reverse_entry', act.input);
  jonas('approve_drafted_action', { actionId });
  const again = mira('reverse_entry', act.input);
  assert.deepEqual([again.error, waiting(), act.undone()], ['already_reversed', 0, 1], says(again));
  // An agent that cancels alone hears the act's own refusal too.
  b.must('set_agent_dial', { capability: 'post', level: 'auto' });
  b.must('set_agent_dial', { capability: 'cancel', level: 'auto' });
  assert.deepEqual([seat(b, 'agent')('reverse_entry', act.input).error, waiting()], ['already_reversed', 0]);
});

test('a trial leaves nothing behind, not even a spent key', () => {
  const { b, act, mira } = twoPeople();
  const rows = () => ['journal_entry', 'stock_movement', 'payment'].map((t) => b.count(`SELECT COUNT(*) FROM ${t} WHERE workspace_id = ?`));
  const before = rows();
  mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' });
  assert.deepEqual(rows(), before);
  b.set(KEY, 'off');
  assert.equal(mira('reverse_entry', { ...act.input, idempotencyKey: 'k3' }).ok, true);
  assert.equal(act.undone(), 1);
});

test('a request sets off no rule: what a rule does outside the book happens once, after the yes', () => {
  const root = mkdtempSync(join(tmpdir(), 'till-second-'));
  try {
    const b = book();
    b.deps.backupDir = root;
    const [first, second] = [ACTS.reverse_entry(b), ACTS.reverse_entry(b)];
    const [mira, jonas] = [member(b, 'mira@muster.example'), member(b, 'jonas@muster.example')];
    b.set(KEY, 'other_person');
    const path = () => b.deps.store.db.prepare('SELECT storage_ref AS path FROM backups WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').get(b.workspaceId)?.path;
    const { backupId } = b.must('create_backup');
    const file = path();
    // A second one, so the first is not the last way back.
    b.must('create_backup');
    assert.equal(existsSync(file), true);
    b.set('automation.cancel_posted', 'allow');
    defineRule(b.deps, b.workspaceId, { name: 'Weg', event: 'journal.reversed', tool: 'delete_backup', template: { backupId } }, 'rule');
    const asked = mira('reverse_entry', first.input);
    assert.deepEqual([asked.error, existsSync(file)], [NEEDED, true]);
    mira('undo_bookings', { entryIds: [second.input.entryId] });
    assert.equal(existsSync(file), true, 'nested in undo_bookings');
    const runs = () => b.count('SELECT COUNT(*) FROM automation_run WHERE workspace_id = ?');
    assert.equal(runs(), 0);
    assert.equal(jonas('approve_drafted_action', { actionId: asked.actionId }).ok, true);
    assert.deepEqual([runs(), existsSync(file)], [1, false]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('somebody who lacks the right the act itself asks for is no second person', () => {
  const b = book();
  const act = ACTS.reverse_entry(b);
  member(b, 'lena@muster.example', ALL.filter((c) => c !== 'post'));
  b.set(KEY, 'other_person');
  assert.equal(seat(b, 'studio')('reverse_entry', act.input).error, 'no_second_person');
});

test('a request to reopen a bank line takes back the booking it was made for, never a later one', () => {
  const { b, mira, jonas } = twoPeople();
  const lena = member(b, 'lena@muster.example');
  const { bankAccountId } = b.must('create_bank_account', { name: 'Konto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: b.accId('1020') });
  b.must('import_bank_statement', { bankAccountId, content: 'Datum;Text;Betrag\n04.03.2026;Testhandel AG;-50.00\n', mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' } });
  const bankTxnId = b.count('SELECT id FROM bank_txn WHERE workspace_id = ?');
  const to = (account) => b.must('book_bank_line', { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: b.accId(account), amountMinor: 5000 }] } });
  to('6500');
  const [old, taken] = [mira('reopen_bank_line', { bankTxnId }), lena('reopen_bank_line', { bankTxnId })];
  assert.equal(jonas('approve_drafted_action', { actionId: taken.actionId }).ok, true);
  to('6570');
  const live = () => b.count('SELECT entry_id FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? AND superseded_at IS NULL', bankTxnId);
  const stands = live();
  const late = jonas('approve_drafted_action', { actionId: old.actionId });
  assert.deepEqual([late.ok, late.error, live()], [false, 'vorschlag_stale', stands], says(late));
  // Asked anew it is a request for the booking that stands now.
  const anew = mira('reopen_bank_line', { bankTxnId });
  assert.notEqual(anew.actionId, old.actionId);
  assert.equal(jonas('approve_drafted_action', { actionId: anew.actionId }).ok, true);
  assert.equal(live(), undefined);
});

test('the same booking asked for by two people is two requests, never a yes', () => {
  const { act, mira, jonas, waiting } = twoPeople();
  mira('reverse_entry', act.input);
  const second = jonas('reverse_entry', act.input);
  assert.deepEqual([second.error, waiting(), act.undone()], [NEEDED, 2, 0], says(second));
});

test('the second person needs the right to cancel', () => {
  const { b, act, mira } = twoPeople();
  const lena = member(b, 'lena@muster.example', ALL.filter((c) => c !== CANCEL_RIGHT));
  const { actionId } = mira('reverse_entry', act.input);
  const r = lena('approve_drafted_action', { actionId });
  assert.deepEqual([r.ok, r.capability, act.undone()], [false, CANCEL_RIGHT, 0], says(r));
});

test('a rejected request takes nothing back, and says so under the same key', () => {
  const { act, mira, jonas } = twoPeople();
  const { actionId } = mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' });
  assert.equal(jonas('reject_drafted_action', { actionId, reason: 'stimmt so' }).ok, true);
  const again = mira('reverse_entry', { ...act.input, idempotencyKey: 'k1' });
  assert.deepEqual([again.ok, again.rejected, act.undone()], [false, true, 0], says(again));
});

test('a token asks for its person, and that person never approves it', () => {
  const { b, act, mira, jonas } = twoPeople();
  const token = mira('mint_api_token', { label: 'Skript', expiresInDays: 30 });
  if (token.ok !== true) assert.fail(says(token));
  const { actor } = token;
  const asked = seat(b, actor)('reverse_entry', act.input);
  assert.deepEqual([typeof asked.actionId, act.undone()], ['string', 0], says(asked));
  assert.equal(mira('approve_drafted_action', { actionId: asked.actionId }).ok, false);
  assert.equal(act.undone(), 0);
  assert.equal(jonas('approve_drafted_action', { actionId: asked.actionId }).ok, true);
  assert.equal(act.undone(), 1);
});

for (const level of ['ask', 'auto']) {
  test(`what an agent proposes at the level ${level} needs two people`, () => {
    const { b, act, mira, jonas } = twoPeople();
    b.must('set_agent_dial', { capability: 'post', level });
    b.must('set_agent_dial', { capability: 'cancel', level });
    const drafted = seat(b, 'agent')('reverse_entry', act.input);
    assert.deepEqual([drafted.drafted, act.undone()], [true, 0], says(drafted));
    const first = mira('approve_drafted_action', { actionId: drafted.actionId });
    assert.deepEqual([first.ok, first.error, act.undone()], [false, NEEDED, 0], says(first));
    const twice = mira('approve_drafted_action', { actionId: drafted.actionId });
    assert.deepEqual([twice.ok, act.undone()], [false, 0], says(twice));
    const second = jonas('approve_drafted_action', { actionId: drafted.actionId });
    assert.deepEqual([second.ok, act.undone()], [true, 1], says(second));
  });
}

for (const mode of ['propose', 'allow']) {
  test(`a rule under ${mode} only proposes, and its proposal needs two people`, () => {
    const { b, act, mira, jonas } = twoPeople();
    b.set('automation.cancel_posted', mode);
    defineRule(b.deps, b.workspaceId, { name: 'Zurück', event: 'contact.created', tool: 'reverse_entry', template: act.input }, 'rule');
    b.must('create_contact', { partyRole: 'customer', name: 'Anstoss AG' });
    b.must('run_due_automations', {});
    const row = b.deps.store.db.prepare("SELECT id FROM agent_action WHERE workspace_id = ? AND action_tool = 'reverse_entry' AND status = 'pending'").get(b.workspaceId);
    assert.ok(row !== undefined, JSON.stringify(b.deps.store.db.prepare('SELECT status, error_code FROM automation_run').all()));
    assert.equal(act.undone(), 0);
    const answers = [mira, jonas].map((who) => who('approve_drafted_action', { actionId: row.id }));
    assert.deepEqual([answers[0].ok, answers[1].ok, act.undone()], [false, true, 1], says(answers));
  });
}

test('nobody else could say yes: the refusal says so and no request waits', () => {
  const b = book();
  const act = ACTS.reverse_entry(b);
  b.set(KEY, 'other_person');
  const alone = seat(b, 'studio')('reverse_entry', act.input);
  assert.deepEqual([alone.ok, alone.error, act.undone()], [false, 'no_second_person', 0], says(alone));
  assert.equal(b.count('SELECT COUNT(*) FROM agent_action WHERE workspace_id = ?'), 0);
  // Somebody without the right to decide proposals, or whose membership is over, is nobody else.
  member(b, 'lena@muster.example', ALL.filter((c) => c !== 'manage_agent_dial'));
  const still = seat(b, 'studio')('reverse_entry', act.input);
  assert.equal(still.error, 'no_second_person', says(still));
  b.set(KEY, 'off');
  assert.deepEqual([seat(b, 'studio')('reverse_entry', act.input).ok, act.undone()], [true, 1]);
});

test('switched off again, the request that waits is carried out by one yes', () => {
  const { b, act, mira, jonas } = twoPeople();
  const { actionId } = mira('reverse_entry', act.input);
  b.set(KEY, 'off');
  assert.equal(jonas('approve_drafted_action', { actionId }).ok, true);
  assert.equal(act.undone(), 1);
});

test('an agent cannot switch it, and drafts nobody booked are dropped by one person', () => {
  const { b, mira } = twoPeople();
  seat(b, 'agent')('settings_set', { key: KEY, value: 'off', reason: 'Testfall' });
  assert.equal(mira('settings_get', { key: KEY }).value ?? 'other_person', 'other_person');
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
  const { vendorBillId } = b.must('create_vendor_bill', { vendorId, billDate: '2026-03-05', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: b.accId('6500') });
  assert.equal(mira('void_vendor_bill', { vendorBillId }).ok, true);
});
