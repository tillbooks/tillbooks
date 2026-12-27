// @ts-check
/**
 * D213 (R10 of the MCP-first audit): `explain_permission` PREDICTS the governed dispatch without acting. Each
 * case below asks first, then makes the real call through `callTool` (the transport the MCP server runs), and
 * holds the prediction to what happened: `execute` ran (ok, not drafted), `draft` drafted a Vorschlag, `refuse`
 * answered ok:false. The ask itself writes nothing: no trace row, no Vorschlag.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace, manualPost } from './support.mjs';

const mcp = (deps, name, args) => JSON.parse(/** @type {any} */ (callTool(deps, name, args).content[0]).text);
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const count = (deps, table) => deps.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

/** Ask, then call, then hold the one to the other. */
function holds(deps, workspaceId, verb, input, expected) {
  const before = { trace: count(deps, 'agent_call'), drafts: count(deps, 'agent_action') };
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb, input });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.verdict, expected, `${verb}: predicted ${asked.verdict} (${asked.reason}), expected ${expected}`);
  // The ask is a read: the trace may record the explain call itself, never a draft.
  assert.equal(count(deps, 'agent_action'), before.drafts, `${verb}: the ask drafted nothing`);
  const real = mcp(deps, verb, { ...input, workspaceId });
  const happened = real.ok === false ? 'refuse' : real.drafted === true ? 'draft' : 'execute';
  assert.equal(happened, expected, `${verb}: the real call ${happened} (${JSON.stringify(real).slice(0, 300)})`);
  return asked;
}

test('the prediction is the dispatch: read, dial ask, governor, protected setting, a person\'s act, preferences', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  holds(deps, workspaceId, 'list_accounts', {}, 'execute');
  const post = holds(deps, workspaceId, 'post_entry', manualPost(accId, 'xp-1', 100), 'draft');
  assert.equal(post.dialCapability, 'post');
  assert.deepEqual(post.release, ['click']);
  assert.ok(post.fixes.some((f) => f.verb === 'set_agent_dial' && f.input.capability === 'post'), JSON.stringify(post.fixes));
  assert.ok(post.fixes.some((f) => f.setting === 'agent.approve_on_owner_word'), 'the owner word is a way to release it');
  const dial = holds(deps, workspaceId, 'set_agent_dial', { capability: 'post', level: 'auto', idempotencyKey: 'xp-dial' }, 'refuse');
  assert.equal(dial.reason, 'permission_denied');
  assert.ok(dial.capabilities.some((c) => c.capability === 'manage_agent_dial' && c.held === false));
  const grant = holds(deps, workspaceId, 'settings_set', { key: 'agent.decide_proposals', value: 'decide', reason: 'probe', idempotencyKey: 'xp-s' }, 'draft');
  assert.equal(grant.reason, 'person_only');
  holds(deps, workspaceId, 'set_settlement_source', { sourceId: 'x', feedUrl: 'https://example.invalid/feed', idempotencyKey: 'xp-src' }, 'refuse');
  const ownRow = holds(deps, workspaceId, 'prefs_set', { key: 'appearance.theme', value: 'dark' }, 'refuse');
  assert.ok(ownRow.fixes.some((f) => /forPerson/.test(f.what)));
  holds(deps, workspaceId, 'prefs_set', { key: 'appearance.theme', value: 'dark', forPerson: 'studio' }, 'execute');
  holds(deps, workspaceId, 'prefs_set', { key: 'payments.confirm_post', value: false, forPerson: 'studio' }, 'refuse');
  deps.store.close();
});

test('the prediction follows the owner\'s dial: post at auto executes, and a person executes what the agent drafts', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  assert.equal(mcp(asStudio(deps), 'set_agent_dial', { workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'xp-auto' }).ok, true);
  holds(deps, workspaceId, 'post_entry', manualPost(accId, 'xp-2', 100), 'execute');
  const person = mcp(asStudio(deps), 'explain_permission', { workspaceId, verb: 'post_entry', input: manualPost(accId, 'xp-3', 100) });
  assert.deepEqual([person.verdict, person.reason, person.seat.governed], ['execute', 'person', false]);
  deps.store.close();
});

test('an unknown verb or a malformed input is refused, and the verb is listed for every seat', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.equal(mcp(deps, 'explain_permission', { workspaceId, verb: 'post_entri' }).error, 'unknown_action');
  assert.equal(mcp(deps, 'explain_permission', { workspaceId, verb: 'post_entry', input: [1] }).error, 'invalid_input');
  assert.equal(getAction('explain_permission')?.kind, 'read');
  deps.store.close();
});

test('a non-member learns only that it is not one: no verdict, no dial, no member list (R10 review finding)', () => {
  const deps = asStudio(freshDeps());
  const { workspaceId } = mintWorkspace(deps);
  const invited = /** @type {any} */ (getAction('invite_member')).run(deps, { workspaceId, email: 'xp-member@muster.ch', role: 'bookkeeper', idempotencyKey: 'xp-invite' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  const stranger = { ...deps, actor: 'treuhand:fremd' };
  for (const [verb, input] of [
    ['prefs_set', { key: 'appearance.theme', value: 'dark' }],
    ['prefs_set', { key: 'appearance.theme', value: 'dark', forPerson: 'studio' }],
    ['prefs_reset', {}],
    ['post_entry', {}],
    ['list_accounts', {}],
  ]) {
    const asked = mcp(stranger, 'explain_permission', { workspaceId, verb, input });
    assert.equal(asked.ok, false, `${verb}: ${JSON.stringify(asked)}`);
    assert.equal(asked.error, 'permission_denied');
    assert.equal(asked.role, null);
    for (const leak of ['persons', 'verdict', 'dialCapability', 'refusal', 'capabilities']) {
      assert.equal(asked[leak], undefined, `${verb}: a stranger was handed ${leak}`);
    }
    assert.ok(!JSON.stringify(asked).includes('studio'), `${verb}: a member's actor id reached a stranger`);
  }
  deps.store.close();
});

test('a member asking about another person\'s preferences still gets the ordinary answer', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'prefs_set', input: { key: 'appearance.theme', value: 'dark' } });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.verdict, 'refuse');
  assert.equal(asked.refusal.reason, 'name_the_person');
  deps.store.close();
});

// --- the critic of 20.11.2026: each finding and each guard a mutation left untested ----------------------

import { handleRest } from '../../dist/api/rest.js';
import { EXPLAIN_ONE_CALL_SETTING, EXPLAIN_ONE_CALL_VERBS } from '../../dist/api/explain-permission.js';
import { ONE_CALL_SETTING, ONE_CALL_UNDER_GRANT_VERBS } from '../../dist/api/agent-gate.js';
import { AGENT_MAY_SET_PREFS } from '../../dist/core/customization/prefDefs/index.js';
import { fixtureDb } from '../support/access-fixture.mjs';

const runAs = (deps, actor, name, input) => /** @type {any} */ (getAction(name)).run({ ...deps, actor }, input);
const both = (deps, workspaceId, verb, input) => {
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb, input });
  const real = mcp(deps, verb, { ...input, workspaceId });
  return { asked, real, happened: real.ok === false ? 'refuse' : real.drafted === true ? 'draft' : 'execute' };
};

/** A: the owner `studio`, an agent-kind member `bot` and a pending invitee; B: the owner and `reto`. */
function provisioned() {
  const deps = asStudio(freshDeps());
  const a = mintWorkspace(deps, 'Alpen GmbH', 'xp-ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Berg AG', 'xp-ws-b').workspaceId;
  const invite = (ws, email, role, kind, key) => {
    const r = runAs(deps, 'studio', 'invite_member', { workspaceId: ws, email, role, ...(kind ? { kind } : {}), idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.token;
  };
  assert.equal(runAs(deps, 'bot', 'accept_invite', { token: invite(a, 'bot@x.example', 'agent', 'agent', 'xp-i1') }).ok, true);
  assert.equal(runAs(deps, 'reto', 'accept_invite', { token: invite(b, 'reto@x.example', 'bookkeeper', undefined, 'xp-i2') }).ok, true);
  invite(a, 'pending@x.example', 'bookkeeper', undefined, 'xp-i3');
  return { deps, a, b };
}

test('one-call constants mirrored in explain equal agent-gate\'s', () => {
  assert.equal(EXPLAIN_ONE_CALL_SETTING, ONE_CALL_SETTING);
  assert.deepEqual([...EXPLAIN_ONE_CALL_VERBS].sort(), [...ONE_CALL_UNDER_GRANT_VERBS].sort());
});

test('an agent may not hide menu pages: nav.menu_layout is the person\'s own (finding 1)', () => {
  assert.equal(AGENT_MAY_SET_PREFS.has('nav.menu_layout'), false);
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const r = both(deps, workspaceId, 'prefs_set', { key: 'nav.menu_layout', value: { hidden: ['attention', 'bank-inbox'] }, forPerson: 'studio' });
  assert.deepEqual([r.real.error, r.real.reason], ['pref_not_yours', 'person_only']);
  assert.equal(r.asked.verdict, 'refuse');
});

test('explain follows R5 for every prefs verb and seat (finding 2)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  for (const [d, verb, input, reason] of [
    [deps, 'prefs_reset', { key: 'payments.confirm_post', forPerson: 'studio' }, 'person_only'],
    [deps, 'prefs_reset', { area: 'payments', forPerson: 'studio' }, 'person_only'],
    [asStudio(deps), 'prefs_set', { key: 'appearance.theme', value: 'dark', forPerson: 'agent' }, 'another_person'],
    [deps, 'prefs_get', { key: 'appearance.theme', forPerson: 'nobody' }, 'not_a_person'],
    [deps, 'prefs_list', { forPerson: 'nobody' }, 'not_a_person'],
  ]) {
    const r = both(d, workspaceId, verb, input);
    assert.equal(r.real.reason, reason, `${verb}: ${JSON.stringify(r.real)}`);
    assert.equal(r.asked.verdict, 'refuse', `${verb} ${reason}: explain said ${r.asked.verdict} (${r.asked.reason})`);
    assert.equal(r.asked.refusal.reason, reason);
  }
  deps.store.close();
});

test('a bookAgain write is refused for the agent, a preference write included (M16)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const r = both(deps, workspaceId, 'prefs_set', { key: 'appearance.theme', value: 'dark', forPerson: 'studio', bookAgain: true });
  assert.equal(r.real.error, 'human_only');
  assert.deepEqual([r.asked.verdict, r.asked.reason, r.asked.field], ['refuse', 'human_only', 'bookAgain']);
  deps.store.close();
});

test('a human-only verb at dial ask is drafted, as the dispatch does (finding 5)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'confirm_statement_gap', input: {} });
  assert.equal(asked.verdict, 'draft', JSON.stringify(asked));
  deps.store.close();
});

test('the instance-wide dial reads the most restrictive workspace (M15)', () => {
  const deps = freshDeps();
  const a = mintWorkspace(deps, 'A', 'xp-ia').workspaceId;
  mintWorkspace(deps, 'B', 'xp-ib');
  const asked = mcp(deps, 'explain_permission', { workspaceId: a, verb: 'env_delete', input: { name: 'x', confirmed: true, idempotencyKey: 'xp-ed' } });
  const family = asked.dialCapability;
  assert.ok(family, JSON.stringify(asked));
  assert.equal(mcp(asStudio(deps), 'set_agent_dial', { workspaceId: a, capability: family, level: 'auto', idempotencyKey: 'xp-ia-auto' }).ok, true);
  const still = mcp(deps, 'explain_permission', { workspaceId: a, verb: 'env_delete', input: { name: 'x', confirmed: true, idempotencyKey: 'xp-ed' } });
  assert.equal(still.verdict, 'draft', 'B still asks, so the instance-wide verb waits');
  deps.store.close();
});

test('not_granted names only workspaces the agent belongs to, and every workspace of the person counts (M3b, finding 4)', () => {
  const { deps, a, b } = provisioned();
  assert.equal(runAs(deps, 'studio', 'settings_set', { workspaceId: b, key: 'agent.may_set_person_prefs', value: 'off', reason: 'x', idempotencyKey: 'xp-off-b' }).ok, true);
  const set = mcp({ ...deps, actor: 'bot' }, 'prefs_set', { workspaceId: a, key: 'appearance.theme', value: 'dark', forPerson: 'studio' });
  assert.equal(set.reason, 'not_granted', 'B is the owner\'s too, and B said off');
  assert.equal(set.workspaces, undefined, 'bot is no member of B: it learns neither B\'s id nor its setting');
  assert.ok(!JSON.stringify(set).includes(String(b)));
  deps.store.close();
});

test('the persons an agent may name are people: no governed seat, no pending invitee (M7, M11)', () => {
  const { deps, a, b } = provisioned();
  const named = mcp({ ...deps, actor: 'bot' }, 'prefs_set', { workspaceId: a, key: 'appearance.theme', value: 'dark' });
  assert.equal(named.reason, 'name_the_person');
  assert.ok(named.persons.includes('studio'));
  for (const seat of ['bot', 'agent']) assert.ok(!named.persons.includes(seat), `${seat} is a governed seat, not a person`);
  // A member row that is not accepted (an invitee has no actor yet; this clears reto's acceptance in B by hand)
  // admits nothing: refused like a stranger, on both doors.
  fixtureDb(deps.store).prepare("UPDATE workspace_member SET accepted_at = NULL WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'reto')").run(b);
  for (const res of [mcp({ ...deps, actor: 'reto' }, 'prefs_get', { workspaceId: b, key: 'appearance.theme' }), handleRest('prefs_get', { workspaceId: b, key: 'appearance.theme' }, { ...deps, actor: 'reto' }).body]) {
    assert.equal(res.error, 'permission_denied', JSON.stringify(res));
  }
  deps.store.close();
});

test('an area reset for a person leaves the person\'s own-only keys stored (M4c)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.equal(runAs(deps, 'studio', 'prefs_set', { workspaceId, key: 'nav.menu_scope', value: 'all' }).ok, true);
  assert.equal(runAs(deps, 'studio', 'prefs_set', { workspaceId, key: 'nav.rail', value: { mode: 'icons' } }).ok, true);
  const reset = mcp(deps, 'prefs_reset', { workspaceId, area: 'nav', forPerson: 'studio' });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.ok(reset.reset.includes('nav.rail'));
  assert.ok(!reset.reset.includes('nav.menu_scope'));
  assert.equal(runAs(deps, 'studio', 'prefs_get', { workspaceId, key: 'nav.menu_scope' }).pref.value, 'all');
  deps.store.close();
});

test('under the decide grant, ignore_bank_line runs in one call, and explain says so (finding 3, D196 item 8)', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', 'xp-bw');
  const studio = asStudio(deps);
  const bank = runAs(deps, 'studio', 'create_bank_account', { workspaceId, name: 'Testbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'xp-bank' });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const imported = runAs(deps, 'studio', 'import_bank_statement', {
    workspaceId, bankAccountId: bank.bankAccountId,
    content: 'Datum;Gegenpartei;Text;Betrag\n02.03.2026;Kaffee Beispiel;Kaffee;-8.50\n03.03.2026;Velo Muster;Velo;-120.00\n',
    mapping: { columns: { bookingDate: 'Datum', counterparty: 'Gegenpartei', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' }, idempotencyKey: 'xp-csv',
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const lines = deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? ORDER BY booking_date').all(workspaceId).map((/** @type {any} */ r) => r.id);
  const before = holds(deps, workspaceId, 'ignore_bank_line', { bankTxnId: lines[0], idempotencyKey: 'xp-ig-0' }, 'draft');
  assert.ok(before.fixes.some((f) => f.setting === 'agent.decide_proposals'));
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.decide_proposals', value: 'decide', reason: 'probe', idempotencyKey: 'xp-g' }).ok, true);
  // Two calls by setting: the grant still releases, but in a second call (critic r2, R3).
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.ignore_under_grant', value: 'two_calls', reason: 'probe', idempotencyKey: 'xp-two' }).ok, true);
  holds(deps, workspaceId, 'ignore_bank_line', { bankTxnId: lines[1], idempotencyKey: 'xp-ig-2' }, 'draft');
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.ignore_under_grant', value: 'one_call', reason: 'probe', idempotencyKey: 'xp-one' }).ok, true);
  // A key a Vorschlag already holds answers that Vorschlag, not a fresh one-call decision (critic r2, LOW).
  const held = mcp(deps, 'explain_permission', { workspaceId, verb: 'ignore_bank_line', input: { bankTxnId: lines[1], idempotencyKey: 'xp-ig-2' } });
  assert.equal(held.verdict, 'draft', JSON.stringify(held));
  const after = holds(deps, workspaceId, 'ignore_bank_line', { bankTxnId: lines[1], idempotencyKey: 'xp-ig-1' }, 'execute');
  assert.equal(after.reason, 'one_call_under_grant');
  deps.store.close();
});

test('under the decide grant, a seat whose role lacks manage_agent_dial still drafts (critic r2, R2)', () => {
  const { deps, a } = provisioned();
  const studio = asStudio(deps);
  const bankAcc = /** @type {any} */ (deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(a));
  const bank = runAs(deps, 'studio', 'create_bank_account', { workspaceId: a, name: 'Testbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: bankAcc.id, idempotencyKey: 'xp-bank-r2' });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  assert.equal(runAs(deps, 'studio', 'import_bank_statement', {
    workspaceId: a, bankAccountId: bank.bankAccountId,
    content: 'Datum;Gegenpartei;Text;Betrag\n02.03.2026;Kaffee Beispiel;Kaffee;-8.50\n',
    mapping: { columns: { bookingDate: 'Datum', counterparty: 'Gegenpartei', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' }, idempotencyKey: 'xp-csv-r2',
  }).ok, true);
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId: a, key: 'agent.decide_proposals', value: 'decide', reason: 'probe', idempotencyKey: 'xp-g-r2' }).ok, true);
  const line = /** @type {any} */ (deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ?').get(a)).id;
  // `bot` holds the agent role, which carries no manage_agent_dial: the grant cannot decide for it in one call.
  holds({ ...deps, actor: 'bot' }, a, 'ignore_bank_line', { bankTxnId: line, idempotencyKey: 'xp-ig-bot' }, 'draft');
  deps.store.close();
});

test('a decision verb under the owner\'s decide grant is predicted as the dispatch runs it (P8 finding)', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const drafted = mcp(deps, 'post_entry', { ...manualPost(accId, 'xp-dg', 100), workspaceId });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const before = mcp(deps, 'explain_permission', { workspaceId, verb: 'reject_drafted_action', input: { actionId: drafted.actionId } });
  assert.equal(before.verdict, 'refuse');
  assert.ok(before.fixes.some((f) => f.setting === 'agent.decide_proposals'), `the fix names the grant: ${JSON.stringify(before.fixes)}`);
  assert.equal(runAs(deps, 'studio', 'settings_set', { workspaceId, key: 'agent.decide_proposals', value: 'decide', reason: 'probe', idempotencyKey: 'xp-dg-on' }).ok, true);
  // Under the grant the seat may decide: the answer is per Vorschlag (P8 re-cut), and the call then rejects.
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'reject_drafted_action', input: { actionId: drafted.actionId } });
  assert.equal(asked.verdict, 'decide_per_vorschlag', JSON.stringify(asked));
  assert.equal(mcp(deps, 'reject_drafted_action', { workspaceId, actionId: drafted.actionId, idempotencyKey: 'xp-dg-rj' }).ok, true);
  deps.store.close();
});

test('P4a re-cut critic: the one-call ignore_bank_line meets the families setting, as the engine does', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', 'xp-1c');
  const studio = asStudio(deps);
  const bank = runAs(deps, 'studio', 'create_bank_account', { workspaceId, name: 'Testbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'xp-1c-bank' });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  assert.equal(runAs(deps, 'studio', 'import_bank_statement', {
    workspaceId, bankAccountId: bank.bankAccountId,
    content: 'Datum;Gegenpartei;Text;Betrag\n02.03.2026;Kaffee Beispiel;Kaffee;-8.50\n03.03.2026;Velo Muster;Velo;-120.00\n',
    mapping: { columns: { bookingDate: 'Datum', counterparty: 'Gegenpartei', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' }, idempotencyKey: 'xp-1c-csv',
  }).ok, true);
  const lines = deps.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? ORDER BY booking_date').all(workspaceId).map((/** @type {any} */ r) => r.id);
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.decide_proposals', value: 'decide', reason: 'probe', idempotencyKey: 'xp-1c-g' }).ok, true);
  // Families without bank: the one call does not decide, it drafts; explain says draft.
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.decide_proposals_families', value: 'settlement', reason: 'probe', idempotencyKey: 'xp-1c-f' }).ok, true);
  holds(deps, workspaceId, 'ignore_bank_line', { bankTxnId: lines[0], idempotencyKey: 'xp-1c-0' }, 'draft');
  // Back to bank: one call, executes.
  assert.equal(runAs(studio, 'studio', 'settings_set', { workspaceId, key: 'agent.decide_proposals_families', value: 'bank', reason: 'probe', idempotencyKey: 'xp-1c-f2' }).ok, true);
  holds(deps, workspaceId, 'ignore_bank_line', { bankTxnId: lines[1], idempotencyKey: 'xp-1c-1' }, 'execute');
  deps.store.close();
});

test('P4a re-cut critic M37: at dial auto the agent\'s own call to either settlement answer is predicted refuse', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.equal(mcp(asStudio(deps), 'set_agent_dial', { workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'xp-m37' }).ok, true);
  for (const verb of ['set_settlement_event_ignored', 'resolve_settlement_event']) {
    const asked = mcp(deps, 'explain_permission', { workspaceId, verb, input: { system: 'kurswerk', processor: 'stripe', eventId: 'ev_1', ignored: true } });
    assert.equal(asked.verdict, 'refuse', `${verb}: ${JSON.stringify(asked).slice(0, 200)}`);
  }
  deps.store.close();
});

// Security review (18.12.2026): a prediction never reads the filesystem. `restore_backup` names a caller-supplied
// path; explain_permission must not open it (no read oracle, no UNC lookup, no blocking read).
test('explain_permission on restore_backup reads nothing at a path outside the backup root, and predicts person_only for the agent', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'till-xp-fifo-'));
  try {
    // A FIFO where a manifest would be: any read of it blocks until a writer appears, so a prediction that read it
    // would hang this test past its timeout instead of answering.
    execFileSync('mkfifo', [join(dir, 'manifest.json')]);
    const deps = freshDeps();
    const { workspaceId } = mintWorkspace(deps);
    const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'restore_backup', input: { source: dir, newWorkspaceName: 'X AG', confirmed: true, idempotencyKey: 'xp-restore' } });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    assert.equal(asked.verdict, 'refuse');
    assert.equal(asked.reason, 'person_only');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
