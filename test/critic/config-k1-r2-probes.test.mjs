// G24 K1 NON-AUTHOR RE-CRITIC PROBES, ROUND 2 (21.12.2026): the fix round of the configuration ledger
// (`inOneChangeSet`, the `revert_partial` pre-draft screen, the per-book digest key, the automation origin, the
// side-effect rows), attacked by a critic who wrote none of it.
//
// A probe that FAILS on the build branch is a finding: it is committed marked `{ todo: '<finding id>' }` so the
// suite stays green, and the fixer un-todos it. A probe that passes stays as a regression test.
//
// SYNTHETIC BY CONSTRUCTION: every workspace, account number, name and value here is invented.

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

// --- the revert_partial pre-draft screen (K1C-7) against the engine's own answer -----------------------------

test('R2-1: an agent\'s revert of a set whose object a person already put back answers the same through the draft door as in the engine', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  // A person puts the value back by hand: the set's row is already restored (live 9 == the row's before).
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'p1' }));
  const n = w.count();
  // The engine (the agent's call at dial auto, the seat run directly): nothing to do, already restored.
  const engine = okOf(w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv-engine' }));
  assert.equal(engine.alreadyRestored.length, 1, JSON.stringify(engine));
  assert.equal(engine.notRestored.length, 0);
  assert.equal(w.count(), n, 'the engine writes nothing');
  // The draft door (MCP, the customize dial at its default ask): the pre-draft screen must not tell the agent the
  // row moved since and cannot be restored, when the engine says it is already restored.
  const viaDraft = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-mcp' });
  assert.notEqual(viaDraft.error, 'revert_partial', `the screen refuses what the engine answers ok: ${JSON.stringify(viaDraft)}`);
});

test('R2-2: the screen refuses a set an agent can never restore (a later act on its object) with nothing drafted, on MCP and REST alike', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: WINDOW, value: 13, idempotencyKey: 'p1' }));
  const drafts = () => w.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'config_revert'").get(w.fx.workspaceId).n;
  const n = w.count();
  const viaMcp = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-1' });
  const viaRest = w.rest('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-2' });
  for (const res of [viaMcp, viaRest]) {
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'revert_partial');
    assert.equal(res.notRestored[0].cause, 'changed_since');
  }
  assert.equal(drafts(), 0);
  assert.equal(w.count(), n);
  // A person in their own act may still overwrite it (the screen never runs for a person's direct call).
  const row = w.rows('change_set = ?', c1)[0];
  const back = okOf(w.person('config_revert', { changeSet: c1, overwrite: [row.id], idempotencyKey: 'rv-p' }));
  assert.equal(back.restored[0].overwrote !== null, true);
});

// --- one verb call, one change set, through an automation firing (inOneChangeSet joins the open scope) -------

test('R2-3: a firing that publishes a default shared view records the view and the default it clears in ONE automation set', () => {
  const w = world();
  okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Alt Standard', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'v0' }));
  const v0 = w.rows("area = 'views'").at(-1).object;
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Sicht bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'create_saved_view', inputTemplate: { entityKind: 'contact', name: 'Auto Standard', filters: {}, columns: ['name'], shared: true, isDefault: true } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  const n = w.count();
  okOf(w.person('create_contact', { partyRole: 'customer', name: 'Probe Auslöser AG', idempotencyKey: 'c1' }));
  const fired = w.rows().slice(n);
  assert.equal(fired.length, 2, JSON.stringify(fired.map((r) => [r.object, r.op, r.source])));
  assert.deepEqual(new Set(fired.map((r) => r.change_set)).size, 1, 'one firing, one change set');
  for (const r of fired) {
    assert.equal(r.source, 'automation');
    assert.equal(r.source_ref, ruleId);
    assert.equal(r.seat, 'person');
  }
  const clearedRow = fired.find((r) => r.object === v0);
  assert.ok(clearedRow !== undefined, 'the default the firing cleared is recorded on that view');
  assert.equal(JSON.parse(clearedRow.before_json).isDefault, true);
  assert.equal(JSON.parse(clearedRow.after_json).isDefault, false);
});

test('R2-4: two workspaces: a default made in one records no row and clears nothing in the other (§H-TENANT of the side effects)', () => {
  const w = world();
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Andere Probe AG', 'ws-other-r2');
  const inOther = (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, ...input });
  okOf(inOther('create_saved_view', { entityKind: 'contact', name: 'Fremd Standard', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'o1' }));
  const otherRows = () => w.db.prepare('SELECT COUNT(*) AS n FROM config_change WHERE workspace_id = ?').get(other.workspaceId).n;
  const before = otherRows();
  okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Hier Standard', filters: {}, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'h1' }));
  assert.equal(otherRows(), before);
  const still = w.db.prepare('SELECT is_default AS d FROM saved_view WHERE workspace_id = ? AND name = ?').get(other.workspaceId, 'Fremd Standard');
  assert.equal(still.d, 1);
  assert.equal(w.rows("area = 'views'").length, 1, 'here: the one create, no foreign side effect');
});

// --- K1C-3 against the K1C-10 side-effect rows --------------------------------------------------------------

test('R2-5: the side-effect row of a cleared employee view is withheld from a seat that cannot list employee views', () => {
  const w = world();
  okOf(w.person('create_saved_view', { entityKind: 'employee', tableId: 'employees', name: 'Austritte', filters: { name: 'Probe Mustermann' }, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'e1' }));
  okOf(w.person('create_saved_view', { entityKind: 'employee', tableId: 'employees', name: 'Eintritte', filters: { name: 'Probe Musterfrau' }, columns: ['name'], shared: true, isDefault: true, idempotencyKey: 'e2' }));
  assert.equal(w.rows("area = 'views'").length, 3, 'two creates and the cleared default');
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'r2views');
  const history = okOf(settingsOnly('config_history', { area: 'views' }));
  assert.equal(history.changes.length, 0, JSON.stringify(history.changes));
  assert.equal(history.hidden, 3);
  assert.doesNotMatch(JSON.stringify(history), /Probe Muster/);
});

// --- the per-book key (K1C-9) ----------------------------------------------------------------------------------

test('R2-6: the rule digest is keyed per book: equal templates agree in one book, differ across books; the key reaches no answer', () => {
  const w = world();
  const template = { name: 'Probe Artikel', defaultUnitPriceMinor: 0 };
  const mk = (run, key, name, event = 'invoice.issued') =>
    okOf(run('create_automation_rule', { name, trigger: { event }, action: { tool: 'create_item', inputTemplate: template }, idempotencyKey: key }));
  mk(w.person, 'r1', 'Probe Regel Eins');
  // Another event: the same rule a second time is refused (G01 §2e), the template is what this probe compares.
  mk(w.person, 'r2', 'Probe Regel Zwei', 'invoice.sent');
  const other = mintWorkspace({ ...w.fx.deps, actor: 'studio' }, 'Zweite Probe AG', 'ws-key-r2');
  const inOther = (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'studio' }, { workspaceId: other.workspaceId, ...input });
  mk(inOther, 'o1', 'Probe Regel Fremd');
  const digestsOf = (ws) =>
    w.db
      .prepare("SELECT after_json FROM config_change WHERE workspace_id = ? AND area = 'automations' AND op = 'create' ORDER BY rowid")
      .all(ws)
      .map((r) => JSON.parse(r.after_json).inputTemplateDigest);
  const here = digestsOf(w.fx.workspaceId);
  const there = digestsOf(other.workspaceId);
  assert.equal(here.length, 2);
  assert.equal(here[0], here[1], 'one book, one key: equal templates compare equal');
  assert.notEqual(here[0], there[0], 'another book digests under its own key');
  const secret = w.db.prepare('SELECT secret FROM config_ledger_key WHERE workspace_id = ?').get(w.fx.workspaceId).secret;
  assert.equal(typeof secret, 'string');
  const answers = [
    w.person('config_history', {}),
    w.person('config_export', {}),
    w.person('list_automation_rules', {}),
    w.rest('studio', 'config_history', {}),
    w.mcp('studio', 'config_history', {}),
  ];
  for (const a of answers) assert.equal(JSON.stringify(a).includes(secret), false, 'the per-book key is in no read answer');
  // And the template text itself is in no ledger row.
  assert.doesNotMatch(JSON.stringify(w.rows("area = 'automations'")), /Probe Artikel/);
});

// --- US-G24.39 with the new key table ----------------------------------------------------------------------------

test('R2-7: a fresh book read through every K1 read and refused through the way back writes no ledger row and mints no key', () => {
  const w = world();
  const n = w.count();
  const k = w.keys();
  okOf(w.person('config_history', {}));
  okOf(w.person('config_resolve', { object: `settings.${WINDOW}` }));
  okOf(w.person('forms_list', {}));
  okOf(w.person('list_automation_rules', {}));
  okOf(w.person('config_export', {}));
  assert.equal(w.person('config_revert', { changeSet: 'cs_none', idempotencyKey: 'x' }).error, 'unknown_change_set');
  assert.equal(w.mcp('agent', 'config_revert', { changeSet: 'cs_none', idempotencyKey: 'y' }).error, 'unknown_change_set');
  assert.equal(w.count(), n);
  assert.equal(w.keys(), k);
});

// --- the Vorschlag a row names ------------------------------------------------------------------------------------

test('R2-8: a rule firing during the approval of an unrelated Vorschlag does not name that Vorschlag as its own', () => {
  const w = world();
  okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'journal.posted' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'auto_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  okOf(w.rest('studio', 'set_agent_dial', { capability: 'post', level: 'ask', idempotencyKey: 'dial' }));
  const acc = w.fx.accId;
  const drafted = w.mcp('agent', 'post_entry', {
    date: '2026-07-15', source: 'manual', lines: [{ account: acc('6500'), debit: 4200 }, { account: acc('1000'), credit: 4200 }], idempotencyKey: 'pe',
  });
  assert.equal(drafted.drafted, true, `control: the post dial at ask drafts the agent's entry: ${JSON.stringify(drafted)}`);
  const n = w.count();
  okOf(w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId }));
  const fired = w.rows().slice(n);
  assert.equal(fired.length, 1, JSON.stringify(fired));
  assert.equal(fired[0].source, 'automation');
  // The field was written by the rule's firing, not as the approval of the post_entry Vorschlag.
  assert.equal(fired[0].vorschlag, null, `the firing's row names the approved post_entry Vorschlag ${fired[0].vorschlag}`);
});

// --- the screen runs before the verb's own capability: does it answer a seat that may not revert? -------------

/** The agent's seat moved onto a custom role holding exactly `capabilities`. */
function agentSeated(w, capabilities, tag) {
  const role = okOf(w.person('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `role-${tag}` }));
  okOf(w.person('invite_member', { email: `${tag}@probe.example`, role: role.roleId, idempotencyKey: `inv-${tag}` }));
  const seat = okOf(w.person('list_members')).members.find((m) => m.actorId === 'agent');
  okOf(w.person('set_role', { memberId: seat.memberId, role: role.roleId }));
}

test('R2-9: an agent seat without manage_settings learns nothing of a change set through the revert screen', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.person('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  okOf(w.person('settings_set', { key: WINDOW, value: 13, idempotencyKey: 'p1' }));
  agentSeated(w, ['read_master_data'], 'r2noset');
  for (const res of [
    w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'a1' }),
    w.rest('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'a2' }),
  ]) {
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.notEqual(res.error, 'revert_partial', `the screen answered before the capability: ${JSON.stringify(res)}`);
    assert.doesNotMatch(JSON.stringify(res), /attention_window_days/, 'the refusal names no object of the set');
  }
  // And an unknown set reads the same as a known one (no existence oracle).
  const unknown = w.mcp('agent', 'config_revert', { changeSet: 'cs_none', idempotencyKey: 'a3' });
  const known = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'a4' });
  assert.equal(unknown.error, known.error);
});

// --- K1C-4's rationale against config_history's object filter ---------------------------------------------------

test('R2-10: config_history\'s object filter is no existence oracle for a field a seat may not read (as config_resolve is not)', () => {
  const w = world();
  okOf(w.person('define_field', { entityKind: 'employee', key: 'austritt', labelI18n: { 'de-CH': 'Austritt', en: 'Exit' }, type: 'text', idempotencyKey: 'f1' }));
  const settingsOnly = personSeated(w, ['manage_settings', 'read_master_data'], 'r2oracle');
  // Control: config_resolve refuses the same way for a field that exists and one that does not (K1C-4).
  const resolvedReal = settingsOnly('config_resolve', { object: 'fields.employee.austritt' });
  const resolvedNone = settingsOnly('config_resolve', { object: 'fields.employee.gibtsnicht' });
  assert.equal(resolvedReal.ok, false);
  assert.equal(resolvedReal.error, resolvedNone.error, 'control: config_resolve tells nothing');
  // Fixer (K1R2-3): the fix answers as config_resolve does (refused with the record kind's read right for both), the
  // critic's first remedy, so the two answers are compared whole rather than as two ok pages.
  const real = settingsOnly('config_history', { object: 'fields.employee.austritt' });
  const none = settingsOnly('config_history', { object: 'fields.employee.gibtsnicht' });
  assert.equal(real.changes?.length ?? 0, 0);
  assert.equal(real.ok, none.ok);
  assert.equal(real.error, none.error);
  assert.equal(real.hidden, none.hidden, `the hidden count tells the seat the field exists: ${real.hidden} against ${none.hidden}`);
});

// --- K1C-7 against a value moved outside the ledger ---------------------------------------------------------------

test('R2-11: a revert whose only row moved outside the ledger (a system pin) is refused before drafting, as the engine refuses it', () => {
  const w = world();
  okOf(w.person('settings_set', { key: WINDOW, value: 9, idempotencyKey: 'base' }));
  okOf(w.agent('settings_set', { key: WINDOW, value: 11, idempotencyKey: 'c1' }));
  const c1 = w.lastSet();
  // A system pin (an older build, an upgrade step) moves the value with no ledger row, stamped by the system.
  w.db.prepare("UPDATE workspace_setting SET value_json = '13', updated_by = 'system' WHERE workspace_id = ? AND key = ?").run(w.fx.workspaceId, WINDOW);
  // The engine: nothing restorable, revert_partial, nothing written.
  const engine = w.agent('config_revert', { changeSet: c1, idempotencyKey: 'rv-engine' });
  assert.equal(engine.error, 'revert_partial', JSON.stringify(engine));
  assert.equal(engine.notRestored[0].cause, 'changed_since');
  // The draft door must not queue a Vorschlag whose approval can only answer the same refusal (D202, K1C-7).
  const drafts = () => w.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND action_tool = 'config_revert'").get(w.fx.workspaceId).n;
  const viaDraft = w.mcp('agent', 'config_revert', { changeSet: c1, idempotencyKey: 'rv-mcp' });
  assert.equal(drafts(), 0, `a Vorschlag that can only fail was queued: ${JSON.stringify(viaDraft)}`);
  assert.equal(viaDraft.error, 'revert_partial');
});

// --- ruling R27 on the retry door (mutant N16 survives the slice) -------------------------------------------------

test('R2-12: the retry of a stuck run ledgers its configuration write with the rule as origin, as the firing does', () => {
  const w = world();
  const rule = okOf(w.person('create_automation_rule', {
    name: 'Probe Feld bei neuem Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'define_field', inputTemplate: { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text' } },
    idempotencyKey: 'r1',
  }));
  const ruleId = ruleIdOf(rule);
  // A process death between the claim and the settle leaves this row behind (synthetic, written by hand).
  const input = { entityKind: 'contact', key: 'retry_probe', labelI18n: { 'de-CH': 'Probe', en: 'Probe' }, type: 'text', idempotencyKey: 'auto-retry-probe' };
  w.db
    .prepare(
      `INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json)
       VALUES ('arun_probe', ?, ?, 'contact.created', 'probe-ref', 'running', 'define_field', ?, NULL, 'studio', '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))`,
    )
    .run(w.fx.workspaceId, ruleId, JSON.stringify(input));
  const n = w.count();
  const retried = okOf(w.person('retry_automation_run', { runId: 'arun_probe', idempotencyKey: 'rt' }));
  assert.equal(retried.status, 'ok', JSON.stringify(retried));
  const rows = w.rows().slice(n);
  assert.deepEqual(rows.map((x) => [x.object, x.source, x.source_ref, x.actor]), [['fields.contact.retry_probe', 'automation', ruleId, 'studio']]);
});
