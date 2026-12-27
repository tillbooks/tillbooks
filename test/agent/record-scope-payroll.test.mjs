// Security audit 12.2026 (drafts-payroll, docs/security/2026-12-audit.md), A24 US-A24.15: the agent's records show a
// personnel field only to whoever holds its right. Before this fix a member without hr.payroll (the built-in
// bookkeeper) read a drafted payroll_payout_profile_set whole through list_drafted_actions: the salary IBAN, the
// garnishment payee, amount and Betreibung reference. The traced call's arguments (get_agent_session) and the
// Vorschlag text global search indexes carried the same values.
// Setting access.agent_record_scope: by_right (default) | book_readers (the earlier behaviour).
// SYNTHETIC: an invented book and employee, the published SIX sample IBAN CH9300762011623852957.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
const memberOf = (deps, who) => ({ ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });
function seat(deps, workspaceId, email, role) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return { actor: after.actor, subject: after.subject };
}

const IBAN = 'CH9300762011623852957';
const GARNISHMENT_REF = 'Betreibung Nr. 99-0001';
const AHV = '756.1234.5678.97';

function draftedBook() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Vorschlag Muster AG');
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@muster.example', 'bookkeeper'));
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Testperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  // The agent drafts through the REST face, which also writes the trace.
  const drafted = handleRest(
    'payroll_payout_profile_set',
    {
      workspaceId,
      employeeId: emp.employeeId,
      iban: IBAN,
      garnishment: { payeeName: 'Betreibungsamt Erfunden', iban: IBAN, amountMinor: 80000, reference: GARNISHMENT_REF },
      agentReason: 'Erfundene Lohnpfändung',
      idempotencyKey: key('a'),
    },
    { ...deps, actor: 'agent' },
  ).body;
  assert.equal(typeof drafted.actionId, 'string', `precondition: drafted ${JSON.stringify(drafted).slice(0, 200)}`);
  return { deps, workspaceId, studio, bk, actionId: drafted.actionId };
}

const leaks = (body) => {
  const s = JSON.stringify(body);
  return s.includes(IBAN) || s.includes(GARNISHMENT_REF) || s.includes('80000');
};

test('list_drafted_actions: a member without hr.payroll sees that a payroll proposal exists, not its salary IBAN or garnishment', () => {
  const { workspaceId, bk, studio, actionId } = draftedBook();
  assert.equal(call(bk, 'payroll_payout_profile_get', { workspaceId, employeeId: 'x' }).capability, 'hr.payroll', 'the control: the read itself is refused');

  const listed = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list');
  const card = listed.actions.find((a) => a.actionId === actionId);
  assert.ok(card !== undefined, 'the card is listed');
  assert.equal(card.actionTool, 'payroll_payout_profile_set');
  assert.equal(card.actor, 'agent');
  assert.equal(leaks(card), false, JSON.stringify(card));
  assert.deepEqual(card.payload.iban, { withheld: 'hr.payroll' });
  assert.equal(card.withheld.capability, 'hr.payroll');

  // The owner holds the right and reads the whole card.
  const full = must(call(studio, 'list_drafted_actions', { workspaceId }), 'owner list').actions.find((a) => a.actionId === actionId);
  assert.equal(full.payload.iban, IBAN);
  assert.equal(full.payload.garnishment.reference, GARNISHMENT_REF);
});

test('get_agent_session: the traced call shows a member without hr.payroll no personnel argument', () => {
  const { deps, workspaceId, bk, studio } = draftedBook();
  const sessions = must(call(studio, 'list_agent_sessions', { workspaceId }), 'sessions');
  const sessionId = sessions.sessions[0].sessionId;
  const asMember = must(call(bk, 'get_agent_session', { workspaceId, sessionId }), 'member session');
  assert.equal(leaks(asMember), false, JSON.stringify(asMember).slice(0, 400));
  const asOwner = must(call(studio, 'get_agent_session', { workspaceId, sessionId }), 'owner session');
  assert.ok(JSON.stringify(asOwner).includes(GARNISHMENT_REF), 'the owner reads the arguments');
  assert.ok(deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_call WHERE workspace_id = ?').get(workspaceId).n > 0);
});

test('search_global: a payroll proposal is not found by its garnishment text for a member without hr.payroll', () => {
  const { workspaceId, bk } = draftedBook();
  for (const q of ['Lohnpfändung', 'Betreibungsamt', '99-0001']) {
    const res = must(call(bk, 'search_global', { workspaceId, q, limit: 50 }), 'search');
    const hits = (res.results ?? []).filter((r) => r.entityKind === 'vorschlag');
    assert.deepEqual(hits, [], `${q}: ${JSON.stringify(hits).slice(0, 300)}`);
  }
});

test('access.agent_record_scope = book_readers restores the whole payload for every read_books holder', () => {
  const { workspaceId, bk, studio, actionId } = draftedBook();
  must(call(studio, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') }), 'setting');
  const card = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions.find((a) => a.actionId === actionId);
  assert.equal(card.payload.iban, IBAN);
  assert.equal(card.withheld, undefined);
});

test('a member with hr.manage but without hr.sensitive does not read the AHV number in the traced employee write of the agent', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'AHV Muster AG');
  const studio = studioOf(deps);
  const role = must(call(studio, 'define_role', { workspaceId, name: 'Personal ohne AHV', capabilities: ['read_books', 'hr.read', 'hr.manage'], idempotencyKey: key('r') }), 'role');
  const hr = memberOf(deps, seat(deps, workspaceId, 'personal@muster.example', role.roleId ?? role.role?.id ?? role.id));
  // The agent writes the employee (hr_employee_upsert runs without a Vorschlag); the trace keeps its arguments.
  const written = handleRest(
    'hr_employee_upsert',
    { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Zweitperson', employmentPct: 80, startsOn: '2026-02-01', ahvNr: AHV }, idempotencyKey: key('h') },
    { ...deps, actor: 'agent' },
  ).body;
  assert.equal(written.ok, true, JSON.stringify(written).slice(0, 200));
  const sessionId = must(call(studio, 'list_agent_sessions', { workspaceId }), 'sessions').sessions[0].sessionId;
  const asMember = must(call(hr, 'get_agent_session', { workspaceId, sessionId }), 'member session');
  const traced = asMember.turns.flatMap((t) => t.calls).find((c) => c.verb === 'hr_employee_upsert');
  assert.ok(traced !== undefined, 'the call is traced');
  assert.equal(JSON.stringify(asMember).includes(AHV), false);
  assert.deepEqual(traced.args.employee.ahvNr, { withheld: 'hr.sensitive' });
  assert.equal(traced.args.employee.lastName, 'Zweitperson', 'the rest of the call stays readable');
});

// Critic r1 F6 and F7, judged on the scope rule itself with a caller of fixed rights (a real book for the settings).
// The record scope is imported inside each test, so on a tree without the rebuilt boundary each test fails alone.
import { makeContext } from '../../dist/core/context.js';

function callerWith(rights) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Scope Regel AG');
  const base = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock });
  const held = new Set(rights);
  return { ...base, capabilities: { ...base.capabilities, assert: (c) => (held.has(c) ? { ok: true } : { ok: false, error: 'forbidden', capability: c }) } };
}
/** A record of `verb` written now (its needs stored) as the caller of `ctx` reads it. */
async function scopeOf(ctx, verb, args) {
  const { needsAtWrite, recordReader } = await import('../../dist/core/agent/recordScope.js');
  return recordReader(ctx).scope(verb, args, JSON.stringify(needsAtWrite(ctx, verb, args)));
}

test('critic r1 F6: a verb without an A24 rule (a retired verb in an old row) is withheld whole from a caller without the personnel rights', async () => {
  const ctx = callerWith(['read_books']);
  const scoped = await scopeOf(ctx, 'retired_payroll_verb_probe', { workspaceId: 'ws', iban: IBAN, idempotencyKey: 'k' });
  assert.notEqual(scoped.withheldBy, null);
  assert.equal(JSON.stringify(scoped.args).includes(IBAN), false);
  assert.equal(scoped.args.idempotencyKey, 'k');
  const owner = callerWith(['read_books', 'hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive']);
  assert.equal((await scopeOf(owner, 'retired_payroll_verb_probe', { iban: IBAN })).args.iban, IBAN, 'a holder of every personnel right sees it');
});

test('critic r1 F7: a roster reader (hr.read) sees an employee card with its names, the AHV number withheld', async () => {
  const ctx = callerWith(['read_books', 'hr.read']);
  const scoped = await scopeOf(ctx, 'hr_employee_upsert', { workspaceId: 'ws', employee: { firstName: 'Erfunden', lastName: 'Rosterperson', ahvNr: '756.0000.0000.02' }, idempotencyKey: 'k' });
  assert.equal(scoped.withheldBy, null);
  assert.equal(scoped.args.employee.lastName, 'Rosterperson');
  assert.deepEqual(scoped.args.employee.ahvNr, { withheld: 'hr.sensitive' });
  const noRoster = await scopeOf(callerWith(['read_books']), 'hr_employee_upsert', { employee: { lastName: 'Rosterperson' } });
  assert.equal(noRoster.withheldBy, 'hr.manage', 'without hr.read the card is withheld whole');
  const absence = await scopeOf(ctx, 'hr_absence_record', { employeeId: 'emp_1', kind: 'sick', fromDate: '2026-11-02' });
  assert.equal(absence.withheldBy, 'hr.manage', 'an absence stays withheld whole: its kind can be health data');
});

// ------------------------------------------------------------------------------------------------------------------
// The rebuilt boundary (after three critic FAILs): one test group per seam the r3 critic named. Each test fails on the
// tree before the rebuild (e1d8fc4fa); the bite table is in the commit message.
// ------------------------------------------------------------------------------------------------------------------

const asAgent = (deps, verb, input) => handleRest(verb, input, { ...deps, actor: 'agent' }).body;
function roleSeat(deps, workspaceId, email, capabilities) {
  const role = must(call(studioOf(deps), 'define_role', { workspaceId, name: `Rolle ${email}`, capabilities, idempotencyKey: key('r') }), 'role');
  return memberOf(deps, seat(deps, workspaceId, email, role.roleId ?? role.role?.id ?? role.id));
}
function tracedCalls(deps, workspaceId, who) {
  return must(call(studioOf(deps), 'list_agent_sessions', { workspaceId }), 'sessions').sessions.flatMap((s) =>
    must(call(who, 'get_agent_session', { workspaceId, sessionId: s.sessionId }), 'session').turns.flatMap((t) => t.calls),
  );
}
function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@saum.example', 'bookkeeper'));
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Saumperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, bk, employeeId: emp.employeeId };
}
const set = (who, workspaceId, k, value) => must(call(who, 'settings_set', { workspaceId, key: k, value, reason: 'Saum Test', idempotencyKey: key('s') }), `set ${k}`);
const cards = (who, workspaceId, status) => must(call(who, 'list_drafted_actions', { workspaceId, status }), `list ${status}`).actions;
const WAGE = (workspaceId) => ({
  workspaceId,
  entryDate: '2026-11-25',
  confirm: true,
  lines: [
    { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
    { accountNumber: '1020', creditMinor: 731500, description: 'Auszahlung' },
  ],
  idempotencyKey: key('w'),
});
const NAME = 'Anna Erfunden';
const needsOf = (deps, table, where, ...args) => deps.store.db.prepare(`SELECT needs_json FROM ${table} WHERE ${where}`).all(...args).map((r) => (r.needs_json === null ? null : JSON.parse(r.needs_json)));

// ---- Seam 1: the verdict is decided when the record is WRITTEN and stored with it; a later change only tightens.

test('seam 1: a Vorschlag and its drafting call store their needs when they are written (paths and rights, never a value)', () => {
  const { deps, workspaceId, actionId } = draftedBook();
  const [action] = needsOf(deps, 'agent_action', 'workspace_id = ? AND id = ?', workspaceId, actionId);
  assert.deepEqual(action.needs.find((n) => n.path === ''), { path: '', rights: ['hr.payroll'] }, JSON.stringify(action));
  assert.ok(action.needs.some((n) => n.path === 'agentReason' && n.text === true), 'the agent\'s sentence is a free text of the record');
  const [traced] = needsOf(deps, 'agent_call', 'workspace_id = ? AND agent_action_id = ?', workspaceId, actionId);
  assert.deepEqual(traced.needs.find((n) => n.path === ''), { path: '', rights: ['hr.payroll'] }, JSON.stringify(traced));
  const stored = JSON.stringify([action, traced]);
  assert.equal(stored.includes(IBAN) || stored.includes(GARNISHMENT_REF) || stored.includes('Lohnpfändung'), false, 'the needs carry no value');
});

test('seam 1: the inner verb of a rule update is resolved when the record is written; a later tool change of the rule opens neither the trace nor a nested carrier (r3 F3 class)', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Regel Saum AG');
  const base = { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Saumperson', employmentPct: 100, startsOn: '2026-01-01' } };
  const made = must(call(studio, 'create_automation_rule', { workspaceId, name: 'Stamm', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'hr_employee_upsert', inputTemplate: base }, idempotencyKey: key('rule') }), 'rule');
  const ruleId = made.ruleId ?? made.rule?.ruleId ?? made.rule?.id;
  const patch = { action: { inputTemplate: { ...base, employee: { ...base.employee, ahvNr: AHV } } } };
  // Three records of the same update, none naming the tool: the agent asks first, asks through the dispatcher, then drafts.
  must(asAgent(deps, 'explain_permission', { workspaceId, verb: 'update_automation_rule', input: { workspaceId, ruleId, patch } }), 'ask');
  asAgent(deps, 'call_tool', { workspaceId, name: 'explain_permission', args: { workspaceId, verb: 'update_automation_rule', input: { workspaceId, ruleId, patch } } });
  const upd = asAgent(deps, 'update_automation_rule', { workspaceId, ruleId, patch, idempotencyKey: key('u') });
  assert.equal(upd.drafted, true, JSON.stringify(upd).slice(0, 200));
  const shown = () => JSON.stringify(cards(bk, workspaceId, 'pending')) + JSON.stringify(tracedCalls(deps, workspaceId, bk));
  assert.equal(shown().includes(AHV), false, 'control: withheld while the rule runs hr_employee_upsert');
  must(call(studio, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { tool: 'notifications_deliver', inputTemplate: { workspaceId, userId: 'studio', event: 'journal.posted', summaryI18nKey: 'x', idempotencyKey: 'k' } } }, idempotencyKey: key('u') }), 'switch tool');
  assert.equal(shown().includes(AHV), false, `the earlier records are now read as the new tool: ${shown().slice(0, 200)}`);
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, studio)).includes(AHV), true, 'positive control: the owner reads them');
  const [stored] = needsOf(deps, 'agent_action', 'workspace_id = ? AND id = ?', workspaceId, upd.actionId);
  assert.deepEqual(stored.inner, { 'patch.action.inputTemplate': 'hr_employee_upsert' }, 'the inner verb is stored with the row');
});

test('seam 1: a row written before the column existed (no stored needs) is judged at read time and fails closed', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Altbestand Saum AG');
  const base = { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Saumperson', employmentPct: 100, startsOn: '2026-01-01' } };
  const made = must(call(studio, 'create_automation_rule', { workspaceId, name: 'Stamm', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'notifications_deliver', inputTemplate: { workspaceId, userId: 'studio', event: 'journal.posted', summaryI18nKey: 'x', idempotencyKey: 'k' } }, idempotencyKey: key('rule') }), 'rule');
  const ruleId = made.ruleId ?? made.rule?.ruleId ?? made.rule?.id;
  // The rule runs a harmless tool NOW; an old row cannot say which tool it ran when the update was drafted.
  const upd = asAgent(deps, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { inputTemplate: { ...base, employee: { ...base.employee, ahvNr: AHV } } } }, idempotencyKey: key('u') });
  assert.equal(upd.drafted, true, JSON.stringify(upd).slice(0, 200));
  set(studio, workspaceId, 'payroll.gl_detail', 'summary');
  const wage = asAgent(deps, 'wage_journal_post', WAGE(workspaceId));
  assert.equal(wage.drafted, true, JSON.stringify(wage).slice(0, 200));
  call(studio, 'settings_reset', { workspaceId, key: 'payroll.gl_detail', idempotencyKey: key('s') });
  deps.store.db.prepare('UPDATE agent_action SET needs_json = NULL WHERE workspace_id = ?').run(workspaceId);
  deps.store.db.prepare('UPDATE agent_call SET needs_json = NULL WHERE workspace_id = ?').run(workspaceId);
  const seen = JSON.stringify(cards(bk, workspaceId, 'pending')) + JSON.stringify(tracedCalls(deps, workspaceId, bk));
  assert.equal(seen.includes(AHV), false, 'an old rule update with no stored inner verb is withheld, whatever the rule runs now');
  assert.equal(seen.includes(NAME), false, 'an old wage journal is judged by everything payroll.gl_detail has ever been');
  assert.equal(JSON.stringify(cards(studio, workspaceId, 'pending')).includes(AHV), true, 'positive control: the owner reads it');
});

test('seam 1: a draft made under per_person and posted under summary is tightened when its act runs, and stays withheld after the switch back', () => {
  const { deps, workspaceId, studio, bk } = book('Verschaerfen Saum AG');
  const wage = asAgent(deps, 'wage_journal_post', WAGE(workspaceId));
  assert.equal(wage.drafted, true, JSON.stringify(wage).slice(0, 200));
  const mine = (status) => JSON.stringify(cards(bk, workspaceId, status).filter((a) => a.actionId === wage.actionId)) + JSON.stringify(tracedCalls(deps, workspaceId, bk));
  assert.equal(mine('pending').includes(NAME), true, 'control: under per_person the bookkeeper approves a wage journal with its lines');
  set(studio, workspaceId, 'payroll.gl_detail', 'summary');
  assert.equal(mine('pending').includes(NAME), false, 'a later change tightens an old record at once');
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: wage.actionId }), 'approve');
  set(studio, workspaceId, 'payroll.gl_detail', 'per_person');
  assert.equal(mine('executed').includes(NAME), false, 'the month is a summary in the ledger for good, so its record stays withheld');
});

test('seam 1: a wage journal drafted and posted under per_person is readable again after a summary interlude (the stored needs, not the history of the setting)', () => {
  const { deps, workspaceId, studio, bk } = book('Zwischenspiel Saum AG');
  const wage = asAgent(deps, 'wage_journal_post', WAGE(workspaceId));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: wage.actionId }), 'approve');
  const mine = () => JSON.stringify(cards(bk, workspaceId, 'executed').filter((a) => a.actionId === wage.actionId));
  set(studio, workspaceId, 'payroll.gl_detail', 'summary');
  assert.equal(mine().includes(NAME), false, 'while the book is on summary the lines are withheld (a change only tightens)');
  set(studio, workspaceId, 'payroll.gl_detail', 'per_person');
  assert.equal(mine().includes(NAME), true, 'the entry is per person in the ledger every read_books holder reads; its record is readable again');
});

// ---- Seam 2: one wrapper for the whole record; when anything is withheld, every free text of the record is too.

test('seam 2: the decider\'s reason on a card withheld IN PART is withheld on the card and in the trace; the owner reads it', () => {
  const { deps, workspaceId, studio, bk } = book('Teilweise Saum AG');
  set(studio, workspaceId, 'payroll.gl_detail', 'summary');
  const wage = asAgent(deps, 'wage_journal_post', WAGE(workspaceId));
  assert.equal(wage.drafted, true, JSON.stringify(wage).slice(0, 200));
  must(call(studio, 'reject_drafted_action', { workspaceId, actionId: wage.actionId, reason: `Falsch, ${NAME} hat 7315.00 brutto` }), 'reject');
  const card = cards(bk, workspaceId, 'rejected').find((a) => a.actionId === wage.actionId);
  assert.equal(card.payload.entryDate, '2026-11-25', 'control: the card is withheld in part, not whole');
  assert.equal(JSON.stringify(card).includes(NAME), false, `the card: ${JSON.stringify(card).slice(0, 300)}`);
  assert.equal(card.rejectReason, null);
  assert.ok(card.withheld.fields.includes('rejectReason'), 'the card says the reason is withheld');
  const traced = tracedCalls(deps, workspaceId, bk).filter((c) => c.agentActionId === wage.actionId);
  assert.equal(JSON.stringify(traced).includes(NAME), false, 'the trace');
  assert.equal(traced[0].textsWithheld, 'hr.payroll', 'the call says its texts are withheld');
  const own = cards(studio, workspaceId, 'rejected').find((a) => a.actionId === wage.actionId);
  assert.equal(own.rejectReason.includes(NAME), true, 'positive control: the owner reads the reason');
});

test('seam 2: the owner\'s quoted word is withheld with its record everywhere: the card history, the trace (the drafting call and the agent\'s approve call), the audit log', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Wort Saum AG');
  set(studio, workspaceId, 'agent.approve_on_owner_word', 'on');
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  const quote = `Ja, die Lohn-IBAN ${IBAN} ist richtig, bitte ausführen.`;
  const approved = asAgent(deps, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId, ownerWord: { quote, saidAt: '2026-07-16T00:00:00Z' } });
  assert.equal(approved.ok, true, JSON.stringify(approved).slice(0, 300));
  const everything = (who) =>
    JSON.stringify(cards(who, workspaceId, 'executed')) + JSON.stringify(tracedCalls(deps, workspaceId, who)) + JSON.stringify(call(who, 'get_audit_log', { workspaceId, entityKind: 'agent_action', entityId: drafted.actionId }));
  assert.equal(everything(studio).split(IBAN).length - 1 >= 4, true, 'positive control: the owner reads the word on the card, twice in the trace and in the audit log');
  const seen = everything(bk);
  assert.equal(seen.includes(IBAN), false, `the bookkeeper reads the quote: ${seen.slice(Math.max(0, seen.indexOf(IBAN) - 150), seen.indexOf(IBAN) + 40)}`);
  const audit = call(bk, 'get_audit_log', { workspaceId, entityKind: 'agent_action', entityId: drafted.actionId });
  const row = (audit.rows ?? []).find((r) => r.action === 'approve_on_owner_word');
  assert.equal(row?.ownerWordWithheld, 'hr.payroll', `the audit row names the right: ${JSON.stringify(audit).slice(0, 300)}`);
});

test('seam 2: the reason the agent gives when it rejects under the owner\'s grant (one call and the batch) is withheld in its own traced calls', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Vollmacht Saum AG');
  set(studio, workspaceId, 'agent.decide_proposals', 'reject');
  const one = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  const two = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  const reason = `Doppelt, die Lohn-IBAN ${IBAN} steht schon`;
  const single = asAgent(deps, 'reject_drafted_action', { workspaceId, actionId: one.actionId, reason });
  assert.equal(single.ok, true, JSON.stringify(single).slice(0, 300));
  const batch = asAgent(deps, 'reject_drafted_actions', { workspaceId, ids: [two.actionId], reason });
  assert.equal(batch.okCount, 1, JSON.stringify(batch).slice(0, 300));
  const mine = tracedCalls(deps, workspaceId, studio).filter((c) => c.verb.startsWith('reject_drafted_action'));
  assert.ok(mine.length >= 2 && JSON.stringify(mine).includes(IBAN), 'positive control: the owner reads the reason in both rejecting calls');
  const seen = JSON.stringify(tracedCalls(deps, workspaceId, bk)) + JSON.stringify(cards(bk, workspaceId, 'rejected'));
  assert.equal(seen.includes(IBAN), false, `the bookkeeper reads it: ${seen.slice(Math.max(0, seen.indexOf(IBAN) - 200), seen.indexOf(IBAN) + 30)}`);
});

test('seam 2: the agent\'s sentence inside a dispatcher call is withheld with the fields beside it', () => {
  const { deps, workspaceId, studio, bk } = book('Verteiler Saum AG');
  set(studio, workspaceId, 'payroll.gl_detail', 'summary');
  asAgent(deps, 'call_tool', { workspaceId, name: 'wage_journal_post', args: { ...WAGE(workspaceId), agentReason: `Lohn ${NAME} November` } });
  const traced = tracedCalls(deps, workspaceId, bk);
  assert.ok(traced.some((c) => c.verb === 'call_tool'), 'the dispatcher call is traced');
  assert.equal(JSON.stringify(traced).includes(NAME), false, JSON.stringify(traced).slice(0, 400));
});

test('seam 2: a decider without the record\'s right is not replayed the stored answer or the earlier decider\'s reason (deciding is not the drafted verb\'s right)', () => {
  const { deps, workspaceId, studio, employeeId } = book('Entscheider Saum AG');
  const decider = roleSeat(deps, workspaceId, 'entscheid@saum.example', ['read_books', 'hr.read', 'manage_agent_dial']);
  const rejected = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  must(call(studio, 'reject_drafted_action', { workspaceId, actionId: rejected.actionId, reason: `Nein, die Lohn-IBAN bleibt ${IBAN}` }), 'reject');
  const again = call(decider, 'reject_drafted_action', { workspaceId, actionId: rejected.actionId });
  assert.equal(again.alreadyRejected, true, JSON.stringify(again).slice(0, 200));
  assert.equal(JSON.stringify(again).includes(IBAN), false, `the earlier reason is replayed: ${JSON.stringify(again).slice(0, 200)}`);
  assert.equal(JSON.stringify(call(studio, 'reject_drafted_action', { workspaceId, actionId: rejected.actionId })).includes(IBAN), true, 'positive control: the owner is told the stored reason');
  const executed = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  const first = must(call(studio, 'approve_drafted_action', { workspaceId, actionId: executed.actionId }), 'approve');
  const replay = call(decider, 'approve_drafted_action', { workspaceId, actionId: executed.actionId });
  assert.equal(replay.resultWithheld, 'hr.payroll', `the stored answer is replayed: ${JSON.stringify(replay).slice(0, 300)}`);
  assert.equal(replay.status, 'executed');
  assert.deepEqual(Object.keys(replay).sort(), ['actionId', 'ok', 'resultWithheld', 'status']);
  const own = call(studio, 'approve_drafted_action', { workspaceId, actionId: executed.actionId });
  assert.equal(own.resultWithheld, undefined, 'positive control: the owner gets the stored answer');
  assert.deepEqual(own, first.result ?? first, 'and it is the answer the first approval stored');
});

// ---- Seam 3: the switch is guarded by everything it opens.

test('seam 3: only an owner chooses book_readers (owner_only, as every access key); a payroll holder may still go back to by_right', async () => {
  const { deps, workspaceId, studio } = book('Schalter Saum AG');
  const hr = roleSeat(deps, workspaceId, 'personal@saum.example', ['read_books', 'hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive', 'manage_settings']);
  const refused = call(hr, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  assert.equal(refused.ok, false, JSON.stringify(refused).slice(0, 200));
  assert.equal(refused.error, 'owner_only', JSON.stringify(refused).slice(0, 200));
  set(studio, workspaceId, 'access.agent_record_scope', 'book_readers');
  must(call(hr, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'by_right', idempotencyKey: key('s') }), 'tighten back');
  const { accessKeyLoosens, RANKED_ACCESS_KEYS } = await import('../../dist/core/access/accessRank.js');
  assert.ok(RANKED_ACCESS_KEYS.includes('access.agent_record_scope'));
  assert.equal(accessKeyLoosens('access.agent_record_scope', 'by_right', 'book_readers', 'off'), true);
  assert.equal(accessKeyLoosens('access.agent_record_scope', 'book_readers', 'by_right', 'off'), false);
});

test('seam 3: book_readers asks every personnel right the scope withholds by, read from one list', async () => {
  const { PERSONNEL_RIGHTS } = await import('../../dist/core/agent/recordScope.js');
  assert.deepEqual([...PERSONNEL_RIGHTS].sort(), ['hr.manage', 'hr.payroll', 'hr.read', 'hr.sensitive']);
  const { settingRuleProblem } = await import('../../dist/core/settings/settings.js');
  // An unprovisioned book passes the owner judge for its local caller, so the rights check is what answers here.
  for (const missing of PERSONNEL_RIGHTS) {
    const ctx = callerWith(['read_books', ...PERSONNEL_RIGHTS.filter((c) => c !== missing)]);
    const problem = settingRuleProblem(ctx, 'access.agent_record_scope', 'book_readers');
    assert.equal(problem?.error, 'setting_locked', `without ${missing}: ${JSON.stringify(problem)}`);
    assert.equal(problem?.needs, missing);
    assert.equal(settingRuleProblem(ctx, 'access.agent_record_scope', 'by_right'), null, 'going back needs none of them');
  }
  assert.equal(settingRuleProblem(callerWith(['read_books', ...PERSONNEL_RIGHTS]), 'access.agent_record_scope', 'book_readers'), null);
});

// ---- Seam 4: one decider. G01's disclosure and the payroll answers ask the same table as the agent's records.

test('seam 4: G01 shows a member without hr.sensitive no AHV number in a rule template, and names the right (r3 F5 class, a rule the owner made)', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ein Tor Saum AG');
  const hrm = roleSeat(deps, workspaceId, 'hr@saum.example', ['read_books', 'hr.read', 'hr.manage', 'read_automations']);
  const employee = { id: employeeId, firstName: 'Erfunden', lastName: 'Saumperson', employmentPct: 100, startsOn: '2026-01-01' };
  must(call(studio, 'create_automation_rule', { workspaceId, name: 'Mit AHV', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'hr_employee_upsert', inputTemplate: { workspaceId, employee: { ...employee, ahvNr: AHV } } }, idempotencyKey: key('rule') }), 'rule with');
  must(call(studio, 'create_automation_rule', { workspaceId, name: 'Ohne AHV', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'hr_employee_upsert', inputTemplate: { workspaceId, employee } }, idempotencyKey: key('rule') }), 'rule without');
  const rules = must(call(hrm, 'list_automation_rules', { workspaceId }), 'rules').rules;
  assert.equal(JSON.stringify(rules).includes(AHV), false, JSON.stringify(rules).slice(0, 300));
  const withAhv = rules.find((r) => r.name === 'Mit AHV');
  assert.equal(withAhv.withheld, 'hr.sensitive');
  assert.equal(withAhv.action.inputTemplate, null);
  const without = rules.find((r) => r.name === 'Ohne AHV');
  assert.equal(without.withheld, null, 'control: a template the member could have sent whole is shown');
  assert.equal(without.action.inputTemplate.employee.lastName, 'Saumperson');
  assert.equal(JSON.stringify(call(studio, 'list_automation_rules', { workspaceId })).includes(AHV), true, 'positive control: the owner reads it');
});

test('seam 4: one field table answers for a call\'s record and for the verb\'s answer, and the profile rows follow the profile\'s own list', async () => {
  const { PERSONNEL_FIELDS, personnelNeeds, personnelFieldRules } = await import('../../dist/core/agent/personnelNeeds.js');
  const { maskPayrollOutcome } = await import('../../dist/core/payroll/fieldMap.js');
  const { PROFILE_FIELDS } = await import('../../dist/core/payroll/profileFields.js');
  const state = { summary: false, wageFileRights: ['hr.manage'] };
  // A field named on both sides is ONE row: the record of the call and the answer of the call withhold it alike.
  for (const [verb, field] of [['wage_journal_reverse', 'reason'], ['wage_journal_post', 'supplementaryReason'], ['wage_journal_post', 'runKindReason']]) {
    assert.equal(PERSONNEL_FIELDS[verb].filter((r) => r.path === field).length, 1, `${verb}.${field} is one row`);
    assert.ok(personnelNeeds(verb, { [field]: 'x' }, state).needs.some((n) => n.path === field && n.rights.join() === 'hr.payroll'), `${verb}.${field} on the record`);
    assert.equal(maskPayrollOutcome(verb, { ok: true, [field]: 'x' }, () => false)[field], null, `${verb}.${field} on the answer`);
  }
  const sensitive = PROFILE_FIELDS.filter((f) => f.sensitive).map((f) => `profile.${f.key}`).sort();
  assert.ok(sensitive.length >= 9);
  assert.deepEqual(personnelFieldRules('payroll_profile_set', 'args', state).map((r) => r.path).sort(), sensitive);
  // The summary rows apply on the state given, never on a setting read behind the caller's back.
  assert.equal(personnelNeeds('wage_journal_post', { lines: [] }, state).needs.some((n) => n.path === 'lines'), false);
  assert.equal(personnelNeeds('wage_journal_post', { lines: [] }, { ...state, summary: true }).needs.some((n) => n.path === 'lines'), true);
});
