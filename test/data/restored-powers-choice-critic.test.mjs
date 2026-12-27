// @ts-nocheck
/** Critic probes for G04 item 18, option C (written against b6baa1328b by a non-author; C-L by the repair; R2-* against 3c434bb3ef). SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { applyRestoredAgentPowers } from '../../dist/core/data/restoredPowerChoices.js';
import { capabilityPort } from '../../dist/core/access/capability.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const AT = '2026-07-16T09:00:00.000Z';
const CEILING = 'rules.autobook_typed_ceiling';
let keys = 0;
const key = () => `rpc-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 900)}`);
  return r;
}

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rpc-'));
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
  const at = (workspaceId) => ({
    workspaceId,
    run: (verb, input = {}, as) => run(verb, { workspaceId, idempotencyKey: key(), ...input }, as),
    w: (verb, input = {}, as) => must(run(verb, { workspaceId, idempotencyKey: key(), ...input }, as), verb),
    apply: (choices, idempotencyKey = key(), as) => run('apply_restored_agent_powers', { workspaceId, choices, idempotencyKey }, as),
    one: (sql, ...args) => store.db.prepare(sql).pluck().get(workspaceId, ...args),
    all: (sql, ...args) => store.db.prepare(sql).all(workspaceId, ...args),
    setting: (k) => store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, k),
    list: (input = {}, as) => run('list_restored_agent_powers', { workspaceId, ...input }, as),
    powers: () => must(run('list_restored_agent_powers', { workspaceId }), 'list').powers,
  });
  const restore = (source, extra = {}, as) => run('restore_backup', { source, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: key(), ...extra }, as);
  return { store, deps, person, agent, within, run, at, restore, count: (table) => store.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() };
}

/** A company with one right of each kind. `ids` are the names the question before a restore uses. */
function company(i) {
  const a = i.at(must(i.run('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: key() }), 'company').workspaceId);
  a.w('settings_set', { key: 'agent.decide_proposals', value: 'decide' });
  a.w('settings_set', { key: 'rules.autobook_amount_headroom', value: 300 });
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const contact = a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer', address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } }).contact.id;
  a.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: true } });
  const quiet = a.w('create_contact', { name: 'Lieferant Beispiel GmbH', partyRole: 'vendor' }).contact.id;
  const acc = (number) => a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', number);
  const bankRule = (label, iban, granted) => {
    const id = i.deps.ids.next('bstd');
    i.store.db
      .prepare('INSERT INTO bank_standard (id, workspace_id, counterparty_key, counterparty_label, direction, account_id, tax_code, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
      .run(id, a.workspaceId, `iban:${iban}`, label, 'out', acc('6570'), 'studio', AT);
    if (granted)
      i.store.db
        .prepare("INSERT INTO rule_autobook_grant (id, workspace_id, standard_id, granted_by, granted_at, amount_ceiling_minor, ceiling_currency, clean_uses) VALUES (?, ?, ?, 'studio', ?, 12500, 'CHF', 5)")
        .run(i.deps.ids.next('agrant'), a.workspaceId, id, AT);
    return id;
  };
  const autobook = bankRule('Fernmeldewerk Beispiel AG', 'CH0000000000000000001', true);
  const unearned = bankRule('Druckhaus Muster GmbH', 'CH0000000000000000002', false);
  const vorlage = (label) =>
    a.w('set_bank_standard', {
      scope: 'manual',
      label,
      legs: [
        { accountId: acc('6000'), taxCode: null, side: 'debit', amount: { kind: 'ask', label } },
        { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
      ],
    }).standard.id;
  const schedule = a.w('set_vorlage_schedule', { vorlageId: vorlage('Miete'), every: 'month', anchorDay: 5, start: '2026-08-01', mode: 'post', asks: { 0: 250000 } }).schedule.scheduleId;
  // As if nobody could say who wrote it: that is what makes a restore stop it.
  i.store.db.pragma('ignore_check_constraints = ON');
  const freeze = i.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'vorlage_schedule'").all();
  for (const f of freeze) i.store.db.exec(`DROP TRIGGER ${f.name}`);
  i.store.db.prepare('UPDATE vorlage_schedule SET content_by = NULL WHERE workspace_id = ?').run(a.workspaceId);
  for (const f of freeze) i.store.db.exec(f.sql);
  i.store.db.pragma('ignore_check_constraints = OFF');
  const newVorlage = vorlage('Leasing');
  const series = a.w('create_recurring_schedule', { contactId: contact, name: 'Wartung', lines: [{ description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2026-08-01', autoIssue: true }, i.agent).schedule.id;
  const ruleOf = (name) => ({ name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: name } } });
  const automation = a.w('create_automation_rule', ruleOf('Begrüssen'), i.agent).rule.ruleId;
  a.w('enable_automation_rule', { ruleId: automation });
  return { a, contact, quiet, autobook, unearned, schedule, newVorlage, series, automation };
}

const backup = (a) => a.w('create_backup').artifactRef;
const copyOf = (i, a, extra) => {
  const r = must(i.restore(backup(a), extra), 'restore');
  return { r, c: i.at(r.workspaceId) };
};
const live = (c) => c.all('SELECT amount_ceiling_minor AS ceiling, computed_ceiling_minor AS computed, granted_by AS by FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL AND suspended_at IS NULL');
const settled = (c, kind) => c.all('SELECT settled_as AS as_, settled_json AS value FROM restored_agent_power WHERE workspace_id = ? AND kind = ? ORDER BY rowid', kind).map((r) => [r.as_, r.value]);
const outcome = (items) => items.map((x) => (x.ok ? x.as : x.refusal.error));
const of = (c, kind) => c.powers().find((p) => p.kind === kind);

test('C-A a replayed restore must not switch on what a person has left off since', (t) => {
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const input = { agentPowerChoices: [{ kind: 'series', ref: w.series, on: true }, { kind: 'grounding', ref: w.contact, on: true }, { kind: 'automation', ref: w.automation, on: true }, { kind: 'autobook', ref: w.autobook, on: true }, { kind: 'schedule', ref: w.schedule, on: true }, { kind: 'setting', ref: 'agent.decide_proposals', on: true, value: 'decide' }], idempotencyKey: 'crash' };
  const recall = i.store.recallIdempotent;
  i.store.recallIdempotent = function (ws, k, verb) {
    if (verb === 'apply_restored_agent_powers') throw new Error('gone');
    return recall.call(this, ws, k, verb);
  };
  try { i.restore(bundle, input); } catch {}
  delete i.store.recallIdempotent;
  const c = i.at(i.store.db.prepare("SELECT id FROM workspace WHERE name = 'Kopie Beispiel'").pluck().get());
  must(i.run('leave_restored_agent_powers_off', { workspaceId: c.workspaceId, ids: c.powers().map((p) => p.id), idempotencyKey: key() }), 'leave off');
  assert.equal(c.powers().length, 0);
  // The person's word on its own page, stricter than what the first call said.
  c.w('settings_set', { key: 'agent.decide_proposals', value: 'reject' });
  const again = must(i.restore(bundle, input), 'again');
  t.diagnostic(JSON.stringify([outcome(again.agentPowerChoices), c.setting('agent.decide_proposals')]));
  assert.equal(c.one('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ?'), 0, 'the Serie issues by itself again');
  assert.equal(c.one("SELECT enabled FROM automation_rule WHERE workspace_id = ? AND name = 'Begrüssen'"), 0);
  assert.equal(c.one("SELECT ledger_grounding_enabled FROM contact WHERE workspace_id = ? AND name = 'Kundin Beispiel AG'"), 0);
});

test('C-B one Dauerbuchung under two names in one call is the same right twice', (t) => {
  const i = install(t);
  const w = company(i);
  const vorlage = w.a.one('SELECT series_id FROM vorlage_schedule WHERE workspace_id = ?');
  const value = { every: 'month', anchorDay: 20, start: '2026-08-01', asks: { 0: 999900 } };
  const r = i.restore(backup(w.a), { agentPowerChoices: [{ kind: 'schedule', ref: w.schedule, on: true }, { kind: 'schedule', ref: vorlage, on: true, value }] });
  t.diagnostic('before: ' + JSON.stringify(r.ok ? outcome(r.agentPowerChoices) : r.problems));
  const off = i.restore(backup(w.a), { agentPowerChoices: [{ kind: 'schedule', ref: w.schedule, on: false }, { kind: 'schedule', ref: vorlage, on: true, value }] });
  t.diagnostic('off and on: ' + JSON.stringify(off.ok ? outcome(off.agentPowerChoices) : off.problems));
  const { c } = copyOf(i, w.a);
  const mine = c.one("SELECT series_id FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active'");
  const items = must(c.apply([{ id: of(c, 'schedule').id }, { kind: 'schedule', ref: mine, value }]), 'apply').items;
  const live = c.all("SELECT anchor_day AS day, asks_json AS asks FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active'");
  t.diagnostic('after: ' + JSON.stringify([outcome(items), live, settled(c, 'schedule')]));
  assert.equal(items.filter((x) => x.ok).length, 1, 'both told as on, one stands');
});

test('C-C a refused choice goes through under the same key once the reason is gone', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  c.w('settings_set', { key: 'rules.autobook', value: 'off' });
  const id = of(c, 'autobook').id;
  assert.deepEqual(outcome(must(c.apply([{ id }], 'k'), '1').items), ['autobook_off']);
  c.w('settings_set', { key: 'rules.autobook', value: 'offer' });
  assert.deepEqual(outcome(must(c.apply([{ id }], 'k'), '2').items), ['on']);
  assert.equal(live(c).length, 1);
});

test('C-D everything offered as not blocked goes through', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const bad = [];
  for (const kind of ['setting', 'dial', 'series', 'automation', 'grounding'])
    for (const p of must(c.list({ addable: kind, limit: 200 }), kind).addable) {
      if (p.blocked) continue;
      for (const value of kind === 'setting' ? (p.wider ?? []) : [undefined]) {
        const [x] = must(c.apply([{ kind, ref: p.ref, ...(value === undefined ? {} : { value }) }]), 'x').items;
        if (!x.ok || x.as !== 'on') bad.push([kind, p.ref, p.now, value, x.as ?? x.refusal]);
      }
    }
  t.diagnostic(JSON.stringify(bad).slice(0, 3000));
  assert.deepEqual(bad, []);
});

test('C-E a member: blocked says what the call would say', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const { roleId } = c.w('define_role', { name: 'Leitung Beispiel', capabilities: ['read_master_data', 'read_sales', 'read_automations', 'manage_settings', 'post'] });
  const { token } = c.w('invite_member', { email: 'v.b@muster.example', role: roleId });
  const vera = { ...i.deps, actor: 'vera' };
  must(i.run('accept_invite', { token, idempotencyKey: key() }, vera), 'accept');
  const bad = [];
  for (const p of must(c.list({ addable: 'setting', limit: 200 }, vera), 'l').addable) {
    const value = (p.wider ?? [])[0];
    if (value === undefined) continue;
    const [x] = must(c.apply([{ kind: 'setting', ref: p.ref, value }], key(), vera), 'x').items;
    if (x.ok !== (p.blocked === undefined)) bad.push([p.ref, p.blocked?.error, x.ok ? 'ok' : x.refusal.error]);
  }
  t.diagnostic(JSON.stringify(bad));
  assert.deepEqual(bad, []);
});

test('C-F ceilings: huge, zero, fractional, null, text, currency, earned', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const id = of(c, 'autobook').id;
  for (const value of [0, -1, 1.5, null, '100', 1e21, NaN, {}, true]) assert.deepEqual(outcome(must(c.apply([{ id, value }]), 'v').items), ['agent_power_choices_invalid'], String(value));
  assert.equal(live(c).length, 0);
  assert.deepEqual(outcome(must(c.apply([{ kind: 'setting', ref: CEILING, value: 'up_to_earned' }, { id, value: 12501 }]), 'o').items), ['left_off', 'autobook_ceiling_above_earned']);
  assert.deepEqual(outcome(must(c.apply([{ id, value: 12500 }]), 'o').items), ['on']);
  assert.deepEqual(settled(c, 'autobook'), [['on', null]]);
  const std = c.one('SELECT standard_id FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL');
  assert.deepEqual(outcome(must(c.apply([{ kind: 'autobook', ref: std, value: 99 }]), 'o').items), ['autobook_already_granted']);
  assert.equal(live(c)[0].ceiling, 12500);
});

test('C-G an older backup without a newer column refuses an unknown right by name', async (t) => {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE workspace (id TEXT); CREATE TABLE workspace_setting (workspace_id TEXT, key TEXT, value_json TEXT); CREATE TABLE contact (id TEXT, workspace_id TEXT, name TEXT); CREATE TABLE bank_standard (id TEXT, workspace_id TEXT)');
  const { checkPowerChoices } = await import('../../dist/core/data/restoredPowerChoices.js');
  const i = install(t);
  for (const kind of ['grounding', 'autobook', 'schedule', 'series', 'automation']) {
    let r;
    try { r = checkPowerChoices(i.store, db, 'ws', [{ kind, ref: 'x', on: true }]); } catch (e) { r = { threw: e.message }; }
    t.diagnostic(kind + ' ' + JSON.stringify(r));
    assert.equal(r.threw, undefined);
  }
});

test('C-H a released Vorschlag carries neither the verb, nor a typed ceiling, nor choices', async (t) => {
  const { enqueueDraftedAction } = await import('../../dist/core/agent/draftedActions.js');
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const { c } = copyOf(i, w.a);
  const ctx = makeContext(i.store, { workspaceId: c.workspaceId, actor: 'agent', clock: i.deps.clock, ids: i.deps.ids, capabilities: capabilityPort(i.store, c.workspaceId, 'agent') });
  const state = () => JSON.stringify([live(c), c.powers().length, i.count('workspace')]);
  const before = state();
  const std = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND counterparty_label = 'Druckhaus Muster GmbH'");
  for (const [toolName, input] of [
    ['apply_restored_agent_powers', { choices: [{ id: of(c, 'grounding').id }] }],
    ['switch_on_restored_autobook', { id: of(c, 'autobook').id, ceilingMinor: 5 }],
    ['grant_rule_autobook', { standardId: std, ceilingMinor: 5 }],
    ['restore_backup', { source: bundle, newWorkspaceName: 'X', confirmed: true, agentPowerChoices: [{ kind: 'grounding', ref: w.contact, on: true }] }],
  ]) {
    const q = i.within(() => enqueueDraftedAction(ctx, { actionTool: toolName, payload: { workspaceId: c.workspaceId, idempotencyKey: toolName, ...input }, dialCapability: 'post', idempotencyKey: key() }));
    const id = q.actionId ?? q.action?.id ?? q.action?.actionId;
    const r = id === undefined ? q : c.run('approve_drafted_action', { actionId: id });
    t.diagnostic(toolName + ' ' + JSON.stringify(q).slice(0, 160) + ' => ' + JSON.stringify(r).slice(0, 260));
    assert.notEqual(r.ok, true, toolName);
  }
  assert.equal(state(), before);
});

test('C-I two windows, two keys, two ceilings: one grant, the second is refused', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const row = of(c, 'autobook');
  const second = new SqliteStore({ location: i.store.db.name, clock: i.deps.clock });
  t.after(() => second.close());
  const other = { ...i.person, store: second };
  assert.deepEqual(outcome(must(c.apply([{ id: row.id, value: 100 }]), 'one').items), ['on']);
  assert.deepEqual(outcome(must(c.apply([{ id: row.id, value: 900 }], key(), other), 'two').items), ['restored_power_not_open']);
  assert.deepEqual(outcome(must(c.apply([{ kind: 'autobook', ref: row.ref, value: 900 }], key(), other), 'three').items), ['autobook_already_granted']);
  assert.deepEqual(live(c).map((g) => g.ceiling), [100]);
});

test('C-J a value between the strictest and the open end gives more and is told so', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  c.w('settings_set', { key: 'rules.autobook_derived_keys', value: 'off' });
  const p = must(c.list({ addable: 'setting', search: 'rules.autobook_derived_keys' }), 'l').addable[0];
  const [x] = must(c.apply([{ kind: 'setting', ref: p.ref, value: 'bank_fees' }]), 'x').items;
  t.diagnostic(JSON.stringify([p.wider, x]));
  assert.equal(x.as, 'on');
});

test('C-K end to end: a backup from before contact.merged_into_id, a contact added', async (t) => {
  const { default: Database } = await import('better-sqlite3');
  const { createHash } = await import('node:crypto');
  const { readFileSync, writeFileSync } = await import('node:fs');
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const file = join(bundle, 'data.sqlite');
  const db = new Database(file);
  for (const o of db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','index','view') AND sql LIKE '%merged_into_id%'").all()) db.exec(`DROP ${o.type} "${o.name}"`);
  db.exec('ALTER TABLE contact DROP COLUMN merged_into_id');
  const rows = db.prepare('SELECT * FROM contact').all();
  db.close();
  i.store.db.prepare("UPDATE backups SET storage_ref = 'elsewhere'").run();
  const m = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  t.diagnostic(Object.keys(m).join() + ' ' + JSON.stringify(m.tables?.contact) + ' rows ' + rows.length);
  const bytes = readFileSync(file);
  m.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  m.tables.contact.sha256 = createHash('sha256').update(JSON.stringify(rows.map((r) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]]))))).digest('hex');
  delete m.schemaShape;
  delete m.schemaFingerprint;
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(m, null, 2));
  for (const extra of [{}, { agentPowerChoices: [{ kind: 'grounding', ref: w.quiet, on: true }] }]) {
    let r;
    try { r = i.restore(bundle, extra); } catch (e) { r = { threw: e.message }; }
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  }
});

test('C-L a restore that broke off: the same call finishes an added right nobody touched, and leaves one somebody has decided since', (t) => {
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const input = {
    agentPowerChoices: [{ kind: 'grounding', ref: w.quiet, on: true }, { kind: 'setting', ref: 'agent.approve_on_owner_word', on: true, value: 'on' }, { kind: 'grounding', ref: w.contact, on: true }],
    idempotencyKey: 'crash-2',
  };
  const recall = i.store.recallIdempotent;
  i.store.recallIdempotent = function (ws, k, verb) {
    if (verb === 'apply_restored_agent_powers') throw new Error('gone');
    return recall.call(this, ws, k, verb);
  };
  try { i.restore(bundle, input); } catch {}
  delete i.store.recallIdempotent;
  const c = i.at(i.store.db.prepare("SELECT id FROM workspace WHERE name = 'Kopie Beispiel'").pluck().get());
  c.w('settings_set', { key: 'agent.approve_on_owner_word', value: 'on' });
  c.w('settings_set', { key: 'agent.approve_on_owner_word', value: 'off' });
  const [quiet, word, listed] = must(i.restore(bundle, input), 'again').agentPowerChoices;
  assert.deepEqual([quiet.ok, listed.ok], [true, true]);
  assert.equal(word.refusal.error, 'restored_power_not_open');
  assert.equal(c.setting('agent.approve_on_owner_word'), '"off"');
  assert.equal(c.one("SELECT ledger_grounding_enabled FROM contact WHERE workspace_id = ? AND name = 'Lieferant Beispiel GmbH'"), 1);
});

// ---- Round 2, against 3c434bb3ef ----

/** A restore that breaks off after its transaction and before any choice: the copy, and the same call again. */
function brokenOff(i, a, input) {
  const bundle = backup(a);
  const recall = i.store.recallIdempotent;
  i.store.recallIdempotent = function (ws, k, verb) {
    if (verb === 'apply_restored_agent_powers') throw new Error('gone');
    return recall.call(this, ws, k, verb);
  };
  try { i.restore(bundle, input); } catch {}
  delete i.store.recallIdempotent;
  const c = i.at(i.store.db.prepare("SELECT id FROM workspace WHERE name = 'Kopie Beispiel'").pluck().get());
  return { c, again: (extra = {}, as) => i.restore(bundle, { ...input, ...extra }, as) };
}

/** Rights the source has off, one of each kind that can be added without having been earned. */
function offInSource(i, w) {
  const series = w.a.w('create_recurring_schedule', { contactId: w.contact, name: 'Hosting', lines: [{ description: 'Hosting', unitPriceMinor: 5000 }], interval: 'monthly', anchorDate: '2026-08-01', autoIssue: false }).schedule.id;
  const automation = w.a.w('create_automation_rule', { name: 'Nachfassen', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Nachfassen' } } }, i.agent).rule.ruleId;
  return { series, automation };
}

for (const [kind, name] of [['grounding', 'a contact'], ['automation', 'an automation rule'], ['series', 'a Serie'], ['schedule', 'a Dauerbuchung']])
  test(`R2-A ${kind}: an ADDED right a person switched on and off again since stays off when the broken-off restore is repeated`, (t) => {
    const i = install(t);
    const w = company(i);
    const more = offInSource(i, w);
    const ref = { grounding: w.quiet, automation: more.automation, series: more.series, schedule: w.newVorlage }[kind];
    const value = kind === 'schedule' ? { value: { every: 'month', anchorDay: 3, start: '2026-08-01', asks: { 0: 1000 } } } : {};
    const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind, ref, on: true, ...value }], idempotencyKey: 'r2a' });
    const word = {
      grounding: (on) => c.w('update_contact', { contactId: c.one("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Lieferant Beispiel GmbH'"), patch: { ledgerGroundingEnabled: on } }),
      automation: (on) => c.w(on ? 'enable_automation_rule' : 'disable_automation_rule', { ruleId: c.one("SELECT id FROM automation_rule WHERE workspace_id = ? AND name = 'Nachfassen'") }),
      series: (on) => c.w('update_recurring_schedule', { scheduleId: c.one("SELECT id FROM recurring_schedule WHERE workspace_id = ? AND name = 'Hosting'"), patch: { autoIssue: on } }),
      schedule: (on) => c.w('set_vorlage_schedule', { vorlageId: c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND label = 'Leasing'"), every: 'month', anchorDay: 3, start: '2026-08-01', asks: { 0: 1000 }, mode: on ? 'post' : 'propose' }),
    }[kind];
    word(true);
    word(false);
    const isOn = {
      grounding: () => c.one("SELECT ledger_grounding_enabled FROM contact WHERE workspace_id = ? AND name = 'Lieferant Beispiel GmbH'"),
      automation: () => c.one("SELECT enabled FROM automation_rule WHERE workspace_id = ? AND name = 'Nachfassen'"),
      series: () => c.one("SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ? AND name = 'Hosting'"),
      schedule: () => c.one("SELECT COUNT(*) FROM vorlage_schedule v JOIN bank_standard s ON s.id = v.series_id WHERE v.workspace_id = ? AND s.label = 'Leasing' AND v.status = 'active' AND v.mode = 'post'"),
    }[kind];
    assert.equal(isOn(), 0, 'the person left it off');
    const r = again();
    t.diagnostic(`${name}: ` + JSON.stringify(r.ok ? r.agentPowerChoices.map((x) => x.as ?? x.refusal) : r));
    assert.equal(isOn(), 0, 'the older call switched it on again');
  });

test('R2-B every value offered as wider is told as on, also from a value stricter than the default', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const bad = [];
  const seen = [];
  for (const p of must(c.list({ addable: 'setting', limit: 200 }), 'l').addable) {
    const values = p.schema.type === 'boolean' ? [true, false] : p.schema.type === 'enum' ? p.schema.values : [];
    for (const now of values) {
      if (!c.run('settings_set', { key: p.ref, value: now, reason: 'Probe' }).ok) continue;
      const told = must(c.list({ addable: 'setting', search: p.ref, limit: 200 }), 'l').addable.find((x) => x.ref === p.ref);
      for (const value of told?.wider ?? []) {
        if (!c.run('settings_set', { key: p.ref, value: now, reason: 'Probe' }).ok) continue;
        const [x] = must(c.apply([{ kind: 'setting', ref: p.ref, value }]), 'x').items;
        if (x.ok) seen.push(p.ref);
        if (x.ok && x.as !== 'on') bad.push([p.ref, now, value, x.as]);
      }
    }
  }
  t.diagnostic(`${seen.length} steps; told as left_off: ` + JSON.stringify(bad));
  assert.deepEqual(bad, []);
});

test('R2-C every setting that could be added is taken before a restore too, and none is held for changed', (t) => {
  const i = install(t);
  const w = company(i);
  const listed = ['agent.decide_proposals', 'rules.autobook_amount_headroom'];
  const choices = must(w.a.list({ addable: 'setting', limit: 200 }), 'l').addable.filter((p) => p.wider?.length > 0 && !listed.includes(p.ref)).map((p) => ({ kind: 'setting', ref: p.ref, on: true, value: p.wider[0] }));
  const { r } = copyOf(i, w.a, { agentPowerChoices: choices });
  const bad = r.agentPowerChoices.filter((x) => !x.ok).map((x) => [x.ref, x.refusal.error, x.refusal.reason]);
  t.diagnostic(`${choices.length} settings; refused: ` + JSON.stringify(bad));
  assert.deepEqual(bad.filter((b) => b[1] === 'restored_power_not_open'), []);
});

test('R2-D who repeats the broken-off call: an agent, a person without a seat, other choices, another order', (t) => {
  const i = install(t);
  const w = company(i);
  const one = { kind: 'grounding', ref: w.contact, on: true };
  const two = { kind: 'series', ref: w.series, on: true };
  const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [one, two], idempotencyKey: 'r2d' });
  const state = () => JSON.stringify([c.powers().length, c.one('SELECT SUM(auto_issue) FROM recurring_schedule WHERE workspace_id = ?'), c.one('SELECT SUM(ledger_grounding_enabled) FROM contact WHERE workspace_id = ?')]);
  const before = state();
  assert.equal(again({}, i.agent).error, 'human_only');
  assert.equal(again({ agentPowerChoices: [one] }).error, 'idempotency_key_conflict');
  assert.equal(again({ agentPowerChoices: [two, one] }).error, 'idempotency_key_conflict');
  assert.equal(again({ agentPowerChoices: undefined }).error, 'idempotency_key_conflict');
  assert.equal(again({ agentPowerChoices: undefined, agentPowers: 'as_backup' }).error, 'idempotency_key_conflict');
  const { roleId } = c.w('define_role', { name: 'Ablage Beispiel', capabilities: ['read_master_data', 'manage_data_export'] });
  const { token } = c.w('invite_member', { email: 'v.b@muster.example', role: roleId });
  const vera = { ...i.deps, actor: 'vera' };
  must(i.run('accept_invite', { token, idempotencyKey: key() }, vera), 'accept');
  const hers = again({}, vera);
  t.diagnostic(JSON.stringify(hers.ok ? outcome(hers.agentPowerChoices) : hers.error));
  assert.equal(state(), before);
  assert.deepEqual(outcome(must(again(), 'the person').agentPowerChoices), ['on', 'on']);
});

test('R2-E a value given in the Pendenz in between stands against the repeated call; settled and told as it is', (t) => {
  const i = install(t);
  const w = company(i);
  const value = { anchorDay: 28 };
  const { c, again } = brokenOff(i, w.a, {
    agentPowerChoices: [{ kind: 'autobook', ref: w.autobook, on: true, value: 90000 }, { kind: 'schedule', ref: w.a.one('SELECT series_id FROM vorlage_schedule WHERE workspace_id = ?'), on: true, value }, { kind: 'setting', ref: 'agent.decide_proposals', on: true }, { kind: 'setting', ref: 'rules.autobook_amount_headroom', on: true, value: 900 }],
    idempotencyKey: 'r2e',
  });
  const rows = Object.fromEntries(c.powers().map((p) => [p.kind === 'setting' ? p.ref : p.kind, p.id]));
  assert.deepEqual(outcome(must(c.apply([{ id: rows.autobook, value: 100 }, { id: rows.schedule, value: { anchorDay: 2 } }, { id: rows['agent.decide_proposals'], value: 'off' }]), 'word').items), ['on', 'on', 'left_off']);
  assert.deepEqual(outcome(must(again(), 'again').agentPowerChoices), ['restored_power_not_open', 'restored_power_not_open', 'restored_power_not_open', 'on']);
  assert.deepEqual(live(c).map((g) => g.ceiling), [100]);
  assert.deepEqual(c.all("SELECT anchor_day AS d FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active'").map((r) => r.d), [2]);
  assert.equal(c.setting('agent.decide_proposals') ?? '"off"', '"off"');
  assert.equal(c.setting('rules.autobook_amount_headroom'), '900');
});

test('R2-F a person sets a listed setting to the value it stands on: an older call does not come back over it', (t) => {
  const i = install(t);
  const w = company(i);
  const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind: 'setting', ref: 'agent.decide_proposals', on: true }], idempotencyKey: 'r2f' });
  const now = must(c.run('settings_get', { key: 'agent.decide_proposals' }), 'get');
  const def = now.value ?? now.setting?.value;
  const said = c.w('settings_set', { key: 'agent.decide_proposals', value: def });
  t.diagnostic(JSON.stringify([def, said.changed, c.powers().filter((p) => p.ref === 'agent.decide_proposals').length]));
  const r = must(again(), 'again');
  t.diagnostic(JSON.stringify(outcome(r.agentPowerChoices)));
  assert.notEqual(c.setting('agent.decide_proposals'), '"decide"');
});

test('R2-G one Dauerbuchung whose Vorlage has a second version: every id of it is one name, before and after', (t) => {
  const i = install(t);
  const w = company(i);
  const acc = (number) => w.a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', number);
  const v1 = w.a.one('SELECT series_id FROM vorlage_schedule WHERE workspace_id = ?');
  const next = w.a.run('set_bank_standard', { scope: 'manual', replacesId: v1, standardId: v1, label: 'Miete', legs: [{ accountId: acc('6000'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Miete neu' } }, { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } }] });
  const versions = w.a.all("SELECT id, replaces_id, superseded_at FROM bank_standard WHERE workspace_id = ? AND label = 'Miete' ORDER BY rowid");
  t.diagnostic(JSON.stringify([next.ok ? 'ok' : next, versions]));
  const names = [w.schedule, ...versions.map((v) => v.id)];
  const listed = i.restore(backup(w.a), { agentPowerChoices: names.map((ref) => ({ kind: 'schedule', ref, on: true, value: { every: 'month', anchorDay: 20, start: '2026-08-01', asks: { 0: 5 } } })) });
  t.diagnostic(JSON.stringify(listed.problems ?? listed).slice(0, 700));
  assert.equal(listed.ok, false);
});

// ---- Round 3, against 24644489aa ----

test('R3-A what the row keeps and what the call answers agree: a value inside the default that is still more than now', (t) => {
  const i = install(t);
  const w = company(i);
  const bad = [];
  for (const [ref, was, value] of [['agent.decide_proposals_families', 'settlement', 'bank']]) {
    const s = w.a.run('settings_set', { key: ref, value: was });
    if (!s.ok) { t.diagnostic(`${ref}: ${JSON.stringify(s).slice(0, 300)}`); continue; }
    const { c } = copyOf(i, w.a);
    const row = c.powers().find((p) => p.ref === ref);
    const now = c.setting(ref);
    const [x] = must(c.apply([{ id: row.id, value }]), 'x').items;
    const kept = c.one('SELECT settled_as FROM restored_agent_power WHERE workspace_id = ? AND id = ?', row.id);
    t.diagnostic(JSON.stringify([ref, was, 'landed', now, 'then', c.setting(ref), 'answer', x.as ?? x.refusal, 'row', kept]));
    if (x.as !== kept) bad.push([ref, x.as, kept]);
  }
  assert.deepEqual(bad, []);
});

for (const kind of ['automation', 'series'])
  test(`R3-B ${kind}: the agent rewrites a listed right between the broken-off restore and its repetition`, (t) => {
    const i = install(t);
    const w = company(i);
    const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind, ref: w[kind], on: true }], idempotencyKey: 'r3b' });
    const p = c.powers().find((x) => x.kind === kind);
    // Through the agent's own door: the dial, empty after a restore, stands in between.
    const [verb, input] = kind === 'automation'
      ? ['update_automation_rule', { ruleId: p.ref, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Vom Agenten umgeschrieben' } } } }]
      : ['update_recurring_schedule', { scheduleId: p.ref, patch: { lines: [{ description: 'Vom Agenten', unitPriceMinor: 990000 }] } }];
    const answer = i.within(() => callTool(i.agent, verb, { workspaceId: c.workspaceId, idempotencyKey: key(), ...input }));
    const wrote = answer.structuredContent ?? answer;
    t.diagnostic(JSON.stringify(wrote).slice(0, 400));
    const lines = () => JSON.stringify(c.all('SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ?', p.ref)).includes('990000');
    const rewritten = kind === 'automation' ? c.one('SELECT action_input FROM automation_rule WHERE workspace_id = ? AND id = ?', p.ref).includes('umgeschrieben') : lines();
    const [x] = must(again(), 'again').agentPowerChoices;
    const row = kind === 'automation' ? c.all('SELECT enabled AS runs, action_input AS does, created_by AS by FROM automation_rule WHERE workspace_id = ? AND id = ?', p.ref)[0] : c.all('SELECT auto_issue AS runs FROM recurring_schedule WHERE workspace_id = ? AND id = ?', p.ref)[0];
    t.diagnostic(JSON.stringify([x.as ?? x.refusal, row]));
    assert.equal(rewritten && row.runs === 1, false, 'on, with words the person never saw');
  });

test('R3-C a listed Serie a person saves with its switch off: the older call does not come back over it', (t) => {
  const i = install(t);
  const w = company(i);
  const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind: 'series', ref: w.series, on: true }], idempotencyKey: 'r3c' });
  const p = c.powers().find((x) => x.kind === 'series');
  c.w('update_recurring_schedule', { scheduleId: p.ref, patch: { autoIssue: false } });
  t.diagnostic(JSON.stringify(outcome(must(again(), 'again').agentPowerChoices)));
  assert.equal(c.one('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ? AND id = ?', p.ref), 0);
});

test('R3-D who settles by setting the value that stands: no agent, no member without the right, and never as switched on', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const open = () => c.powers().filter((p) => p.ref === 'agent.decide_proposals').length;
  const same = { key: 'agent.decide_proposals', value: 'off' };
  for (const verb of ['settings_set', 'settings_reset']) {
    const r = c.run(verb, verb === 'settings_set' ? same : { key: same.key }, i.agent);
    t.diagnostic(`agent ${verb}: ${JSON.stringify(r).slice(0, 160)}`);
    assert.equal(open(), 1);
  }
  const { roleId } = c.w('define_role', { name: 'Ablage Beispiel', capabilities: ['read_master_data'] });
  const { token } = c.w('invite_member', { email: 'v.b@muster.example', role: roleId });
  const vera = { ...i.deps, actor: 'vera' };
  must(i.run('accept_invite', { token, idempotencyKey: key() }, vera), 'accept');
  assert.equal(c.run('settings_set', same, vera).ok, false);
  assert.equal(open(), 1);
  c.w('settings_reset', { key: same.key });
  assert.equal(open(), 0);
  assert.deepEqual(settled(c, 'setting').filter(([as_]) => as_ !== null), [['left_off', null]]);
});

test('R3-E every listed right and one added of each kind in one call: none is held back by another', (t) => {
  const i = install(t);
  const w = company(i);
  const more = offInSource(i, w);
  const listed = [['setting', 'agent.decide_proposals'], ['setting', 'rules.autobook_amount_headroom'], ['autobook', w.autobook], ['schedule', w.schedule], ['series', w.series], ['grounding', w.contact], ['automation', w.automation]];
  const added = [
    { kind: 'setting', ref: CEILING, on: true, value: 'any' },
    { kind: 'setting', ref: 'automation.edit_keeps_author', on: true, value: true },
    { kind: 'schedule', ref: w.newVorlage, on: true, value: { every: 'month', anchorDay: 3, start: '2026-08-01', asks: { 0: 1000 } } },
    { kind: 'series', ref: more.series, on: true },
    { kind: 'grounding', ref: w.quiet, on: true },
    { kind: 'automation', ref: more.automation, on: true },
  ];
  const { r, c } = copyOf(i, w.a, { agentPowerChoices: [...added, ...listed.map(([kind, ref]) => ({ kind, ref, on: true }))] });
  t.diagnostic(JSON.stringify(r.agentPowerChoices.map((x) => [x.kind, x.as ?? x.refusal])));
  assert.equal(r.agentPowerChoices.filter((x) => !x.ok).length, 0);
  assert.deepEqual(c.powers().map((p) => p.kind), ['dial']);
});

for (const [kind, name] of [['grounding', 'listed'], ['grounding', 'added'], ['setting', 'added']])
  test(`R3-F a person decides in the instant between the look and the write (${name} ${kind}): their word stands`, (t) => {
    const i = install(t);
    const w = company(i);
    const ref = kind === 'setting' ? 'agent.approve_on_owner_word' : name === 'listed' ? w.contact : w.quiet;
    const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind, ref, on: true, ...(kind === 'setting' ? { value: 'on' } : {}) }], idempotencyKey: 'r3f' });
    const who = name === 'listed' ? 'Kundin Beispiel AG' : 'Lieferant Beispiel GmbH';
    const id = c.one('SELECT id FROM contact WHERE workspace_id = ? AND name = ?', who);
    const recall = i.store.recallIdempotent;
    let said = false;
    // The look at the memo comes first; the write of the other window lands on the first transaction after it.
    i.store.recallIdempotent = function (ws, k, verb) {
      const r = recall.call(this, ws, k, verb);
      if (verb === 'apply_restored_agent_powers' && !said) {
        said = true;
        const tx = this.tx;
        this.tx = function (f) {
          delete this.tx;
          if (kind === 'setting') for (const value of ['on', 'off']) c.w('settings_set', { key: ref, value });
          else c.w('update_contact', { contactId: id, patch: { ledgerGroundingEnabled: false } });
          return tx.call(this, f);
        };
      }
      return r;
    };
    const r = must(again(), 'again');
    delete i.store.recallIdempotent;
    t.diagnostic(JSON.stringify([said, outcome(r.agentPowerChoices)]));
    assert.equal(said, true);
    assert.deepEqual(outcome(r.agentPowerChoices), ['restored_power_not_open']);
    if (kind === 'setting') assert.equal(c.setting(ref), '"off"');
    else assert.equal(c.one('SELECT ledger_grounding_enabled FROM contact WHERE workspace_id = ? AND id = ?', id), 0);
  });

test('R3-G the trace of the grounding switch: only when it is named, ids only, and the chain holds', (t) => {
  const i = install(t);
  const { a, quiet } = company(i);
  const rows = () => a.all('SELECT entity_kind AS k, action, actor, entity_id AS id FROM audit_log WHERE workspace_id = ? AND entity_id = ?', quiet);
  const before = rows().length;
  a.w('update_contact', { contactId: quiet, patch: { email: 'neu@muster.example' } });
  assert.equal(rows().length, before);
  a.w('update_contact', { contactId: quiet, patch: { ledgerGroundingEnabled: true } });
  assert.deepEqual(rows().slice(before), [{ k: 'contact', action: 'update', actor: 'studio', id: quiet }]);
  const told = must(a.run('get_audit_log'), 'chain');
  assert.equal(told.chainVerified, true);
});

test('R3-H the same call to update_contact delivered twice leaves one trace', { todo: 'FAIL: LOW, the verb has no key and the row is written each time' }, (t) => {
  const i = install(t);
  const { a, quiet } = company(i);
  const input = { contactId: quiet, patch: { ledgerGroundingEnabled: true }, idempotencyKey: 'once' };
  a.w('update_contact', input);
  a.w('update_contact', input);
  assert.equal(a.one("SELECT COUNT(*) FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'update'", quiet), 1);
});

test('R3-I an ADDED setting a person sets to the value it has: the older call does not come back over it', { todo: 'FAIL: LOW, the limit the author names' }, (t) => {
  const i = install(t);
  const w = company(i);
  const { c, again } = brokenOff(i, w.a, { agentPowerChoices: [{ kind: 'setting', ref: 'agent.approve_on_owner_word', on: true, value: 'on' }], idempotencyKey: 'r3i' });
  c.w('settings_set', { key: 'agent.approve_on_owner_word', value: 'off' });
  again();
  assert.notEqual(c.setting('agent.approve_on_owner_word'), '"on"');
});
