// @ts-nocheck
/**
 * G04 item 18: what an agent might do on its own comes back switched off after a restore, named, and a person switches it on
 * one by one; `access.restore_agent_powers` of the source (or the person's word) decides. The author's tests.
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
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const AT = '2026-07-16T09:00:00.000Z';
const KEY = 'access.restore_agent_powers';
let keys = 0;
const key = () => `rap-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rap-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const at = join(dir, 'main', 'till.db');
  const clock = { now: () => AT };
  const store = new SqliteStore({ location: at, clock });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const person = { ...deps, identitySource: 'local_client' };
  const agent = { ...deps, actor: 'agent' };
  const run = (verb, input, as = person) => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = at;
    try {
      return getAction(verb).run(as, input);
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  const write = (verb, input, as) => must(run(verb, { idempotencyKey: key(), ...input }, as), verb);
  const restore = (source, extra = {}, as) => run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, ...extra }, as);
  return { store, deps, agent, run, write, restore };
}

const at = (i, workspaceId) => ({
  workspaceId,
  w: (verb, input = {}, as) => i.write(verb, { workspaceId, ...input }, as),
  run: (verb, input = {}, as) => i.run(verb, { workspaceId, idempotencyKey: key(), ...input }, as),
  one: (sql, ...args) => i.store.db.prepare(sql).pluck().get(workspaceId, ...args),
  all: (sql, ...args) => i.store.db.prepare(sql).all(workspaceId, ...args),
  setting: (k) => i.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, k),
  powers: () => must(i.run('list_restored_agent_powers', { workspaceId }), 'list').powers,
});

/** A company whose person opened everything there is to the agent, and made two things stricter than a new company has them. */
function company(i, name = 'Tannhof Beispiel GmbH') {
  const a = at(i, i.write('create_workspace', { name }).workspaceId);
  const set = (k, value) => a.w('settings_set', { key: k, value });
  set('agent.decide_proposals', 'decide');
  set('agent.settings_sections', 'verkauf,bank');
  set('agent.money_release', 'person_only');
  set('agent.owner_word_excluded', 'pay,share');
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  a.w('set_agent_dial', { capability: 'send', level: 'ask' });
  const contact = a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer' }).contact.id;
  a.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: true } });
  rule(i, a, 'Fernmeldewerk Beispiel AG', 'CH0000000000000000001');
  return a;
}

function rule(i, a, name, iban, superseded = null) {
  const id = i.deps.ids.next('bstd');
  const account = a.one("SELECT id FROM account WHERE workspace_id = ? AND number = '6570'");
  i.store.db
    .prepare('INSERT INTO bank_standard (id, workspace_id, counterparty_key, counterparty_label, direction, account_id, tax_code, set_by, set_at, superseded_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)')
    .run(id, a.workspaceId, `iban:${iban}`, name, 'out', account, 'studio', AT, superseded);
  i.store.db
    .prepare("INSERT INTO rule_autobook_grant (id, workspace_id, standard_id, granted_by, granted_at, amount_ceiling_minor, ceiling_currency, clean_uses) VALUES (?, ?, ?, 'studio', ?, 12500, 'CHF', 5)")
    .run(i.deps.ids.next('agrant'), a.workspaceId, id, AT);
  return id;
}

const live = (a) => a.all('SELECT standard_id, granted_by, amount_ceiling_minor FROM rule_autobook_grant WHERE workspace_id = ? AND suspended_at IS NULL AND revoked_at IS NULL');
const grounded = (a) => a.one('SELECT COUNT(*) FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 1');
const backup = (a) => a.w('create_backup').artifactRef;
const kinds = (p) => p.map((x) => [x.kind, x.kind === 'setting' || x.kind === 'dial' ? x.ref : x.name]);

test('off (default): everything opened to the agent lands off and is named, what was made stricter stays', (t) => {
  const i = install(t);
  const a = company(i);
  const r = must(i.restore(backup(a)), 'restore');
  const copy = at(i, r.workspaceId);
  assert.equal(r.agentPowersOff, 6);
  assert.deepEqual(kinds(copy.powers()), [
    ['autobook', 'Fernmeldewerk Beispiel AG'],
    ['dial', 'post'],
    ['setting', 'agent.decide_proposals'],
    ['setting', 'agent.owner_word_excluded'],
    ['setting', 'agent.settings_sections'],
    ['grounding', 'Kundin Beispiel AG'],
  ]);
  assert.equal(copy.setting('agent.decide_proposals'), undefined);
  assert.equal(copy.setting('agent.settings_sections'), undefined);
  assert.equal(copy.setting('agent.money_release'), '"person_only"', 'stricter than a new company: stays');
  assert.deepEqual(JSON.parse(copy.setting('agent.owner_word_excluded')).split(',').sort(), ['pay', 'plugin-install', 'share', 'vat-file'], 'what waits for a person is kept, and what the default keeps back is back');
  assert.deepEqual([live(copy).length, grounded(copy)], [0, 0]);
  assert.equal(copy.one("SELECT COUNT(*) FROM agent_dial WHERE workspace_id = ? AND level = 'auto'"), 0);
  // The source is not touched, and has no list.
  assert.deepEqual([live(a).length, grounded(a), a.setting('agent.decide_proposals'), a.powers()], [1, 1, '"decide"', []]);
  // The history says why, and the chain holds.
  const why = copy.all("SELECT key, kind, seat FROM workspace_setting_change WHERE workspace_id = ? AND reason LIKE 'restore: a right of the agent%' ORDER BY key");
  assert.deepEqual(why, [
    { key: 'agent.decide_proposals', kind: 'reset', seat: 'system' },
    { key: 'agent.owner_word_excluded', kind: 'set', seat: 'system' },
    { key: 'agent.settings_sections', kind: 'reset', seat: 'system' },
  ]);
  assert.equal(copy.w('get_audit_log').chainVerified, true);
});

test('one press each: the call the list names switches it on, under the name of who pressed, and it leaves the list', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const all = copy.powers();
  const autobook = all.find((p) => p.kind === 'autobook');
  assert.deepEqual(autobook.ceiling, { amountMinor: 12500, currency: 'CHF' });
  for (const [n, p] of all.entries()) {
    copy.w(p.switchOn.verb, p.switchOn.input);
    assert.equal(copy.powers().length, all.length - n - 1, p.kind);
  }
  assert.equal(copy.setting('agent.decide_proposals'), '"decide"');
  assert.equal(JSON.parse(copy.setting('agent.owner_word_excluded')), 'pay,share');
  assert.deepEqual(live(copy), [{ standard_id: autobook.ref, granted_by: 'studio', amount_ceiling_minor: 12500 }]);
  assert.equal(copy.one('SELECT COUNT(*) FROM rule_autobook_grant WHERE workspace_id = ?'), 2, 'a new grant beside the revoked one');
  assert.equal(copy.one("SELECT level FROM agent_dial WHERE workspace_id = ? AND capability = 'post'"), 'auto');
  assert.equal(grounded(copy), 1);
  copy.w('revoke_rule_autobook', { standardId: autobook.ref });
  assert.deepEqual(copy.powers(), [], 'switched off by a person later is no restored permission any more');
});

test('a second press on the same rule is refused, a repeated call answers the first', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const { id } = copy.powers().find((p) => p.kind === 'autobook');
  const input = { id, idempotencyKey: key() };
  const first = must(copy.run('switch_on_restored_autobook', input), 'on');
  assert.deepEqual(copy.run('switch_on_restored_autobook', input), first);
  assert.equal(copy.run('switch_on_restored_autobook', { id }).error, 'restored_power_not_open');
  assert.equal(live(copy).length, 1);
});

test('left off: gone from the list, still off, and written down', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const ids = copy.powers().map((p) => p.id);
  assert.deepEqual(copy.w('leave_restored_agent_powers_off', { ids }).leftOff, ids);
  assert.deepEqual(copy.powers(), []);
  assert.deepEqual([live(copy).length, grounded(copy), copy.setting('agent.decide_proposals')], [0, 0, undefined]);
  assert.equal(copy.one("SELECT COUNT(*) FROM restored_agent_power WHERE workspace_id = ? AND settled_as = 'left_off' AND settled_by = 'studio'"), 6);
  assert.throws(() => i.store.db.prepare('DELETE FROM restored_agent_power').run(), /never deleted/);
  assert.throws(() => i.store.db.prepare("UPDATE restored_agent_power SET settled_as = 'on'").run(), /once/);
});

test('an agent reads the list and settles nothing', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  assert.ok(must(i.run('list_restored_agent_powers', { workspaceId: copy.workspaceId }, i.agent), 'list').powers.length >= 4);
  const id = copy.powers().find((p) => p.kind === 'autobook').id;
  assert.equal(copy.run('switch_on_restored_autobook', { id }, i.agent).error, 'human_only');
  assert.equal(copy.run('leave_restored_agent_powers_off', { ids: [id] }, i.agent).error, 'human_only');
  assert.equal(copy.run('settings_set', { key: 'agent.decide_proposals', value: 'decide' }, i.agent).ok, false);
  assert.equal(copy.run('set_agent_dial', { capability: 'post', level: 'auto' }, i.agent).ok, false);
  assert.equal(copy.powers().length, 6);
});

test('the setting of the source decides, never the one in the bundle', (t) => {
  const i = install(t);
  const a = company(i);
  a.w('settings_set', { key: KEY, value: 'as_backup' });
  const bundle = backup(a); // the bundle says as_backup
  a.w('settings_reset', { key: KEY });
  assert.equal(must(i.restore(bundle), 'restore').agentPowersOff, 7, 'the wish itself is one more, and lands off too');
  a.w('settings_set', { key: KEY, value: 'as_backup' });
  const r = must(i.restore(bundle), 'restore');
  const copy = at(i, r.workspaceId);
  assert.deepEqual([copy.setting('agent.decide_proposals'), live(copy).length, grounded(copy)], ['"decide"', 1, 1]);
  assert.deepEqual(kinds(copy.powers()), [['dial', 'post']], 'the dial never comes along (D103), and is named');
  const chain = copy.all("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND entity_id LIKE '{\"restoredFrom\"%'").map((x) => JSON.parse(x.entity_id));
  assert.equal(chain[0].agentPowers, 'as_backup');
});

test('ask: a person is asked before anything is written, the same call goes through with the answer', (t) => {
  const i = install(t);
  const a = company(i);
  a.w('settings_set', { key: KEY, value: 'ask' });
  const bundle = backup(a);
  const before = i.store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get();
  const input = { newWorkspaceName: 'Kopie fragt', idempotencyKey: key() };
  const asked = i.restore(bundle, input);
  assert.deepEqual([asked.error, asked.field, asked.allowed, asked.count, asked.setting], ['agent_powers_to_decide', 'agentPowers', ['off', 'as_backup'], 6, KEY]);
  // The question names what the list names afterwards, in the same words and the same number; the dial is marked as staying off.
  const word = ({ kind, name, was, allows, ceiling }) => ({ kind, name, was, allows, ceiling });
  assert.deepEqual(asked.powers.map(word), at(i, must(i.restore(bundle, { agentPowers: 'off' }), 'off').workspaceId).powers().map(word));
  assert.deepEqual(asked.powers.filter((p) => p.staysOff).map((p) => p.ref), ['post']);
  assert.deepEqual(asked.powers.find((p) => p.ref === 'agent.owner_word_excluded').allows, ['vat-file', 'plugin-install']);
  assert.equal(i.store.db.prepare('SELECT COUNT(*) FROM workspace').pluck().get(), before + 1, 'the one restore said off, the question none');
  const r = must(i.restore(bundle, { ...input, agentPowers: 'as_backup' }), 'restore');
  assert.equal(at(i, r.workspaceId).setting('agent.decide_proposals'), '"decide"');
  assert.equal(i.restore(bundle, { agentPowers: 'ask' }).error, 'invalid_input');
});

test('ask, with nothing opened to the agent: no question', (t) => {
  const i = install(t);
  const a = at(i, i.write('create_workspace', { name: 'Leer Beispiel' }).workspaceId);
  const bundle = backup(a);
  a.w('settings_set', { key: KEY, value: 'ask' });
  assert.equal(must(i.restore(bundle), 'restore').agentPowersOff, undefined);
});

test('a backup from elsewhere lands off; the person who restores may say otherwise', (t) => {
  const from = install(t);
  const a = company(from);
  a.w('settings_set', { key: KEY, value: 'as_backup' });
  const bundle = backup(a);
  const here = install(t);
  assert.equal(must(here.restore(bundle), 'restore').agentPowersOff, 7);
  const r = must(here.restore(bundle, { agentPowers: 'as_backup' }), 'restore');
  assert.equal(live(at(here, r.workspaceId)).length, 1);
});

test('an agent that restores says nothing about its own rights, and under ask gets off', (t) => {
  const i = install(t);
  const a = company(i);
  a.w('invite_member', { email: 'k.b@muster.example', role: 'viewer' });
  a.w('settings_set', { key: 'access.agent_restore', value: 'on' });
  a.w('settings_set', { key: KEY, value: 'ask' });
  const bundle = backup(a);
  const extra = { reason: 'Stand prüfen', idempotencyKey: key() };
  const refused = i.restore(bundle, { ...extra, agentPowers: 'as_backup' }, i.agent);
  assert.deepEqual([refused.error, refused.field], ['human_only', 'agentPowers']);
  const copy = at(i, must(i.restore(bundle, extra, i.agent), 'agent restore').workspaceId);
  assert.deepEqual([copy.setting('agent.decide_proposals'), copy.setting('access.agent_restore'), live(copy).length, grounded(copy)], [undefined, undefined, 0, 0]);
  assert.deepEqual(new Set(kinds(copy.powers()).map((k) => k[0])), new Set(['setting', 'autobook', 'dial', 'grounding']));
});

test('a grant on a rule nobody uses any more is off and not named; a rule changed since leaves the list', (t) => {
  const i = install(t);
  const a = company(i);
  rule(i, a, 'Alte Regel Beispiel', 'CH0000000000000000002', AT);
  const copy = at(i, must(i.restore(backup(a)), 'restore').workspaceId);
  assert.equal(live(copy).length, 0);
  assert.deepEqual(copy.powers().filter((p) => p.kind === 'autobook').map((p) => p.name), ['Fernmeldewerk Beispiel AG']);
  i.store.db.prepare('UPDATE bank_standard SET superseded_at = ? WHERE workspace_id = ? AND superseded_at IS NULL').run(AT, copy.workspaceId);
  assert.deepEqual(copy.powers().filter((p) => p.kind === 'autobook'), []);
});

test('the backup of a restored company brings its open list along, once', (t) => {
  const i = install(t);
  const first = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const second = at(i, must(i.restore(backup(first)), 'restore again').workspaceId);
  assert.deepEqual(kinds(second.powers()), kinds(first.powers()));
  const p = second.powers().find((x) => x.kind === 'autobook');
  second.w(p.switchOn.verb, p.switchOn.input);
  assert.deepEqual([live(second).length, live(first).length], [1, 0]);
});

test('a rule an agent wrote stops and is named; a person\'s own rule goes on; one press each', (t) => {
  const i = install(t);
  const a = at(i, i.write('create_workspace', { name: 'Regelwerk Beispiel' }).workspaceId);
  const make = (name, as) => a.w('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: name } } }, as).rule.ruleId;
  make('Von einer Person');
  a.w('enable_automation_rule', { ruleId: make('Vom Agenten', i.agent) });
  make('Vom Agenten, nie eingeschaltet', i.agent);
  const enabled = (x) => x.all(`SELECT name FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND name LIKE 'Vo%' ORDER BY name`).map((r) => r.name);
  const bundle = backup(a);
  const copy = at(i, must(i.restore(bundle), 'restore').workspaceId);
  assert.deepEqual([enabled(a), enabled(copy)], [['Vom Agenten', 'Von einer Person'], ['Von einer Person']]);
  assert.deepEqual(kinds(copy.powers()), [['automation', 'Vom Agenten']]);
  const [p] = copy.powers();
  // The door an agent comes through, on the dials of a new company: it asks, and nothing is switched on.
  const asked = handleRest(p.switchOn.verb, { workspaceId: copy.workspaceId, ...p.switchOn.input, idempotencyKey: key() }, i.agent).body;
  assert.deepEqual([asked.staged ?? asked.drafted ?? asked.error, enabled(copy), copy.powers().length], [true, ['Von einer Person'], 1]);
  copy.w(p.switchOn.verb, p.switchOn.input);
  copy.w('disable_automation_rule', { ruleId: p.ref });
  assert.deepEqual(copy.powers(), [], 'switched on and off again: decided');
  assert.deepEqual(enabled(at(i, must(i.restore(bundle, { agentPowers: 'as_backup' }), 'as it was').workspaceId)), ['Vom Agenten', 'Von einer Person']);
});

test('a decision counts whichever way it is made, an agent\'s act settles nothing, and it is written down once', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const state = () => copy.all('SELECT kind, ref, settled_as AS s, settled_by AS by FROM restored_agent_power WHERE workspace_id = ? AND settled_at IS NOT NULL');
  copy.w('settings_set', { key: 'agent.settings_sections', value: 'verkauf' }); // something else than the backup had
  copy.w('settings_set', { key: 'agent.decide_proposals', value: 'decide' });
  copy.run('settings_set', { key: 'agent.owner_word_excluded', value: 'pay' }, i.agent);
  assert.deepEqual(state().map((r) => [r.ref, r.s, r.by]).sort(), [['agent.decide_proposals', 'on', 'studio'], ['agent.settings_sections', 'on', 'studio']]);
  copy.w('settings_reset', { key: 'agent.decide_proposals' });
  assert.ok(!copy.powers().some((p) => p.ref === 'agent.decide_proposals'));
  const again = at(i, must(i.restore(backup(copy)), 'again').workspaceId);
  assert.deepEqual(kinds(again.powers()).map((k) => k[1]).sort(), ['Fernmeldewerk Beispiel AG', 'Kundin Beispiel AG', 'agent.owner_word_excluded', 'agent.settings_sections', 'post']);
  assert.equal(copy.w('get_audit_log').chainVerified, true);
});

test('a member reads only what it may read elsewhere', (t) => {
  const i = install(t);
  const copy = at(i, must(i.restore(backup(company(i))), 'restore').workspaceId);
  const { roleId } = copy.w('define_role', { name: 'Stamm Beispiel', capabilities: ['read_master_data'] });
  const { token } = copy.w('invite_member', { email: 'm.s@muster.example', role: roleId });
  const member = { ...i.deps, actor: 'mitglied' };
  i.write('accept_invite', { token }, member);
  const r = i.run('list_restored_agent_powers', { workspaceId: copy.workspaceId }, member);
  assert.deepEqual([[...new Set(must(r, 'list').powers.map((p) => p.kind))], r.notShown], [['setting', 'grounding'], 2]);
});
