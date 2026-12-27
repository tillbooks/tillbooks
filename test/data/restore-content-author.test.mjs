// @ts-nocheck
/**
 * G04 item 18: what acts by itself comes back switched on only where a person is known to have written all of it. Every row says at
 * each write what kind of author it had (`content_by`), and takes that along into its backup.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const AT = '2026-07-16T09:00:00.000Z';
let keys = 0;
const key = () => `rca-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rca-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const file = join(dir, 'main', 'till.db');
  const clock = { at: AT, now: () => clock.at };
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
  const restore = (source, extra = {}) => run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key(), ...extra });
  const at = (workspaceId) => ({
    workspaceId,
    run: (verb, input = {}, as) => run(verb, { workspaceId, idempotencyKey: key(), ...input }, as),
    w: (verb, input = {}, as) => must(run(verb, { workspaceId, idempotencyKey: key(), ...input }, as), verb),
    /** The door an agent really comes through: the dial, the gate and the trace included. */
    door: (verb, input = {}) => within(() => handleRest(verb, { workspaceId, idempotencyKey: key(), ...input }, agent).body),
    one: (sql, ...args) => store.db.prepare(sql).pluck().get(workspaceId, ...args),
    all: (sql, ...args) => store.db.prepare(sql).all(workspaceId, ...args),
    powers: () => must(run('list_restored_agent_powers', { workspaceId }), 'list').powers,
  });
  const company = (name = 'Tannhof Beispiel GmbH') => at(must(run('create_workspace', { name, idempotencyKey: key() }), 'company').workspaceId);
  const copyOf = (a, extra) => at(must(restore(a.w('create_backup').artifactRef, extra), 'restore').workspaceId);
  return { store, deps, person, agent, clock, run, restore, at, company, copyOf };
}

const ruleOf = (name, title = name) => ({ name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title } } });
const makeRule = (a, name, as) => {
  const id = a.w('create_automation_rule', ruleOf(name), as).rule.ruleId;
  a.w('enable_automation_rule', { ruleId: id });
  return id;
};
const on = (a) => a.all("SELECT name FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND action_tool <> 'checklist_start' ORDER BY name").map((r) => r.name);
const authors = (a, table = 'automation_rule', where = "action_tool <> 'checklist_start'") => a.all(`SELECT content_by AS by FROM ${table} WHERE workspace_id = ? AND ${where} ORDER BY rowid`).map((r) => r.by);
const named = (a) => a.powers().map((p) => [p.kind, p.name]);

/** Opens a bundle as whoever holds the file may, and makes its manifest fit again. */
function edit(bundle, act) {
  const file = join(bundle, 'data.sqlite');
  const snap = new Database(file);
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  act(snap);
  snap.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint;
  writeFileSync(path, JSON.stringify(manifest));
}

test('a rule says what kind of author wrote it, and a person never wins back what somebody else wrote into it', (t) => {
  const i = install(t);
  const a = i.company();
  const mine = makeRule(a, 'Von einer Person');
  const touched = makeRule(a, 'Vom Agenten geändert');
  makeRule(a, 'Vom Agenten', i.agent);
  assert.deepEqual(authors(a), ['person', 'person', 'agent']);
  a.w('update_automation_rule', { ruleId: touched, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Vom Agenten geschrieben' } } } }, i.agent);
  a.w('update_automation_rule', { ruleId: touched, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Von der Person korrigiert' } } } });
  a.w('enable_automation_rule', { ruleId: touched });
  a.w('update_automation_rule', { ruleId: mine, patch: { name: 'Von einer Person, umbenannt' } }, i.agent);
  assert.deepEqual(authors(a), ['person', 'agent', 'agent'], 'a new name is not what a rule does');
  assert.equal(on(a).length, 3, 'control: all three run');
  const copy = i.copyOf(a);
  assert.deepEqual([on(copy), named(copy).sort()], [['Von einer Person, umbenannt'], [['automation', 'Vom Agenten'], ['automation', 'Vom Agenten geändert']]]);
  assert.deepEqual(authors(copy), authors(a));
});

test('what the agent let run again counts as the agent\'s: a stopped rule, a paused Serie, a day to resume on', (t) => {
  const i = install(t);
  const a = i.company();
  const stopped = makeRule(a, 'Gestoppt');
  const twice = makeRule(a, 'Lief schon');
  a.w('enable_automation_rule', { ruleId: twice }, i.agent);
  a.w('disable_automation_rule', { ruleId: stopped });
  a.w('enable_automation_rule', { ruleId: stopped }, i.agent);
  assert.deepEqual(authors(a), ['agent', 'person'], 'an enable that changed nothing is nobody\'s act');
  const contactId = seller(a);
  const [resumed, dated, own] = ['A', 'B', 'C'].map((n) => serie(a, contactId, n));
  for (const scheduleId of [resumed, dated, own]) a.w('pause_recurring_schedule', { scheduleId });
  a.w('resume_recurring_schedule', { scheduleId: resumed }, i.agent);
  a.w('pause_recurring_schedule', { scheduleId: dated, resumeOn: '2026-09-01' }, i.agent);
  a.w('resume_recurring_schedule', { scheduleId: own });
  assert.deepEqual(authors(a, 'recurring_schedule', '1 = 1'), ['agent', 'agent', 'person']);
  assert.deepEqual(named(i.copyOf(a)).sort(), [['automation', 'Gestoppt'], ['series', 'A'], ['series', 'B']]);
});

test('a rule the agent drafted and a person approved is the agent\'s, though it runs in the person\'s name', (t) => {
  const i = install(t);
  const a = i.company();
  const drafted = a.door('create_automation_rule', ruleOf('Vorgeschlagen'));
  assert.equal(typeof drafted.actionId, 'string', JSON.stringify(drafted));
  a.w('approve_drafted_action', { actionId: drafted.actionId });
  assert.deepEqual(a.all("SELECT created_by AS c, content_by AS by FROM automation_rule WHERE workspace_id = ? AND name = 'Vorgeschlagen'"), [{ c: 'studio', by: 'agent' }]);
  a.w('enable_automation_rule', { ruleId: a.one("SELECT id FROM automation_rule WHERE workspace_id = ? AND name = 'Vorgeschlagen'") });
  const copy = i.copyOf(a);
  assert.deepEqual([on(copy), named(copy)], [[], [['automation', 'Vorgeschlagen']]]);
});

test('on another install a person\'s rule runs on, though nobody there knows the person', (t) => {
  const from = install(t);
  const a = from.company();
  const { roleId } = a.w('define_role', { name: 'Regeln Beispiel', capabilities: ['manage_automations', 'read_automations', 'tasks.write'] });
  const { token } = a.w('invite_member', { email: 'm.s@muster.example', role: roleId });
  const member = { ...from.deps, actor: 'mitglied' };
  a.w('accept_invite', { token }, member);
  makeRule(a, 'Vom Mitglied', member);
  makeRule(a, 'Vom Agenten', from.agent);
  assert.deepEqual(authors(a), ['person', 'agent']);
  const bundle = a.w('create_backup').artifactRef;
  const here = install(t);
  const copy = here.at(must(here.restore(bundle), 'restore').workspaceId);
  assert.deepEqual([on(copy), named(copy)], [['Vom Mitglied'], [['automation', 'Vom Agenten']]]);
});

test('a backup from before the rows said it: nobody is known, so every rule stops and is named, TILL\'s own two run on', (t) => {
  const i = install(t);
  const a = i.company();
  makeRule(a, 'Von einer Person');
  const bundle = a.w('create_backup').artifactRef;
  edit(bundle, (snap) => {
    for (const table of ['automation_rule', 'recurring_schedule', 'vorlage_schedule']) snap.exec(`ALTER TABLE ${table} DROP COLUMN content_by`);
  });
  const copy = i.at(must(i.restore(bundle), 'restore').workspaceId);
  assert.deepEqual([on(copy), named(copy)], [[], [['automation', 'Von einer Person']]]);
  const seeded = (x) => x.one("SELECT COUNT(*) FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND action_tool = 'checklist_start'");
  assert.deepEqual([seeded(a), seeded(copy)], [2, 2]);
  // Changed, it is no longer the rule every company starts with.
  const [first] = copy.all("SELECT id FROM automation_rule WHERE workspace_id = ? AND action_tool = 'checklist_start'");
  i.store.db.prepare('UPDATE automation_rule SET condition = ? WHERE id = ?').run('{"field":"date","op":"eq","value":"2026-01-01"}', first.id);
  i.store.db.prepare("UPDATE automation_rule SET trigger_at = ? WHERE workspace_id = ? AND id <> ? AND action_tool = 'checklist_start'").run('{"time":"03:00"}', copy.workspaceId, first.id);
  const again = i.copyOf(copy);
  assert.equal(seeded(again), 0);
});

test('a rule a package of another company brought is nobody\'s here, also where it changes one a person wrote', (t) => {
  const i = install(t);
  const theirs = i.company('Fremde Muster AG');
  theirs.w('create_automation_rule', ruleOf('Neu aus dem Paket'), i.agent);
  theirs.w('create_automation_rule', ruleOf('Gleicher Name', 'Vom Agenten dort'), i.agent);
  const a = i.company();
  makeRule(a, 'Gleicher Name');
  makeRule(a, 'Nur hier');
  const { package: pkg } = theirs.w('config_export');
  const diff = a.w('config_diff', { package: pkg });
  a.w('config_apply', { package: pkg, expectPreviewSha256: diff.previewSha256 });
  const by = () => Object.fromEntries(a.all("SELECT name, content_by AS by FROM automation_rule WHERE workspace_id = ? AND action_tool <> 'checklist_start'").map((r) => [r.name, r.by]));
  assert.deepEqual(by(), { 'Gleicher Name': 'import', 'Neu aus dem Paket': 'import', 'Nur hier': 'person' });
  for (const { id } of a.all("SELECT id FROM automation_rule WHERE workspace_id = ? AND enabled = 0")) a.w('enable_automation_rule', { ruleId: id });
  const copy = i.copyOf(a);
  assert.deepEqual([on(copy), named(copy).sort()], [['Nur hier'], [['automation', 'Gleicher Name'], ['automation', 'Neu aus dem Paket']]]);
});

test('what a stopped rule was waiting to do does not come back with it', (t) => {
  const i = install(t);
  const a = i.company();
  const waits = (name, as) => a.w('enable_automation_rule', { ruleId: a.w('create_automation_rule', { ...ruleOf(name), trigger: { event: 'contact.created', afterDays: 3 }, action: { tool: 'tasks_create', inputTemplate: { title: name, assigneeUserId: 'studio' } } }, as).rule.ruleId });
  waits('Agent, drei Tage später', i.agent);
  waits('Person, drei Tage später');
  a.door('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer' });
  const runs = (x) => x.all('SELECT r.name, x.status FROM automation_run x JOIN automation_rule r ON r.id = x.rule_id WHERE x.workspace_id = ? ORDER BY r.name').map((r) => [r.name.split(',')[0], r.status]);
  assert.deepEqual(runs(a), [['Agent', 'waiting'], ['Person', 'waiting']]);
  const { artifactRef } = a.w('create_backup');
  i.clock.at = '2026-08-20T09:00:00.000Z';
  const copy = i.at(must(i.restore(artifactRef), 'restore').workspaceId);
  assert.deepEqual(runs(copy), [['Agent', 'cancelled'], ['Person', 'waiting']], 'a person\'s own rule goes on, and so does what it waits for');
  const [{ id }] = copy.all("SELECT id FROM automation_rule WHERE workspace_id = ? AND name LIKE 'Agent%'");
  copy.w('enable_automation_rule', { ruleId: id });
  copy.w('run_due_automations');
  assert.deepEqual(copy.all('SELECT title FROM task WHERE workspace_id = ?').map((r) => r.title), ['Person, drei Tage später']);
});

const seller = (a) => a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer', address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } }).contact.id;
const serie = (a, contactId, name, extra = {}, as) =>
  a.w('create_recurring_schedule', { contactId, name, lines: [{ description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2026-08-01', autoIssue: true, ...extra }, as).schedule.id;
const issuing = (a) => a.all("SELECT name, auto_issue AS auto, pending_change AS waits FROM recurring_schedule WHERE workspace_id = ? ORDER BY name").map((r) => [r.name, r.auto, r.waits === null ? null : JSON.parse(r.waits)]);

test('a Serie issues on by itself only where a person wrote all of it; else it drafts, is named, and one press brings it back', (t) => {
  const i = install(t);
  const a = i.company();
  const contactId = seller(a);
  serie(a, contactId, 'A von der Person');
  const b = serie(a, contactId, 'B vom Agenten geändert');
  a.w('update_recurring_schedule', { scheduleId: b, patch: { lines: [{ description: 'Wartung', unitPriceMinor: 90000 }] } }, i.agent);
  const c = serie(a, contactId, 'C stellt bald aus', { autoIssue: false }, i.agent);
  a.w('update_recurring_schedule', { scheduleId: c, effectiveFrom: '2026-10-01', patch: { autoIssue: true, notes: 'Neue Bedingungen' } });
  serie(a, contactId, 'D nur Entwürfe', { autoIssue: false }, i.agent);
  const copyOfB = a.w('duplicate_recurring_schedule', { scheduleId: b, name: 'E Kopie von B' }).schedule.id;
  a.w('update_recurring_schedule', { scheduleId: copyOfB, patch: { autoIssue: true } });
  const ended = serie(a, contactId, 'F beendet', {}, i.agent);
  a.w('end_recurring_schedule', { scheduleId: ended });
  const copy = i.copyOf(a);
  assert.deepEqual(named(copy).sort(), [['series', 'B vom Agenten geändert'], ['series', 'C stellt bald aus'], ['series', 'E Kopie von B']]);
  const states = Object.fromEntries(issuing(copy).map(([n, auto, waits]) => [n[0], [auto, waits]]));
  assert.deepEqual([states.A, states.B, states.D, states.E], [[1, null], [0, null], [0, null], [0, null]]);
  assert.deepEqual([states.C[0], states.C[1].autoIssue, states.C[1].notes, states.C[1].from !== undefined || states.C[1].effectiveFrom !== undefined], [0, undefined, 'Neue Bedingungen', true], 'the rest of the change waits on');
  // The form sends the switch with every save: an off that was off decides nothing.
  const [p] = copy.powers().filter((x) => x.name.startsWith('B'));
  copy.w('update_recurring_schedule', { scheduleId: p.ref, patch: { notes: 'Danke', autoIssue: false } });
  assert.equal(copy.powers().length, 3);
  assert.notEqual(copy.door(p.switchOn.verb, p.switchOn.input).schedule?.autoIssue, true, 'an agent asks');
  copy.w(p.switchOn.verb, p.switchOn.input);
  assert.deepEqual([copy.powers().length, copy.one('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ? AND id = ?', p.ref)], [2, 1]);
  copy.w('update_recurring_schedule', { scheduleId: p.ref, patch: { autoIssue: false } });
  assert.equal(copy.powers().length, 2, 'switched off again by a person: decided');
  assert.deepEqual(issuing(i.copyOf(a, { agentPowers: 'as_backup' })), issuing(a), 'as in the backup');
});

test('US-A12.29: a copy of any kind sends nothing by itself, whatever is chosen for the agent, until a person of the copy turns it on', (t) => {
  const i = install(t);
  const a = i.company();
  serie(a, seller(a), 'A stellt aus und versendet', { autoSend: true });
  const sending = (x) => x.w('list_recurring_schedules').schedules.map((s) => [s.autoIssue, s.autoSend, s.sendHeldFor]);
  assert.deepEqual(sending(a), [[true, true, undefined]]);
  for (const extra of [{}, { agentPowers: 'as_backup' }]) {
    const copy = i.copyOf(a, extra);
    assert.deepEqual(sending(copy), [[true, true, 'nobody_allowed']]);
    const [{ id }] = copy.w('list_recurring_schedules').schedules;
    assert.deepEqual(copy.w('attention_list', { queueId: 'recurring_attention' }).items.map((x) => x.reasonCode), ['send_nobody_allowed']);
    copy.w('update_recurring_schedule', { scheduleId: id, patch: { autoSend: true } });
    assert.deepEqual(sending(copy), [[true, true, undefined]]);
  }
});

test('a customer the agent merged away takes the Serie\'s proof with it', (t) => {
  const i = install(t);
  const a = i.company();
  const targetId = seller(a);
  const sourceId = a.w('create_contact', { name: 'Kundin Beispiel', partyRole: 'customer' }).contact.id;
  serie(a, sourceId, 'Serie einer Person');
  serie(a, targetId, 'Serie am Ziel');
  a.w('contacts_merge', { sourceId, targetId, confirmed: true }, i.agent);
  assert.deepEqual(authors(a, 'recurring_schedule', '1 = 1'), ['agent', 'person']);
});

/** A Vorlage "Miete" that a Dauerbuchung posts every month. */
function dauerbuchung(i, a, as) {
  const acc = (n) => a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n);
  const vorlageId = a.w('set_bank_standard', {
    scope: 'manual',
    label: 'Miete',
    legs: [
      { accountId: acc('6000'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Miete' } },
      { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
    ],
  }).standard.id;
  a.w('set_vorlage_schedule', { vorlageId, every: 'month', anchorDay: 5, start: '2026-08-01', mode: 'post', asks: { 0: 250000 } }, as);
  return vorlageId;
}
/** The scheduler's own tick on the day it is due: what becomes of the run. */
function runsOf(i, a) {
  const before = i.clock.at;
  i.clock.at = '2026-08-05T08:00:00.000Z';
  createScheduler(i.deps, { listWorkspaceIds: () => [a.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false, autobook: false, recurringInvoices: false }).autopilotTickOnce(a.workspaceId);
  i.clock.at = before;
  return a.all('SELECT outcome FROM vorlage_schedule_run WHERE workspace_id = ?').map((r) => r.outcome);
}

test('a Dauerbuchung posts on where a person set it; unproven it proposes, is named, and one press lets it post again', (t) => {
  const i = install(t);
  const a = i.company();
  dauerbuchung(i, a);
  const modes = (x) => x.all('SELECT mode, content_by AS by, post_version_id IS NOT NULL AS bound FROM vorlage_schedule WHERE workspace_id = ? ORDER BY rowid');
  assert.deepEqual(modes(i.copyOf(a)), [{ mode: 'post', by: 'person', bound: 1 }]);
  const proven = i.copyOf(a);
  assert.deepEqual([proven.powers(), runsOf(i, proven)], [[], ['posted']]);
  const bundle = a.w('create_backup').artifactRef;
  edit(bundle, (snap) => snap.exec('ALTER TABLE vorlage_schedule DROP COLUMN content_by'));
  const copy = i.at(must(i.restore(bundle), 'restore').workspaceId);
  assert.deepEqual([modes(copy), named(copy)], [[{ mode: 'propose', by: null, bound: 0 }], [['schedule', 'Miete']]]);
  assert.deepEqual(runsOf(i, i.at(must(i.restore(bundle), 'restore').workspaceId)), ['proposed']);
  const [p] = copy.powers();
  assert.equal(copy.run(p.switchOn.verb, p.switchOn.input, i.agent).error, 'human_only');
  const back = copy.w(p.switchOn.verb, p.switchOn.input).schedule;
  assert.deepEqual([back.effectiveMode, back.every, back.anchorDay, back.start, back.asks, copy.powers()], ['post', 'month', 5, '2026-08-01', { 0: 250000 }, []]);
  assert.deepEqual(modes(i.at(must(i.restore(bundle, { agentPowers: 'as_backup' }), 'as it was').workspaceId)), [{ mode: 'post', by: null, bound: 1 }]);
});

test('under ask the question, the line and the list say the same number, new kinds and what an earlier restore left open included', (t) => {
  const i = install(t);
  const a = i.company();
  makeRule(a, 'Vom Agenten', i.agent);
  serie(a, seller(a), 'Serie vom Agenten', {}, i.agent);
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const first = i.copyOf(a);
  assert.equal(first.powers().length, 3);
  // Two stay open, one is switched on again.
  const [rule] = first.powers().filter((p) => p.kind === 'automation');
  first.w(rule.switchOn.verb, rule.switchOn.input);
  first.w('settings_set', { key: 'access.restore_agent_powers', value: 'ask' });
  const bundle = first.w('create_backup').artifactRef;
  const asked = i.restore(bundle);
  assert.deepEqual([asked.error, asked.count, asked.powers.map((p) => [p.kind, p.staysOff === true])], ['agent_powers_to_decide', 3, [['series', true], ['dial', true], ['automation', false]]]);
  const landed = must(i.restore(bundle, { agentPowers: 'off' }), 'off');
  assert.deepEqual([landed.agentPowersOff, i.at(landed.workspaceId).powers().map((p) => p.kind)], [3, ['series', 'dial', 'automation']]);
  // With nothing but what stays off anyway there is nothing to ask.
  first.w('disable_automation_rule', { ruleId: rule.ref });
  const quiet = must(i.restore(first.w('create_backup').artifactRef), 'no question');
  assert.deepEqual([quiet.agentPowersOff, i.at(quiet.workspaceId).powers().length], [2, 2]);
});

/** Each statement of the source that writes one of the three tables: what it does to the content, so a new one is judged before it lands. */
test('every writer of what acts by itself is known, and those that write content say who did', () => {
  const root = new URL('../../src/', import.meta.url).pathname;
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts'));
  const found = files.flatMap((f) => {
    const text = readFileSync(join(root, f), 'utf8');
    const n = text.match(/(INSERT( OR \w+)? INTO|REPLACE INTO|UPDATE)\s+(automation_rule|recurring_schedule|vorlage_schedule)\b/g)?.length ?? 0;
    return n === 0 ? [] : [[f, n]];
  });
  assert.deepEqual(Object.fromEntries(found.sort()), {
    'core/access/contentAuthor.ts': 1, // the stamp of a package
    'core/accounts/costCenters.ts': 1, // a merged cost centre moves to the other: no word, amount or rhythm
    'core/automation/fire.ts': 1, // which record it last served
    'core/automation/rules.ts': 5, // made and rewritten: stamped; switched, from which moment its days count, archived
    'core/automation/tick.ts': 1, // when it last fired
    'core/checklists/autostart.ts': 1, // the two every company starts with: stamped
    'core/data/restoredPowers.ts': 2, // off
    'core/ledger/vorlageSchedule.ts': 2, // made: stamped; ended
    'core/recurring/oneOff.ts': 1, // which draft was made last
    'core/recurring/autoSend.ts': 2, // whether it mails what it issues, and who stands behind that: inside a save that is stamped, or a planned change applied
    'core/recurring/recurring.ts': 16, // made, changed (its customer reference and the rule of its days by statements of their own), planned, duplicated: stamped; the rest pauses, ends, skips, or applies a change already stamped
    'core/store/migrations.ts': 2, // off; the ids of the one-off lines
  });
});
