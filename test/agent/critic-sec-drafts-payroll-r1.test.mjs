// Critic r1 of the drafts-payroll fix (A24 US-A24.15, commit 9cdcb8e03): probes by a non-author.
// Report: docs/planning/critics/sec-drafts-payroll-critic-r1.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. The others are controls that pass on the fix and fail without it.
// SYNTHETIC: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an invented AHV number
// with a valid check digit.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const asAgent = (deps, verb, input) => handleRest(verb, input, { ...deps, actor: 'agent' }).body;
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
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
function roleSeat(deps, workspaceId, email, capabilities) {
  const role = must(call(studioOf(deps), 'define_role', { workspaceId, name: `Rolle ${email}`, capabilities, idempotencyKey: key('r') }), 'role');
  return memberOf(deps, seat(deps, workspaceId, email, role.roleId ?? role.role?.id ?? role.id));
}
function tracedCalls(deps, workspaceId, who) {
  const studio = studioOf(deps);
  return must(call(studio, 'list_agent_sessions', { workspaceId }), 'sessions').sessions.flatMap((s) =>
    must(call(who, 'get_agent_session', { workspaceId, sessionId: s.sessionId }), 'session').turns.flatMap((t) => t.calls),
  );
}

const IBAN = 'CH9300762011623852957';
const GARNISHMENT_REF = 'Betreibung Nr. 77-0042';

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, bk, employeeId: emp.employeeId };
}

// F1 (HIGH): the agent's generic dispatcher. `call_tool { name, args }` is traced as its own call with the inner verb's
// arguments nested under `args`; `scopeAgentArgs(ctx, 'call_tool', ...)` finds no A24 rule asking a personnel right
// (call_tool is ungated) and no FIELD_RIGHTS row, so the trace returns the payout profile whole. The essentials MCP
// profile reaches every verb through call_tool, so for such a connection the fix scopes none of the trace.
test('F1: get_agent_session shows a bookkeeper no payroll argument the agent passed through call_tool', () => {
  const { deps, workspaceId, bk, employeeId } = book('Dispatcher Probe AG');
  const drafted = asAgent(deps, 'call_tool', {
    workspaceId,
    name: 'payroll_payout_profile_set',
    args: { workspaceId, employeeId, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Erfunden', iban: IBAN, amountMinor: 80000, reference: GARNISHMENT_REF }, idempotencyKey: key('a') },
  });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  // The control: the Vorschlag itself is scoped (stored under the inner verb).
  const card = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions[0];
  assert.deepEqual(card.payload.iban, { withheld: 'hr.payroll' });
  const calls = tracedCalls(deps, workspaceId, bk);
  const outer = calls.find((c) => c.verb === 'call_tool');
  assert.ok(outer !== undefined, 'the dispatcher call is traced');
  const text = JSON.stringify(calls);
  assert.equal(text.includes(IBAN), false, `the salary IBAN leaks: ${JSON.stringify(outer.args).slice(0, 300)}`);
  assert.equal(text.includes(GARNISHMENT_REF), false, 'the Betreibung reference leaks');
});

// F2 (MEDIUM): payroll_profile_set gates on hr.manage; its nine sensitive profile fields (birthDate, sex, nationality,
// permit, civilStatus, children, sourceTax, spouseSwissOrC, crossBorder: `payroll/profileFields.ts`) need hr.sensitive at
// write and at read. FIELD_RIGHTS names only the AHV number of hr_employee_upsert, so an hr.manage holder without
// hr.sensitive reads them in the trace while payroll_profile_get answers `sensitiveRestricted: true`.
test('F2: an hr.manage holder without hr.sensitive reads no sensitive profile field in the traced payroll_profile_set', () => {
  const { deps, workspaceId, employeeId } = book('Profil Probe AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', ['read_books', 'hr.read', 'hr.manage']);
  const written = asAgent(deps, 'payroll_profile_set', { workspaceId, employeeId, profile: { birthDate: '1980-05-17', nationality: 'DE', permit: 'B', civilStatus: 'verheiratet' }, idempotencyKey: key('p') });
  assert.equal(written.ok ?? written.drafted, true, JSON.stringify(written).slice(0, 200));
  const own = must(call(hr, 'payroll_profile_get', { workspaceId, employeeId, includeSensitive: true }), 'own read');
  assert.equal(own.sensitiveRestricted, true, 'the control: the read path withholds the sensitive fields');
  const traced = tracedCalls(deps, workspaceId, hr).find((c) => c.verb === 'payroll_profile_set');
  assert.ok(traced !== undefined);
  assert.equal(JSON.stringify(traced.args).includes('1980-05-17'), false, JSON.stringify(traced.args));
  assert.equal(JSON.stringify(traced.args).includes('verheiratet'), false, JSON.stringify(traced.args));
});

// F3 (MEDIUM): under payroll.gl_detail = summary (D296) a wage journal posts one line per account under the marker
// "Lohn MM/YYYY" and the caller's texts move behind the payroll gates, so a bookkeeper reads neither a person's name
// nor a person's amount in the ledger. The drafted wage_journal_post (gated on post) shows both: lines[].description,
// lines[].debitMinor per person, description and ref are not in FIELD_RIGHTS, which is static and ignores the setting.
test('F3: under payroll.gl_detail = summary a bookkeeper reads no per-person wage line in a drafted wage journal', () => {
  const { deps, workspaceId, studio, bk } = book('Summary Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('s') }), 'summary');
  const drafted = asAgent(deps, 'wage_journal_post', {
    workspaceId,
    entryDate: '2026-11-25',
    description: 'Lohn November',
    confirm: true,
    lines: [
      { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
      { accountNumber: '5000', debitMinor: 412000, description: 'Lohn Beat Erfunden' },
      { accountNumber: '1020', creditMinor: 1143500, description: 'Auszahlung' },
    ],
    idempotencyKey: key('w'),
  });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  const card = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions.find((a) => a.actionTool === 'wage_journal_post');
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: card.actionId }), 'approve');
  // The control: what the ledger and the payroll list show the bookkeeper after the posting.
  const approved = must(call(studio, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'owner list').actions.find((a) => a.actionId === card.actionId);
  assert.ok(approved !== undefined, 'the approval ran');
  const journal = must(call(bk, 'list_journal', { workspaceId }), 'journal');
  const entryIds = JSON.stringify(journal).match(/entry_\d+/g) ?? [];
  assert.ok(entryIds.length > 0, 'the wage journal posted');
  const ledger = JSON.stringify(journal) + entryIds.map((entryId) => JSON.stringify(call(bk, 'get_entry', { workspaceId, entryId }))).join('');
  assert.equal(ledger.includes('Anna Erfunden') || ledger.includes('731500') || ledger.includes('7315'), false, `the ledger keeps the person out: ${ledger.slice(0, 300)}`);
  const after = must(call(bk, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'executed').actions.find((a) => a.actionTool === 'wage_journal_post');
  const shown = JSON.stringify(after.payload) + JSON.stringify(tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'wage_journal_post'));
  assert.equal(shown.includes('Anna Erfunden'), false, shown.slice(0, 300));
  assert.equal(shown.includes('731500'), false, 'a person\'s gross pay');
});

// F4 (LOW): payroll.wage_file_gate = hr.sensitive makes the provider wage file readable only with hr.sensitive
// (`files.ts`). wage_file_upload gates on hr.manage, so its traced contentBase64 reaches an hr.manage holder whole.
test('F4: under payroll.wage_file_gate = hr.sensitive an hr.manage holder reads no wage file bytes in the trace', () => {
  const { deps, workspaceId, studio } = book('Lohndatei Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.wage_file_gate', value: 'hr.sensitive', idempotencyKey: key('s') }), 'gate');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', ['read_books', 'read_master_data', 'read_file_content', 'hr.read', 'hr.manage']);
  const bytes = Buffer.from('Name;AHV;Brutto\nAnna Erfunden;756.1234.5678.97;7315.00\n').toString('base64');
  const up = asAgent(deps, 'wage_file_upload', { workspaceId, contentBase64: bytes, filename: 'lohn.csv', idempotencyKey: key('f') });
  assert.equal(up.ok, true, JSON.stringify(up).slice(0, 200));
  const refused = call(hr, 'files_get_content', { workspaceId, fileId: up.fileRef });
  assert.equal(refused.capability, 'hr.sensitive', `the control: ${JSON.stringify(refused).slice(0, 200)}`);
  const traced = tracedCalls(deps, workspaceId, hr).find((c) => c.verb === 'wage_file_upload');
  assert.equal(JSON.stringify(traced.args).includes(bytes), false, 'the wage file bytes are in the trace');
});

// F5 control (passes on the fix, fails without it): the shipped search test drafts with `reason`, a field the
// vorschlag reader never indexes (it reads text, description and agentReason), so it passes with the fix reverted.
// This one drafts with agentReason, which the reader does index.
test('F5 control: a payroll Vorschlag is not found by the agent\'s reason for a member without hr.payroll', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Suche Probe AG');
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, agentReason: 'Lohnpfändung Erfunden Probeperson', idempotencyKey: key('a') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  const hits = (who) => (must(call(who, 'search_global', { workspaceId, q: 'Lohnpfändung', limit: 50 }), 'search').results ?? []).filter((r) => r.entityKind === 'vorschlag');
  assert.equal(hits(studio).length, 1, 'the owner finds it (positive control)');
  assert.deepEqual(hits(bk), []);
});

// Controls on what must keep working: the approval replays the STORED payload, and the agent seat reads its own draft.
test('control: the owner approves a Vorschlag a bookkeeper saw withheld, and the stored IBAN is the drafted one', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Replay Probe AG');
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('a') });
  const seen = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions[0];
  assert.deepEqual(seen.payload.iban, { withheld: 'hr.payroll' });
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  assert.equal(must(call(studio, 'payroll_payout_profile_get', { workspaceId, employeeId }), 'profile').profile.iban, IBAN);
  const own = must(call({ ...deps, actor: 'agent' }, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'agent list').actions[0];
  assert.equal(own.payload.iban, IBAN, 'the agent seat (it holds hr.payroll here) reads its own draft whole');
});
