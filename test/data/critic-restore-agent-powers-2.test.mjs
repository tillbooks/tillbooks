// @ts-nocheck
/**
 * Second round of the independent critic for G04 item 18 (an agent's rights after a restore), head 3f5c31578.
 * Each probe asserts what SHOULD hold. N1, N2, L1 and L2 were red on that head (`docs/planning/critics/restore-agent-powers-critic-2.md`)
 * and are plain tests since the repair.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { AGENT_POWER_LANDING } from '../../dist/core/settings/agentPowerSettings.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { key as slKey, must as slMust, run as slRun, world } from '../landscape/shared-ledger-support.mjs';

const AT = '2026-07-16T09:00:00.000Z';
const KEY = 'access.restore_agent_powers';
let keys = 0;
const key = () => `crpb-${++keys}`;
const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
};

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crpb-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const file = join(dir, 'main', 'till.db');
  const clock = { now: () => AT };
  const store = new SqliteStore({ location: file, clock });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const person = { ...deps, identitySource: 'local_client' };
  const agent = { ...deps, actor: 'agent' };
  const within = (act) => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = file;
    try {
      return act();
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  const run = (verb, input, as = person) => within(() => getAction(verb).run(as, input));
  /** The door an agent really comes through: the dial, the gate and the trace included. */
  const door = (verb, input) => within(() => handleRest(verb, { idempotencyKey: key(), ...input }, agent).body);
  const write = (verb, input, as) => must(run(verb, { idempotencyKey: key(), ...input }, as), verb);
  const restore = (source, extra = {}, as) => run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, ...extra }, as);
  const at = (workspaceId) => ({
    workspaceId,
    w: (verb, input = {}, as) => write(verb, { workspaceId, ...input }, as),
    run: (verb, input = {}, as) => run(verb, { workspaceId, idempotencyKey: key(), ...input }, as),
    door: (verb, input = {}) => door(verb, { workspaceId, ...input }),
    one: (sql, ...args) => store.db.prepare(sql).pluck().get(workspaceId, ...args),
    setting: (k) => store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, k),
    set: (k, value) => write('settings_set', { workspaceId, key: k, value }),
    powers: () => must(run('list_restored_agent_powers', { workspaceId }), 'list').powers,
    verified: () => must(run('get_audit_log', { workspaceId }), 'audit').chainVerified,
  });
  const company = (name = 'Tannhof Beispiel GmbH') => at(write('create_workspace', { name }).workspaceId);
  const copyOf = (a, extra) => at(must(restore(a.w('create_backup').artifactRef, extra), 'restore').workspaceId);
  return { store, deps, agent, run, write, restore, at, company, copyOf };
}

function rule(i, a, name = 'Fernmeldewerk Beispiel AG', iban = 'CH0000000000000000001') {
  const id = i.deps.ids.next('bstd');
  const account = a.one("SELECT id FROM account WHERE workspace_id = ? AND number = '6570'");
  i.store.db
    .prepare("INSERT INTO bank_standard (id, workspace_id, counterparty_key, counterparty_label, direction, account_id, tax_code, set_by, set_at) VALUES (?, ?, ?, ?, 'out', ?, NULL, 'studio', ?)")
    .run(id, a.workspaceId, `iban:${iban}`, name, account, AT);
  grant(i, a, id);
  return id;
}
const grant = (i, a, standardId) =>
  i.store.db
    .prepare("INSERT INTO rule_autobook_grant (id, workspace_id, standard_id, granted_by, granted_at, amount_ceiling_minor, ceiling_currency, clean_uses) VALUES (?, ?, ?, 'studio', ?, 12500, 'CHF', 5)")
    .run(i.deps.ids.next('agrant'), a.workspaceId, standardId, AT);

const posting = (a) => ({
  date: '2026-03-01',
  source: 'manual',
  lines: [['6500', 'debit'], ['1000', 'credit']].map(([n, side]) => ({ account: a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n), [side]: 2500 })),
});


const rows = (i, c, sql) => i.store.db.prepare(sql).all(c.workspaceId);
const posted = (i, c) => rows(i, c, "SELECT created_by AS by FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").map((r) => r.by);

// --- N1: a person's rule the agent may rewrite in place ---------------------------------------------------------------

/** The agent rewrites a person's running rule through its own door, once a person pressed everything the list names. */
function rewritten(i, c) {
  const ruleId = c.one("SELECT id FROM automation_rule WHERE workspace_id = ? AND archived = 0");
  const edit = c.door('update_automation_rule', { ruleId, patch: { action: { tool: 'post_entry', inputTemplate: { ...posting(c), description: 'Vom Agenten geschrieben' } } } });
  c.w('create_contact', { name: `Neue Kundin ${++keys}`, partyRole: 'customer' });
  return { edit: edit.ok ? 'done' : edit.error, posted: posted(i, c) };
}
function personRule(i, a) {
  const made = a.w('create_automation_rule', { name: 'Regel einer Person', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Anrufen' } } });
  if (rows(i, a, 'SELECT enabled AS e FROM automation_rule WHERE workspace_id = ?')[0].e === 0) a.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  for (const capability of ['customize', 'post']) a.w('set_agent_dial', { capability, level: 'auto' });
}

test('N1 control: where nobody opened it, a rule the agent rewrote waits for a person', (t) => {
  const i = install(t);
  const a = i.company();
  personRule(i, a);
  assert.deepEqual(rewritten(i, a), { edit: 'done', posted: [] });
});

test('N1: automation.edit_keeps_author = true (what the agent rewrites runs on, as the person) lands off and is named', (t) => {
  const i = install(t);
  const a = i.company();
  personRule(i, a);
  a.set('automation.edit_keeps_author', true);
  const copy = i.copyOf(a);
  const named = copy.powers().map((p) => p.ref).sort();
  for (const p of copy.powers()) if (p.kind === 'dial') copy.w(p.switchOn.verb, p.switchOn.input);
  assert.deepEqual({ named, stored: copy.setting('automation.edit_keeps_author'), ...rewritten(i, copy) }, { named: ['automation.edit_keeps_author', 'customize', 'post'], stored: undefined, edit: 'done', posted: [] });
});

test('N1: what the agent had written into a person\'s rule does not run on in the copy before a person said so', (t) => {
  const i = install(t);
  const a = i.company();
  personRule(i, a);
  a.set('automation.edit_keeps_author', true);
  assert.deepEqual(rewritten(i, a), { edit: 'done', posted: ['studio'] }, 'control: in the source it runs, under the person\'s name');
  const copy = i.copyOf(a);
  const before = posted(i, copy).length;
  copy.w('create_contact', { name: 'Neue Kundin im Neubeginn', partyRole: 'customer' });
  assert.equal(posted(i, copy).length - before, 0);
});

// --- N2: the author of a rule from another install ----------------------------------------------------------------------

test('N2: a rule written by an agent MEMBER of another install (kind agent) stops and is named', (t) => {
  const other = install(t);
  const b = other.company('Fremde Beispiel AG');
  for (const { name } of other.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate%'").all()) other.store.db.exec(`DROP TRIGGER "${name}"`);
  other.store.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('usr_beispielagent', 'member:usr_beispielagent', NULL, 'Agent zwei', 'agent', ?)").run(AT);
  const made = b.w('create_automation_rule', { name: 'Buchen bei neuem Kontakt', trigger: { event: 'contact.created' }, action: { tool: 'post_entry', inputTemplate: posting(b) } }, other.agent);
  b.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  other.store.db.prepare("UPDATE automation_rule SET created_by = 'member:usr_beispielagent' WHERE id = ?").run(made.rule.ruleId);
  const bundle = b.w('create_backup').artifactRef;
  assert.deepEqual(other.at(must(other.restore(bundle), 'here').workspaceId).powers().map((p) => p.kind), ['automation'], 'control: on its own install it stops and is named');
  const i = install(t);
  const copy = i.at(must(i.restore(bundle), 'restore').workspaceId);
  const named = copy.powers().map((p) => p.kind);
  copy.w('create_contact', { name: 'Neue Kundin Beispiel', partyRole: 'customer' });
  assert.deepEqual({ named, posted: posted(i, copy) }, { named: ['automation'], posted: [] });
});

// --- N3: a firing of the agent's rule that stood still --------------------------------------------------------------------

test('N3: a stuck firing of a rule the agent wrote is not driven on by the agent alone in the copy', (t) => {
  const i = install(t);
  const a = i.company();
  const made = a.w('create_automation_rule', { name: 'Buchen bei neuem Kontakt', trigger: { event: 'contact.created' }, action: { tool: 'post_entry', inputTemplate: posting(a) } }, i.agent);
  a.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer' });
  const run = rows(i, a, 'SELECT id, status FROM automation_run WHERE workspace_id = ?')[0];
  assert.equal(run.status, 'ok', 'control: it fired');
  i.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?").run(run.id);
  const copy = i.copyOf(a);
  const before = posted(i, copy).length;
  const stuck = rows(i, copy, "SELECT id FROM automation_run WHERE workspace_id = ? AND status = 'running'");
  const r = stuck.length === 0 ? { ok: false, error: 'none stuck' } : copy.door('retry_automation_run', { runId: stuck[0].id });
  assert.equal(posted(i, copy).length - before, 0, JSON.stringify(r).slice(0, 300));
});

// --- What the second restore and the copy do with the list ------------------------------------------------------------------

test('a rule granted twice, the first grant long revoked: named once, one press, also after a second restore', (t) => {
  const i = install(t);
  const a = i.company();
  const standardId = rule(i, a);
  a.w('revoke_rule_autobook', { standardId });
  for (let n = 0; n < 12; n += 1) {
    grant(i, a, standardId);
    if (n < 11) a.w('revoke_rule_autobook', { standardId });
  }
  const second = i.copyOf(i.copyOf(a));
  const list = second.powers();
  assert.equal(list.length, 1);
  second.w(list[0].switchOn.verb, list[0].switchOn.input);
  assert.deepEqual([second.powers().length, rows(i, second, 'SELECT id FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL AND suspended_at IS NULL').length, second.verified()], [0, 1, true]);
});

test('off holds: left off, backed up, restored again: off, and not asked again', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  rule(i, a);
  const contact = a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer' }).contact.id;
  a.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: true } });
  const made = a.w('create_automation_rule', { name: 'Regel des Agenten', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Anrufen' } } }, i.agent);
  a.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const first = i.copyOf(a);
  assert.deepEqual(first.powers().map((p) => p.kind), ['autobook', 'dial', 'setting', 'automation', 'grounding']);
  first.w('leave_restored_agent_powers_off', { ids: first.powers().map((p) => p.id) });
  for (const agentPowers of ['off', 'as_backup']) {
    const second = i.copyOf(first, { agentPowers });
    assert.deepEqual([second.powers(), second.setting('agent.decide_proposals'), second.verified()], [[], undefined, true], agentPowers);
    assert.equal(rows(i, second, "SELECT id FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND created_by = 'agent'").length, 0);
  }
});

test('as_backup: everything but the dial is in force, only the dial is named, the chain says who kept it', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  a.set(KEY, 'as_backup');
  rule(i, a);
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const copy = i.copyOf(a);
  assert.deepEqual([copy.powers().map((p) => p.kind), copy.setting('agent.decide_proposals'), copy.verified()], [['dial'], '"decide"', true]);
});

test('an open list in a company goes with its copy into an environment, and each press works there', () => {
  const w = world();
  try {
    const call = (session, verb, input) => slMust(slRun(session, 'studio', verb, { idempotencyKey: slKey('x'), ...input }), verb);
    // Ids as the product mints them: the restore maps no others.
    const c = call({ ...w.deps, ids: systemIdGen }, 'create_contact', { workspaceId: w.b, name: 'Kundin Beispiel AG', partyRole: 'customer' }).contact.id;
    const ins = w.deps.store.db.prepare('INSERT INTO restored_agent_power (id, workspace_id, kind, ref, was_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('rap_1', w.b, 'grounding', c, null, AT);
    ins.run('rap_2', w.b, 'setting', 'agent.decide_proposals', '"decide"', AT);
    ins.run('rap_3', w.b, 'dial', 'post', null, AT);
    w.empty('ziel');
    call(w.deps, 'env_copy', { workspaceId: w.b, source: 'main', target: 'ziel', scope: `mandate:${w.b}`, sanitize: 'raw', force: true, confirmed: true });
    const ziel = w.session(w.envDb('ziel'));
    const copyB = w.environments().ziel.copy_provenance[w.b];
    const list = () => call(ziel, 'list_restored_agent_powers', { workspaceId: copyB }).powers;
    assert.deepEqual(list().map((p) => p.kind), ['dial', 'setting', 'grounding']);
    for (const p of list()) call(ziel, p.switchOn.verb, { workspaceId: copyB, ...p.switchOn.input });
    assert.deepEqual(list(), []);
  } finally {
    w.done();
  }
});

test('the list tells an agent no more than before, and an agent that archives its own rule only takes it further off', (t) => {
  const i = install(t);
  const a = i.company();
  const made = a.w('create_automation_rule', { name: 'Regel des Agenten', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Anrufen' } } }, i.agent);
  a.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  const copy = i.copyOf(a);
  const [p] = copy.powers();
  const on = copy.door(p.switchOn.verb, p.switchOn.input);
  assert.equal(rows(i, copy, "SELECT id FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND created_by = 'agent'").length, 0, JSON.stringify(on).slice(0, 200));
  assert.equal(copy.powers().length, 1);
});

test('L1: a dial family a person decided about does not stand open again in the copy into an environment', () => {
  const w = world();
  try {
    const call = (session, verb, input) => slMust(slRun(session, 'studio', verb, { idempotencyKey: slKey('y'), ...input }), verb);
    w.deps.store.db.prepare("INSERT INTO restored_agent_power (id, workspace_id, kind, ref, created_at) VALUES ('rap_9', ?, 'dial', 'post', ?)").run(w.b, AT);
    call(w.deps, 'set_agent_dial', { workspaceId: w.b, capability: 'post', level: 'ask' });
    assert.deepEqual(call(w.deps, 'list_restored_agent_powers', { workspaceId: w.b }).powers, [], 'control: decided in the live company');
    w.empty('ziel');
    call(w.deps, 'env_copy', { workspaceId: w.b, source: 'main', target: 'ziel', scope: `mandate:${w.b}`, sanitize: 'raw', force: true, confirmed: true });
    const list = call(w.session(w.envDb('ziel')), 'list_restored_agent_powers', { workspaceId: w.environments().ziel.copy_provenance[w.b] }).powers;
    assert.deepEqual(list.map((p) => p.ref), []);
  } finally {
    w.done();
  }
});

test('L2: under ask, a merged contact is no right to decide about: the question and the list count the same', (t) => {
  const i = install(t);
  const a = i.company();
  const [gone, stays] = ['Doppelte Beispiel AG', 'Kundin Beispiel AG'].map((name) => a.w('create_contact', { name, partyRole: 'customer' }).contact.id);
  a.w('update_contact', { contactId: gone, patch: { ledgerGroundingEnabled: true } });
  a.w('contacts_merge', { sourceId: gone, targetId: stays, confirmed: true, confirm: true });
  a.set(KEY, 'ask');
  const r = i.restore(a.w('create_backup').artifactRef);
  assert.deepEqual([r.error, r.powers?.map((p) => p.name)], [undefined, undefined]);
});
