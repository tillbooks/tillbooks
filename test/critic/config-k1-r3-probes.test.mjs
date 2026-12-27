// G24 K1 NON-AUTHOR CRITIC PROBES, ROUND 3 (21.12.2026): the K1 LOW-fix branch (`rowStanding`, `replayedVorschlag`,
// config_history's object-filter refusal), attacked on the changed lines only by a critic who wrote none of it.
//
// A probe that FAILS on the build branch is a finding: it is committed marked `{ todo: '<finding id>' }` so the
// suite stays green, and the fixer un-todos it. A probe that passes stays as a regression test.
//
// SYNTHETIC BY CONSTRUCTION: every workspace, name and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

const WINDOW = 'checklists.attention_window_days';

function world() {
  const fx = fixture();
  const as = (actor) => (name, input = {}) => getAction(name).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const person = as('studio');
  const agent = as('agent');
  const db = fx.deps.store.db;
  const rows = (where = '1 = 1', ...params) =>
    db.prepare(`SELECT * FROM config_change WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(fx.workspaceId, ...params);
  const count = () => rows().length;
  const lastSet = () => rows().at(-1)?.change_set;
  const rest = (actor, name, input = {}) => handleRest(name, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  const mcp = (actor, name, input = {}) => JSON.parse(callTool({ ...fx.deps, actor }, name, { workspaceId: fx.workspaceId, ...input }).content[0].text);
  const keys = () => db.prepare('SELECT COUNT(*) AS n FROM config_ledger_key').get().n;
  return { fx, db, person, agent, rows, count, lastSet, rest, mcp, keys };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** A PERSON (not a governed seat) seated on a custom role holding exactly `capabilities`, through invite and accept. */
function personSeated(w, capabilities, tag) {
  const role = okOf(w.person('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `prole-${tag}` }));
  const invited = okOf(w.person('invite_member', { email: `${tag}@probe.example`, role: role.roleId, idempotencyKey: `pinv-${tag}` }));
  const actor = `person_${tag}`;
  okOf(getAction('accept_invite').run({ ...w.fx.deps, actor }, { token: invited.token }));
  return (verb, input = {}) => getAction(verb).run({ ...w.fx.deps, actor }, { workspaceId: w.fx.workspaceId, ...input });
}

const ruleIdOf = (res) => res.rule?.ruleId ?? res.ruleId ?? res.rule?.id;

import { readCapabilityForKind } from '../../dist/core/access/actionCapabilities.js';

// --- K1R2-3: the object-filter refusal must not over-refuse --------------------------------------------------------

test('R3-1: a seat holding the record kind\'s read right reads the field\'s history through an exact object filter', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Exit' }, type: 'text', idempotencyKey: 'f1' }));
  const reader = personSeated(w, ['manage_settings', readCapabilityForKind('employee')], 'r3reader');
  const page = okOf(reader('config_history', { object: 'fields.employee.austritt' }));
  assert.equal(page.changes.length, 1, JSON.stringify(page));
  assert.equal(page.hidden, 0);
  const prefix = okOf(reader('config_history', { object: 'fields.employee.' }));
  assert.equal(prefix.changes.length, 1);
});

test('R3-2: an area span (a bare area prefix) is still answered with a hidden count, never refused', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Exit' }, type: 'text', idempotencyKey: 'f1' }));
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'r3span');
  const span = okOf(settingsOnly('config_history', { object: 'fields.' }));
  assert.equal(span.changes.length, 0);
  assert.equal(span.hidden, 1, 'the span counts the row it may not show, as it did before the fix');
  const area = okOf(settingsOnly('config_history', { area: 'fields' }));
  assert.equal(area.hidden, 1);
});

test('R3-3: the refusal answers the same on MCP and REST, real or guessed', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Exit' }, type: 'text', idempotencyKey: 'f1' }));
  personSeated(w, ['manage_settings', 'read_master_data'], 'r3twin');
  const answers = ['fields.employee.austritt', 'fields.employee.gibtsnicht'].flatMap((object) => [
    w.rest('person_r3twin', 'config_history', { object }),
    w.mcp('person_r3twin', 'config_history', { object }),
  ]);
  for (const a of answers) {
    assert.equal(a.ok, false, JSON.stringify(a));
    assert.equal(a.error, answers[0].error);
    assert.equal(a.hidden, undefined);
  }
});

// --- K1R2-2: replayedVorschlag must not drop the Vorschlag from a row that carries it --------------------------

test('R3-4: an approved agent config_revert names the approved Vorschlag on its ledger row', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  const drafted = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-draft' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const written = w.rows().slice(n);
  assert.equal(written.length, 1, 'exactly one row for the one restored object');
  assert.equal(written[0].source, 'revert');
  assert.equal(written[0].vorschlag, drafted.actionId, `the revert row names ${written[0].vorschlag}`);
});

test('R3-5: an approved agent settings_set names the approved Vorschlag on its ledger row', () => {
  const w = world();
  const drafted = w.mcp('agent', 'settings_set', { key: WINDOW, value: 12, idempotencyKey: 'pt' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const written = w.rows().slice(n);
  assert.equal(written.length, 1);
  assert.equal(written[0].vorschlag, drafted.actionId);
});

// --- K1R2-1/-4: rowStanding, the screen against the engine --------------------------------------------------------

test('R3-6: a set whose row moved since in the ledger is refused before drafting with the engine\'s own reasons and alreadyRestored', () => {
  const w = world();
  const SECOND = 'checklists.attention_window_days';
  okOf(w.person('settings_set', { key: SECOND, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: SECOND, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: SECOND, value: 13, idempotencyKey: 'p1' }));
  const engine = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv-engine' });
  const viaDraft = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-mcp' });
  assert.equal(engine.error, 'revert_partial');
  assert.equal(viaDraft.error, engine.error);
  assert.deepEqual(viaDraft.notRestored.map((e) => [e.rowId, e.cause]), engine.notRestored.map((e) => [e.rowId, e.cause]));
  assert.deepEqual(viaDraft.alreadyRestored, engine.alreadyRestored);
});

test('R3-7: a set with one row already restored and one moved since is refused before drafting, naming the restored row, as the engine answers', () => {
  const w = world();
  // Stored befores first (a choice of the default stores a value the ledger compares as moved, unchanged by K1R2).
  okOf(w.person('settings_set', { key: 'goods_receipts.over_receipt', value: 'refuse', idempotencyKey: 'b-mode' }));
  okOf(w.person('settings_set', { key: 'goods_receipts.over_receipt_pct', value: 20, idempotencyKey: 'b-pct' }));
  // One act, two rows: goods_receipt_set_config writes the mode and the percentage in ONE change set (K1C-5).
  okOf(w.person('goods_receipt_set_config', { allowOverReceipt: true, overReceiptPct: 30, idempotencyKey: 'g1' }));
  const set = w.lastSet();
  assert.equal(w.rows('change_set = ?', set).length, 2, 'control: the act is one set of two rows');
  const [modeRow, pctRow] = w.rows('change_set = ?', set);
  // A person puts the mode back by hand (that row is already restored) and moves the percentage on (moved since).
  okOf(w.person('settings_set', { key: modeRow.object.slice('settings.'.length), value: 'refuse', idempotencyKey: 'p-mode' }));
  okOf(w.person('settings_set', { key: pctRow.object.slice('settings.'.length), value: 50, idempotencyKey: 'p-pct' }));
  const drafts = () => w.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'config_revert'").get(w.fx.workspaceId).n;
  const engine = w.agent('config_revert', { changeSet: set, idempotencyKey: 'rv-engine' });
  assert.equal(engine.error, 'revert_partial', JSON.stringify(engine));
  assert.equal(engine.alreadyRestored.length, 1, JSON.stringify(engine));
  assert.equal(engine.notRestored.length, 1);
  const before = drafts();
  const viaDraft = w.mcp('agent', 'config_revert', { changeSet: set, idempotencyKey: 'rv-mcp' });
  assert.equal(viaDraft.error, 'revert_partial', `a Vorschlag that can only fail was drafted: ${JSON.stringify(viaDraft)}`);
  assert.equal(drafts(), before, 'nothing drafted');
  assert.deepEqual(viaDraft.alreadyRestored, engine.alreadyRestored);
  assert.deepEqual(viaDraft.notRestored.map((e) => [e.rowId, e.cause]), engine.notRestored.map((e) => [e.rowId, e.cause]));
});

// --- K1R2-2 over-wide: an automation scope opened BY the approved Vorschlag itself ------------------------------

test('R3-8: the retry of a stuck run a person approved as an agent\'s Vorschlag names that Vorschlag on its ledger row', () => {
  const w = world();
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  const input = { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'auto-retry-probe' };
  w.db
    .prepare(
      `INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json)
       VALUES ('arun_probe', ?, ?, 'contact.created', 'probe-ref', 'running', 'define_field', ?, NULL, 'studio', '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))`,
    )
    .run(w.fx.workspaceId, ruleId, JSON.stringify(input));
  const drafted = w.mcp('agent', 'retry_automation_run', { runId: 'arun_probe', idempotencyKey: 'rt' });
  assert.equal(drafted.drafted, true, `control: the agent's retry is drafted at the default dial: ${JSON.stringify(drafted)}`);
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const rows = w.rows().slice(n);
  assert.deepEqual(rows.map((x) => [x.object, x.source, x.source_ref]), [['fields.contact.retry_probe', 'automation', ruleId]]);
  // The write replays the approved retry Vorschlag (it ran because the person approved it), so by the fix's own
  // definition (the Vorschlag being REPLAYED by this write) the row names it. On 5f8ca9f90 it did.
  assert.equal(rows[0].vorschlag, drafted.actionId, `the approved retry's row names Vorschlag ${rows[0].vorschlag}`);
});

test('R3-9: a drafted revert of a set already put back approves to ok with nothing written and the row named as restored', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'p1' }));
  const drafted = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-draft' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const n = w.count();
  const approved = okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const result = approved.result ?? approved;
  assert.equal(result.ok, true, JSON.stringify(approved));
  assert.equal(result.changeSet, null);
  assert.equal(result.alreadyRestored.length, 1);
  assert.equal(result.restored.length, 0);
  assert.equal(w.count(), n, 'nothing written');
});
