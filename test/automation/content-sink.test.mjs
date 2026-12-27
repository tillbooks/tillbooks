// @ts-nocheck
/**
 * G01 §4, `contentNeeds` (24.12.2026): A FILE, A TOKEN OR A SECRET OF AN EVENT IS COPIED BY NO RULE.
 *  1. an author without the rights of the verb that made the file: `template_withheld`, on the verb's own event and on the approval's;
 *  2. an author with every right: `personnel_sink_refused`, at save where the event names one verb, at the firing otherwise;
 *  3. a condition may not question a file for an author without the right;
 *  4. a one-time link, in the token field and in a text that repeats it;
 *  5. what is no file still flows: ids, sums, states.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers and amounts; the IBAN is a published sample.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { world, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { storeLegacyRule } from '../agent/legacy-rule.mjs';
import { setCreditorBankProfile, createPaymentBatch } from '../../dist/core/banking/index.js';
import { CONTENT_FIELD, contentNeeds, judgeEventForRule } from '../../dist/core/automation/disclosure.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = () => `k-${++n}`;

function book() {
  const t = world();
  const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'studio' };
  const { workspaceId } = t.ctx;
  const bill = postedBill(t, { grossMinor: 100000, seed: 'a', vendorName: 'Malerei Erfunden AG' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const { batchId } = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: key() }));
  const seat = (name, capabilities) => {
    const email = `${name}@muster.example`;
    const role = must(call(deps, 'define_role', { workspaceId, name, capabilities, idempotencyKey: key() }));
    const { token } = must(call(deps, 'invite_member', { workspaceId, email, role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: key() }));
    must(call({ ...deps, ...resolveServedActor(deps.store, email) }, 'accept_invite', { token }));
    return { ...deps, ...resolveServedActor(deps.store, email) };
  };
  const inbox = (who) => JSON.stringify(call(who, 'notifications_list', { workspaceId, userId: who.actor }));
  const runs = () => must(call(deps, 'list_automation_runs', { workspaceId })).runs;
  const notify = (who, text) => ({ tool: 'notifications_deliver', inputTemplate: { userId: who.actor, event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { note: text } } });
  const create = (who, event, text, condition = null) => call(who, 'create_automation_rule', { workspaceId, name: `${event} ${text}`, trigger: { event }, condition, action: notify(who, text), idempotencyKey: key() });
  // A rule from before the save-time refusal.
  const stored = (who, event, text, condition = null) => storeLegacyRule(who, { workspaceId, name: `${event} ${text}`, trigger: { event }, condition, action: notify(who, text) });
  const file = () => must(call(deps, 'generate_pain001', { workspaceId, batchId, idempotencyKey: key() })).xmlBase64;
  const approved = () => {
    const { actionId } = must(handleRest('generate_pain001', { workspaceId, batchId, idempotencyKey: key() }, { ...deps, actor: 'agent' }).body);
    return must(call(deps, 'approve_drafted_action', { workspaceId, actionId })).result.xmlBase64;
  };
  return { t, deps, workspaceId, batchId, seat, inbox, runs, create, stored, file, approved };
}

const RULES = ['read_books', 'manage_automations', 'read_automations'];
const WAYS = [
  ['payment_batch.generated', (b) => b.file(), ['{{result.xmlBase64}}', 'Datei {{ result.xmlBase64 }}', '{{result}}']],
  ['agent_action.executed', (b) => b.approved(), ['{{result.result.xmlBase64}}', 'Datei {{ result.result.xmlBase64 }}', '{{result.result}}', '{{result}}']],
];

for (const [event, make, reads] of WAYS) {
  test(`${event}: no rule copies the payment file, for an author without «pay» and for one who holds it`, () => {
    const b = book();
    const without = b.seat('regeln', RULES);
    const withPay = b.seat('zahlen', [...RULES, 'pay', 'manage_agent_dial']);
    for (const read of reads) for (const who of [without, withPay, b.deps]) b.stored(who, event, read);
    const xml = make(b);
    assert.equal(typeof xml, 'string');
    const seen = b.runs();
    assert.equal(seen.length, reads.length * 3);
    for (const run of seen) {
      // A whole answer asks every right (US-G01.8), so only the owner gets as far as the file.
      const whole = /\{\{result(\.result)?\}\}/.test(run.ruleName);
      const held = run.actor === without.actor || (whole && run.actor === withPay.actor);
      assert.deepEqual([run.status, run.errorCode], ['failed', held ? 'template_withheld' : 'personnel_sink_refused'], run.ruleName);
      if (run.errorCode === 'personnel_sink_refused') assert.equal(run.refusedRight, 'pay');
    }
    for (const who of [without, withPay, b.deps]) assert.equal(b.inbox(who).includes(xml), false);
    // Nor does the log keep a copy.
    const kept = b.t.store.db.prepare('SELECT action_input FROM automation_run').all();
    assert.equal(JSON.stringify(kept).includes(xml), false);
  });
}

test('save: a rule that names a file of the event is refused with the right it needs, for the owner too', () => {
  const b = book();
  for (const who of [b.deps, b.seat('regeln', RULES)]) {
    const res = b.create(who, 'payment_batch.generated', '{{result.xmlBase64}}');
    assert.deepEqual([res.error, res.needs, res.setting], ['personnel_sink_refused', 'pay', undefined]);
  }
  assert.equal(b.create(b.deps, 'capture.received', '{{input.contentBase64}}').needs, 'manage_files');
});

test('a condition does not question a file for an author without its right', () => {
  const b = book();
  const without = b.seat('regeln', RULES);
  for (const field of ['result.xmlBase64', 'result']) b.stored(without, 'payment_batch.generated', 'Lauf', { all: [{ field, op: 'exists' }] });
  b.file();
  assert.deepEqual(b.runs().map((r) => r.errorCode), ['template_withheld', 'template_withheld']);
});

test('ids, sums and states still flow, for an author without the right too', () => {
  const b = book();
  const without = b.seat('regeln', RULES);
  must(b.create(without, 'payment_batch.generated', 'Lauf {{result.batchId}} über {{result.ctrlSumMinor}}'));
  must(b.create(without, 'agent_action.executed', '{{input.actionId}} {{result.result.batchId}}'));
  b.approved();
  assert.deepEqual(b.runs().map((r) => r.status), ['ok', 'ok']);
  assert.ok(b.inbox(without).includes(`Lauf ${b.batchId} über 100000`));
});

test('a one-time access link is the token itself: the field, and any text that repeats it', () => {
  const b = book();
  const payload = { input: { contactId: 'c_1' }, result: { grantId: 'g_1', tokenOnce: 'erfunden-erfunden', localLink: '/portal?token=erfunden-erfunden', reason: 'cloud_tier' } };
  const ev = { emittedBy: 'portal_grant_create', entityKind: 'portal_grant', entityId: 'g_1', payload };
  assert.deepEqual(contentNeeds(b.t.ctx, ev), ['result.tokenOnce', 'result.localLink'].map((path) => ({ path, rights: ['portal.manage'] })));
  const without = b.seat('regeln', RULES);
  for (const [read, right] of [['result.tokenOnce', 'portal.manage'], ['result.localLink', 'portal.manage'], ['result.grantId', null]]) {
    assert.equal(judgeEventForRule(b.t.ctx, without.actor, ev, null, { note: `{{${read}}}` }).withheldBy, right, read);
  }
  // A `custom.` clause is stored as a read of the input, and reads no file in it.
  const capture = { emittedBy: 'capture_document', entityKind: 'capture', entityId: 'x', payload: { input: { contentBase64: 'QUJD' }, result: {} } };
  const custom = judgeEventForRule(b.t.ctx, without.actor, capture, { all: [{ field: 'custom.farbe', op: 'exists' }] }, {});
  assert.deepEqual([custom.withheldBy, JSON.parse(custom.conditionNeedsJson).needs], [null, []], 'nor does `automation.personnel_flow` = never refuse it');
  assert.equal(judgeEventForRule(b.t.ctx, without.actor, capture, null, { note: '{{input}}' }).withheldBy, 'manage_files');
});

test('a verb that asks for no right, or is unknown, keeps its file from everybody but the owner', () => {
  const b = book();
  for (const emittedBy of ['tasks_complete', 'gibt_es_nicht', '']) {
    assert.deepEqual(contentNeeds(b.t.ctx, { emittedBy, entityId: 'x', payload: { input: {}, result: { files: [{ contentBase64: 'QUJD' }] } } }), [{ path: 'result.files.0.contentBase64', rights: ['manage_custom_fields'] }]);
  }
});

test('a link of the bank connection: the drafted verb asks «pay», so its answer does', () => {
  const b = book();
  const answer = { connectionId: 'conn_1', consentUrl: 'https://bank.example/zustimmung/erfunden', consentRef: 'erfunden-1', status: 'awaiting_consent' };
  b.t.store.db.prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES ('aa_1', ?, 'agent', 'pay', 'bank_channel_connect', '{}', 'executed', 'x', '2026-07-01T00:00:00.000Z')").run(b.workspaceId);
  const ev = { emittedBy: 'approve_drafted_action', entityKind: 'agent_action', entityId: 'aa_1', payload: { input: { actionId: 'aa_1' }, result: { actionId: 'aa_1', status: 'executed', result: answer } } };
  const without = b.seat('regeln', RULES);
  for (const [read, right] of [['result.result.consentUrl', 'pay'], ['result.result.consentRef', 'pay'], ['result.result.connectionId', null]]) {
    assert.equal(judgeEventForRule(b.t.ctx, without.actor, ev, null, { note: `{{${read}}}` }).withheldBy, right, read);
  }
});

test('the kinds of field: names, nested parts, and a repeated token of eight characters or more', () => {
  const b = book();
  const pathsOf = (result) => contentNeeds(b.t.ctx, { emittedBy: 'generate_pain001', entityId: 'x', payload: { input: {}, result } }).map((need) => need.path.slice('result.'.length));
  for (const name of ['xmlBase64', 'correctionCsv', 'csv', 'xml', 'content', 'feedToken', 'clientSecret', 'sessionPassphrase', 'password', 'apiKey']) assert.deepEqual(pathsOf({ [name]: 'erfunden' }), [name]);
  assert.deepEqual(pathsOf({ tokens: { a: 'eins', b: ['zwei'] }, other: 'drei' }), ['tokens.a', 'tokens.b.0']);
  assert.deepEqual(pathsOf({ token: 'kurz', note: 'kurz und gut' }), ['token'], 'a short word is not taken for a token');
  assert.deepEqual(pathsOf({ token: 'erfunden', note: '/x?t=erfunden' }), ['token', 'note']);
  assert.deepEqual(pathsOf({ manifest: { schemaShape: { api_token: ['id'] } } }), [], 'the names of a backup\'s tables are no token');
  assert.deepEqual(pathsOf({ filename: 'a.xml', contentType: 'text/xml', tokenId: 't_1', feedTokenRef: 'r', deepLink: '/bank' }), []);
});

test('the agent\'s sentence beside a file is no file', () => {
  const b = book();
  const ev = { emittedBy: 'generate_pain001', entityKind: 'payment_batch', entityId: b.batchId, payload: { input: { batchId: b.batchId, agentReason: 'Lauf vom Juli' }, result: { xmlBase64: 'QUJD' } } };
  assert.equal(judgeEventForRule(b.t.ctx, b.seat('regeln', RULES).actor, ev, null, { note: '{{input.agentReason}}' }).withheldBy, null);
});

test('an action refused for its input as well keeps no file on its run', () => {
  const b = book();
  storeLegacyRule(b.deps, { workspaceId: b.workspaceId, name: 'Jahr', trigger: { event: 'payment_batch.generated' }, action: { tool: 'checklist_start', inputTemplate: { templateId: 'year_close', period: '2026', note: '{{result.xmlBase64}}' } } });
  const xml = b.file();
  assert.deepEqual(b.runs().map((r) => r.status), ['failed']);
  assert.equal(JSON.stringify(b.t.store.db.prepare('SELECT action_input FROM automation_run').all()).includes(xml), false);
});

test('a run from before this rule is closed as a whole: only who holds every right reads what it sent, and nobody sends it again', () => {
  const b = book();
  const { workspaceId } = b;
  const rows = () => b.t.store.db.prepare('SELECT * FROM automation_run ORDER BY id').all();
  // Rights over rules, tasks and payments, and even the strictest one: none of it opens an old run.
  const member = b.seat('regeln', [...RULES, 'tasks.write', 'pay', 'manage_members', 'manage_custom_fields']);
  const show = (who, runId) => must(call(who, 'get_automation_run', { workspaceId, runId })).run;
  const inputOf = (note) => ({ idempotencyKey: 'auto:x', userId: member.actor, event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { note } });
  const old = (event, note, status, needs) => {
    const { rule } = b.stored(member, event, `Lauf ${++n}`);
    const runId = `arun_alt_${n}`;
    b.t.store.db.prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json) VALUES (?, ?, ?, ?, ?, ?, 'notifications_deliver', ?, ?, '2026-07-01T00:00:00.000Z', ?)")
      .run(runId, workspaceId, rule.ruleId, event, runId, status, JSON.stringify(inputOf(note)), member.actor, needs);
    return runId;
  };
  const NONE = JSON.stringify({ v: 1, needs: [] });
  for (const [event, note, needs] of [
    ['payment_batch.generated', 'QUJDREVG', NONE],
    ['payment_batch.generated', { xmlBase64: 'QUJDREVG' }, NONE],
    // An invitation token has the form of any id: no test of the text would know it.
    ['agent_action.executed', 'Zugang invite_0a1b2c3d-0000-4000-8000-00000000000a', NONE],
    ['payment_batch.generated', 'QUJDREVG', null],
    ['payment_batch.generated', 'QUJDREVG', 'kein JSON'],
    ['payment_batch.generated', 'QUJDREVG', JSON.stringify({ v: 1, needs: [], noFile: 'ja' })],
  ]) {
    const done = old(event, note, 'ok', needs);
    const seen = show(member, done);
    assert.deepEqual([seen.actionInput, typeof seen.withheld, seen.fromBefore, seen.status, seen.actionTool], [null, 'string', true, 'ok', 'notifications_deliver']);
    assert.deepEqual(show(b.deps, done).actionInput, inputOf(note), 'the owner reads it');
    const stuck = old(event, note, 'running', needs);
    const before = rows();
    for (const who of [member, b.deps]) {
      const res = call(who, 'retry_automation_run', { workspaceId, runId: stuck, idempotencyKey: key() });
      assert.equal(res.error, who === member ? 'run_from_before' : 'run_not_stuck');
    }
    const after = rows();
    const { status, error_code, finished_at, ...rest } = after.find((r) => r.id === stuck);
    const { status: _s, error_code: _e, finished_at: _f, ...was } = before.find((r) => r.id === stuck);
    assert.deepEqual([status, error_code, typeof finished_at, rest], ['failed', 'run_from_before', 'string', was], 'settled, and nothing else changed');
    assert.deepEqual(after.filter((r) => r.id !== stuck), before.filter((r) => r.id !== stuck));
  }
  const empty = old('payment_batch.generated', '', 'skipped_condition', NONE);
  b.t.store.db.prepare("UPDATE automation_run SET action_input = '{}' WHERE id = ?").run(empty);
  assert.deepEqual([show(member, empty).withheld, show(member, empty).fromBefore], [null, false], 'an old run that sent nothing has nothing to close');
  assert.equal(JSON.stringify(call(member, 'notifications_list', { workspaceId, userId: member.actor })).includes('QUJD'), false);
});

test('a run of today carries the mark: its input is read as before, and it can be finished, whatever becomes of its rule', () => {
  const b = book();
  const member = b.seat('regeln', [...RULES, 'tasks.write']);
  const { rule } = must(b.create(member, 'payment_batch.generated', 'Lauf {{result.batchId}}'));
  b.file();
  const [{ runId }] = b.runs();
  const sent = () => must(call(member, 'get_automation_run', { workspaceId: b.workspaceId, runId })).run.actionInput?.summaryParams;
  assert.deepEqual(sent(), { note: `Lauf ${b.batchId}` });
  assert.equal(b.runs()[0].fromBefore, false);
  must(call(b.deps, 'archive_automation_rule', { workspaceId: b.workspaceId, ruleId: rule.ruleId, idempotencyKey: key() }));
  assert.deepEqual(sent(), { note: `Lauf ${b.batchId}` });
  b.t.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?").run(runId);
  assert.equal(must(call(member, 'retry_automation_run', { workspaceId: b.workspaceId, runId, idempotencyKey: key() })).status, 'ok');
});

/** Field names of that kind that carry no file and open nothing: addresses inside TILL or of a public page, a flag, a count. */
const HARMLESS = new Set([
  'deepLink', 'fixLink', 'planLink', 'proceedsLink', 'sourceLink', 'hostUrl', 'baseUrl', 'boundUrl', 'studioUrl', 'docsUrl', 'issueUrl', 'releasesUrl', 'releaseNotesUrl', 'resourceUrl', 'tokenUrl', 'trackingUrl', 'graphqlUrl', 'upstreamUrl',
  // Functions, no fields.
  'openUrl', 'announceStudioLink', 'autopilotTickOnce',
  // The refund of an asset taken back at once: amounts.
  'atOnce',
]);

test('GUARD: every field of the engine whose name says file, link, token or secret is known, one way or the other', () => {
  const unknown = new Set();
  for (const root of ['src/core', 'src/api']) {
    for (const file of readdirSync(root, { recursive: true })) {
      if (!file.endsWith('.ts')) continue;
      for (const [, name] of readFileSync(`${root}/${file}`, 'utf8').matchAll(/\b([a-z]\w*(?:Url|Link|Token|Tokens|Once|Secret|Password|Passphrase|ApiKey|PrivateKey|Base64|Csv|Xml))\??\s*:/g)) {
        if (!CONTENT_FIELD.test(name) && !HARMLESS.has(name)) unknown.add(name);
      }
    }
  }
  assert.deepEqual([...unknown].sort(), [], 'add it to CONTENT_FIELD, or here once you looked at it');
});
