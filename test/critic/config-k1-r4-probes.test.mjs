// G24 K1 NON-AUTHOR CRITIC PROBES, ROUND 4 (21.12.2026): commit 4de2b82a4 (`firing` on the automation scope,
// `retryReplays`, the innermost-scope `replayedVorschlag`), attacked on the changed lines only by a critic who wrote
// none of it. A failing probe is committed marked `{ todo: '<finding id>' }`.
//
// SYNTHETIC BY CONSTRUCTION: every workspace, name and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { withApproving } from '../../dist/core/agent/approving.js';
import { fixture } from '../api/conformance-contract.mjs';

function world() {
  const fx = fixture();
  const as = (actor) => (name, input = {}) => getAction(name).run({ ...fx.deps, actor }, { workspaceId: fx.workspaceId, ...input });
  const person = as('studio');
  const db = fx.deps.store.db;
  const rows = (where = '1 = 1', ...params) =>
    db.prepare(`SELECT * FROM config_change WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(fx.workspaceId, ...params);
  const count = () => rows().length;
  const rest = (actor, name, input = {}) => handleRest(name, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  const mcp = (actor, name, input = {}) => JSON.parse(callTool({ ...fx.deps, actor }, name, { workspaceId: fx.workspaceId, ...input }).content[0].text);
  return { fx, db, person, rows, count, rest, mcp };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
const ruleIdOf = (res) => res.rule?.ruleId ?? res.ruleId ?? res.rule?.id;
const field = (key) => ({ entityKind: 'contact', key, labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' });

/** A rule on `event` defining field `key`, and a stuck run `runId` of it re-sending that definition. */
function stuck(w, runId, key, event = 'contact.created') {
  const ruleId = ruleIdOf(okOf(w.person('create_automation_rule', {
    name: `Probe ${key}`, trigger: { event }, action: { tool: 'define_field', inputTemplate: field(key) }, idempotencyKey: `r-${key}`,
  })));
  w.db
    .prepare(
      `INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json)
       VALUES (?, ?, ?, ?, ?, 'running', 'define_field', ?, NULL, 'studio', '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))`,
    )
    .run(runId, w.fx.workspaceId, ruleId, event, `ref-${runId}`, JSON.stringify({ ...field(key), idempotencyKey: `auto-${runId}` }));
  return ruleId;
}

/** An agent's retry of `runId`, drafted (not approved). */
function draftRetry(w, runId) {
  const d = w.mcp('agent', 'retry_automation_run', { runId, idempotencyKey: `rt-${runId}` });
  assert.equal(d.drafted, true, `control: drafted: ${JSON.stringify(d)}`);
  return d.actionId;
}

test('R4-1: a person\'s own retry (no approval running) names no Vorschlag', () => {
  const w = world();
  stuck(w, 'arun_p1', 'r4_one');
  const n = w.count();
  okOf(w.person('retry_automation_run', { runId: 'arun_p1', idempotencyKey: 'own' }));
  const rows = w.rows().slice(n);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].vorschlag, null);
});

test('R4-2: an event firing inside the approval of a retry Vorschlag names none (R2-8 holds for a retry approval too)', () => {
  const w = world();
  stuck(w, 'arun_p2', 'r4_two_retry', 'journal.posted');
  const retryId = draftRetry(w, 'arun_p2');
  stuck(w, 'arun_unused', 'r4_two_event', 'contact.created');
  const n = w.count();
  // The retry Vorschlag is being approved while, in the same replay, a contact is created and its rule fires.
  withApproving(retryId, () => okOf(w.person('create_contact', { partyRole: 'customer', name: 'Probe AG', idempotencyKey: 'c-p2' })));
  const fired = w.rows().slice(n).filter((r) => r.source === 'automation');
  assert.equal(fired.length, 1, JSON.stringify(w.rows().slice(n)));
  assert.equal(fired[0].vorschlag, null, `an event firing names the retry Vorschlag ${fired[0].vorschlag}`);
});

test('R4-3: a retry door opened while ANOTHER run\'s retry Vorschlag is being approved does not name that Vorschlag', { todo: 'K1R4-1 (LOW, not reachable through a verb today)' }, () => {
  const w = world();
  stuck(w, 'arun_a', 'r4_three_a');
  stuck(w, 'arun_b', 'r4_three_b');
  const forA = draftRetry(w, 'arun_a');
  const n = w.count();
  withApproving(forA, () => okOf(w.person('retry_automation_run', { runId: 'arun_b', idempotencyKey: 'b' })));
  const rows = w.rows().slice(n);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].object, 'fields.contact.r4_three_b');
  assert.equal(rows[0].vorschlag, null, `the retry of arun_b names the Vorschlag for arun_a (${rows[0].vorschlag})`);
});

test('R4-4: another workspace\'s retry Vorschlag being approved is never named here (§H-TENANT)', () => {
  const other = world();
  stuck(other, 'arun_o', 'r4_four_o');
  const foreign = draftRetry(other, 'arun_o');
  const w = world();
  stuck(w, 'arun_h', 'r4_four_h');
  const n = w.count();
  withApproving(foreign, () => okOf(w.person('retry_automation_run', { runId: 'arun_h', idempotencyKey: 'h' })));
  const rows = w.rows().slice(n);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].vorschlag, null, `a foreign Vorschlag ${rows[0].vorschlag} is named`);
});

test('R4-5: the approved retry still names its own Vorschlag over the REST and MCP approval doors alike', () => {
  for (const door of ['rest', 'mcp']) {
    const w = world();
    stuck(w, 'arun_d', `r4_five_${door}`);
    const id = draftRetry(w, 'arun_d');
    const n = w.count();
    okOf(w[door]('studio', 'approve_drafted_action', { actionId: id }));
    const rows = w.rows().slice(n);
    assert.equal(rows.length, 1, `${door}: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].vorschlag, id, door);
  }
});
