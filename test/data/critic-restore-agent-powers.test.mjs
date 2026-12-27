// @ts-nocheck
/**
 * Probes of the independent critic for G04 item 18 (an agent's rights after a restore), head ae57c840d.
 * Each probe asserts what SHOULD hold; those named F1 to F9 were red there and are repaired; the findings stand in
 * `docs/planning/critics/restore-agent-powers-critic.md`.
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
const key = () => `crap-${++keys}`;
const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
};

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crap-'));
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

// --- F1: the copy into an environment ------------------------------------------------------------------------------

for (const scope of ['mandate', 'instance']) {
  test(`F1: env_copy (${scope}) keeps the live company's rights of the agent, as G04 item 18 says`, () => {
    const w = world();
    try {
      const set = (k, value) => slMust(slRun(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: k, value, idempotencyKey: slKey('s') }), k);
      set('agent.decide_proposals', 'decide');
      const c = slMust(slRun(w.deps, 'studio', 'create_contact', { workspaceId: w.b, name: 'Kundin Beispiel AG', partyRole: 'customer', idempotencyKey: slKey('c') }), 'contact').contact.id;
      slMust(slRun(w.deps, 'studio', 'update_contact', { workspaceId: w.b, contactId: c, patch: { ledgerGroundingEnabled: true }, idempotencyKey: slKey('g') }), 'grounding');
      w.empty('ziel');
      const r = slMust(slRun(w.deps, 'studio', 'env_copy', { workspaceId: w.b, source: 'main', target: 'ziel', scope: scope === 'instance' ? 'instance' : `mandate:${w.b}`, sanitize: 'raw', force: true, confirmed: true, idempotencyKey: slKey('cp') }), 'env_copy');
      const db = w.session(w.envDb('ziel')).store.db;
      const copyB = w.environments().ziel.copy_provenance[w.b];
      assert.ok(copyB, JSON.stringify(r).slice(0, 300));
      const got = {
        decide: db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'agent.decide_proposals'").pluck().get(copyB),
        grounded: db.prepare('SELECT COUNT(*) FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 1').pluck().get(copyB),
        named: db.prepare('SELECT COUNT(*) FROM restored_agent_power WHERE workspace_id = ?').pluck().get(copyB),
      };
      assert.deepEqual(got, { decide: '"decide"', grounded: 1, named: 0 });
    } finally {
      w.done();
    }
  });
}

// --- F2: a power without the mark ----------------------------------------------------------------------------------

/** What an agent's own Kassensturz does through its own door once a person pressed everything the list names. */
function agentCounts(i, copy) {
  copy.w('set_agent_dial', { capability: 'post', level: 'auto' });
  return copy.door('record_cash_count', { day: '2026-07-15', countedMinor: 0 });
}

const outcome = (r) => (r.ok ? `counted by ${r.count?.countedBy ?? '?'}` : r.error);

test('F2: control, in a company where nobody opened it the agent counts nothing itself', (t) => {
  const i = install(t);
  assert.equal(agentCounts(i, i.company()).error, 'human_only');
});

test('F2: cash.agent_counts = granted (the agent counts and closes the Kasse itself) lands off and is named', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('cash.agent_counts', 'granted');
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const copy = i.copyOf(a);
  assert.deepEqual(
    { named: copy.powers().map((p) => p.ref), stored: copy.setting('cash.agent_counts'), agent: outcome(agentCounts(i, copy)) },
    { named: ['post', 'cash.agent_counts'], stored: undefined, agent: 'human_only' },
  );
});

test('F2: the agent seeing payer names and mails again (settlement.agent_sees_email = shown) is judged too', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('settlement.agent_sees_email', 'shown');
  const copy = i.copyOf(a);
  assert.deepEqual([copy.setting('settlement.agent_sees_email'), copy.powers().length], [undefined, 1]);
});

const posting = (a) => ({
  date: '2026-03-01',
  source: 'manual',
  lines: [['6500', 'debit'], ['1000', 'credit']].map(([n, side]) => ({ account: a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', n), [side]: 2500 })),
});

// --- F3: a rule the agent wrote runs as the agent -------------------------------------------------------------------

test('F3: an automation rule the AGENT wrote does not act as the agent in the copy before a person said so', (t) => {
  const i = install(t);
  const a = i.company();
  const made = a.w('create_automation_rule', { name: 'Buchen bei neuem Kontakt', trigger: { event: 'contact.created' }, action: { tool: 'post_entry', inputTemplate: posting(a) } }, i.agent);
  a.w('enable_automation_rule', { ruleId: made.rule.ruleId });
  const copy = i.copyOf(a);
  copy.w('create_contact', { name: 'Neue Kundin Beispiel', partyRole: 'customer' });
  const posted = i.store.db.prepare("SELECT created_by AS by FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").all(copy.workspaceId);
  const runs = i.store.db.prepare('SELECT status, actor FROM automation_run WHERE workspace_id = ?').all(copy.workspaceId);
  assert.deepEqual({ posted, runs, named: copy.powers().length }, { posted: [], runs: [], named: 1 });
});

// --- F4: a decision comes back as undecided --------------------------------------------------------------------------

test('F4: a permission a person switched on and later off again on its own page stays off the list', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  const contact = a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer' }).contact.id;
  a.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: true } });
  const copy = i.copyOf(a);
  for (const p of copy.powers()) copy.w(p.switchOn.verb, p.switchOn.input);
  assert.deepEqual(copy.powers(), [], 'control: all on, list empty');
  copy.w('settings_reset', { key: 'agent.decide_proposals' });
  const c = copy.one('SELECT id FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 1');
  copy.w('update_contact', { contactId: c, patch: { ledgerGroundingEnabled: false } });
  assert.deepEqual(copy.powers().map((p) => p.ref), []);
});

test('F4: a rule whose NEW grant was stopped is not offered back past the uses it has to earn', (t) => {
  const i = install(t);
  const a = i.company();
  rule(i, a);
  const copy = i.copyOf(a);
  const standardId = copy.powers()[0].ref;
  grant(i, copy, standardId); // what grant_rule_autobook writes once the rule earned it anew in the copy
  copy.set('rules.autobook_offer_after', 5);
  assert.deepEqual(copy.powers(), [], 'control: granted on its own page, off the list');
  copy.w('revoke_rule_autobook', { standardId });
  assert.equal(copy.run('grant_rule_autobook', { standardId }).error, 'autobook_not_earned', 'control: its own page wants the uses first');
  const open = copy.powers();
  const pressed = open.length === 0 ? 'nothing to press' : copy.run(open[0].switchOn.verb, open[0].switchOn.input).ok;
  assert.equal(pressed, 'nothing to press');
});

// --- F5: the second restore ------------------------------------------------------------------------------------------

test('F5: after a second backup and restore a permission stands in the list once, with the value the backup had', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.settings_sections', 'verkauf,bank,mwst');
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const first = i.copyOf(a);
  for (const p of first.powers()) first.w(p.switchOn.verb, p.switchOn.input);
  first.set('agent.settings_sections', 'verkauf'); // the person narrowed it on purpose
  const second = i.copyOf(first);
  assert.deepEqual(second.powers().map((p) => [p.ref, p.was]), [['post', undefined], ['agent.settings_sections', 'verkauf']], 'in the order of the list: what books alone first');
});

// --- F6 / F7: the word `none` -----------------------------------------------------------------------------------------

test('F6: what lands is a value its own setting accepts (agent.owner_word_excluded = none)', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.owner_word_excluded', 'none');
  const copy = i.copyOf(a);
  const stored = copy.setting('agent.owner_word_excluded');
  const again = stored === undefined ? { ok: true } : i.company('Prüfung Beispiel').run('settings_set', { key: 'agent.owner_word_excluded', value: JSON.parse(stored) });
  assert.deepEqual([stored, again.ok, again.error], [undefined, true, undefined]);
});

test('the setup of a copy with such a value still travels as a configuration package', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.owner_word_excluded', 'none');
  const exported = i.copyOf(a).run('config_export');
  assert.equal(exported.ok, true);
  const diff = i.company('Ziel Beispiel').run('config_diff', { package: exported.package });
  assert.deepEqual(diff.refusals, []);
});

test('F7: agent.decide_proposals_families = none is stricter than a new company: kept, and no right in the list', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals_families', 'none');
  const copy = i.copyOf(a);
  assert.deepEqual([copy.powers().map((p) => p.ref), copy.setting('agent.decide_proposals_families')], [[], '"none"']);
});

// --- F8: who a bundle says it is ---------------------------------------------------------------------------------------

test('F8: a bundle nobody here made, under the id of a company set to as_backup, does not land its rights in force', (t) => {
  const i = install(t);
  const a = i.company();
  a.set(KEY, 'as_backup');
  const other = install(t);
  const b = other.company('Fremde Beispiel AG');
  b.set('agent.decide_proposals', 'decide');
  other.store.db.pragma('foreign_keys = OFF');
  for (const { name } of other.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) other.store.db.exec(`DROP TRIGGER "${name}"`);
  for (const { name } of other.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const cols = other.store.db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(name);
    if (cols.includes('workspace_id')) other.store.db.prepare(`UPDATE "${name}" SET workspace_id = ? WHERE workspace_id = ?`).run(a.workspaceId, b.workspaceId);
  }
  other.store.db.prepare('UPDATE workspace SET id = ? WHERE id = ?').run(a.workspaceId, b.workspaceId);
  const forged = must(other.run('create_backup', { workspaceId: a.workspaceId, idempotencyKey: key() }), 'forged').artifactRef;
  const r = must(i.restore(forged), 'restore');
  assert.equal(i.at(r.workspaceId).setting('agent.decide_proposals'), undefined);
});

// --- What held ----------------------------------------------------------------------------------------------------------

test('every setting that widens the agent: its widest value lands off, one press brings exactly it back, the chain holds', (t) => {
  const i = install(t);
  const wide = {
    'agent.decide_proposals': 'decide', 'agent.decide_proposals_families': 'bank,settlement', 'agent.settings_sections': 'verkauf,agent', 'agent.owner_word_excluded': 'share',
    'agent.approve_on_owner_word': 'on', 'agent.settings_area_respects_strong_default': false, 'agent.settings_proposals_open_max': 10, 'access.api_token_max_days': 3650,
    'access.api_token_default_days': 1000, 'access.agent_restore': 'on', [KEY]: 'as_backup', 'rules.autobook_offer_after': 3, 'rules.autobook_amount_headroom': 1000,
    'rules.autobook_scope': 'open_lines', 'cash.agent_drafts_takings': 'on', 'files.duplicate_beleg': 'allow', 'belege.autobook_figure_trust': 'agent', 'setup.agent_may_answer': 'direct',
    'agent.owner_word_before_draft_minutes': 1440, 'cash.agent_counts': 'granted', 'rules.autobook_suspend_on_change': 'off', 'settlement.agent_sees_email': 'shown',
    // Judged by their readers in the second repair: what they leave out widens it.
    'automation.edit_keeps_author': true, 'access.self_binding': 'off', 'access.agent_record_scope': 'book_readers', 'files.personnel_relink': 'holder_only', 'environments.masked_copies': 'on',
    'copies.mask_scope': 'name_patterns', 'copies.stored_files': 'keep', 'time.approval': 'off', 'requisitions.approval_threshold_rappen': 0, 'requisitions.unpriced_approval': 'by_limit', 'approvals.threshold_rule': 'above',
    'bills.recurring_mode': 'post', 'sales_orders.call_off_over': 'warn', 'contacts.block_reach': 'new_only', 'billing.project_ceiling': 'warn', 'assets.refund_depreciation': 'spread', 'invoices.draft_account_agent_answer': 'agent_audited',
  };
  const a = i.company();
  const refusedInSource = Object.entries(wide).filter(([k, v]) => !a.run('settings_set', { key: k, value: v }).ok).map(([k]) => k);
  assert.deepEqual(refusedInSource, []);
  const openEnded = Object.keys(AGENT_POWER_LANDING).filter((k) => !(k in wide));
  assert.deepEqual(openEnded.sort(), ['access.api_tokens', 'agent.grant_imports_agent_files', 'agent.ignore_under_grant', 'agent.may_set_person_prefs', 'agent.money_release', 'agent.review_settlement_feed', 'belege.qr_trust_folder', 'rules.autobook', 'rules.autobook_derived_keys', 'rules.autobook_typed_ceiling'], 'read by hand: the default of each is its open end');
  const copy = i.copyOf(a, { agentPowers: 'off' });
  const list = copy.powers();
  assert.deepEqual(list.map((p) => p.ref).sort(), Object.keys(wide).sort());
  for (const p of list) assert.ok([undefined, JSON.stringify(settingDef(p.ref).default)].includes(copy.setting(p.ref)) || p.ref === 'agent.owner_word_excluded', p.ref);
  const failed = [];
  for (const p of list) {
    const r = copy.run(p.switchOn.verb, p.switchOn.input);
    if (!r.ok) failed.push([p.ref, r.error]);
  }
  assert.deepEqual(failed, []);
  for (const [k, v] of Object.entries(wide)) assert.equal(copy.setting(k), JSON.stringify(v), k);
  assert.deepEqual([copy.powers(), copy.verified()], [[], true]);
});

test('no governed seat says or sets it: agent, token, plugin; at the verb and at the agent door', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  rule(i, a);
  const bundle = a.w('create_backup').artifactRef;
  const copy = i.at(must(i.restore(bundle), 'restore').workspaceId);
  const id = copy.powers().find((p) => p.kind === 'autobook').id;
  const tries = (actor) => {
    const as = { ...i.deps, actor };
    for (const [verb, input] of [['switch_on_restored_autobook', { id }], ['leave_restored_agent_powers_off', { ids: [id] }], ['settings_set', { key: KEY, value: 'as_backup' }]]) {
      assert.equal(copy.run(verb, input, as).ok, false, `${actor} ${verb}`);
    }
    assert.equal(i.restore(bundle, { agentPowers: 'as_backup', reason: 'Probe' }, as).ok, false, `${actor} restore`);
  };
  for (const actor of ['agent', 'token:tok_beispiel']) tries(actor);
  // A plugin is a plugin only while its call runs (`callScope.ts`).
  withinPluginCall('studio', () => tries('studio'));
  for (const [verb, input] of [['switch_on_restored_autobook', { id }], ['leave_restored_agent_powers_off', { ids: [id] }]]) assert.equal(copy.door(verb, input).error, 'human_only');
  assert.equal(copy.powers().length, 2);
  assert.equal(i.store.db.prepare('SELECT COUNT(*) FROM rule_autobook_grant WHERE revoked_at IS NULL AND workspace_id = ?').pluck().get(copy.workspaceId), 0);
});

test('tenant: the id of another company neither settles nor switches on', (t) => {
  const i = install(t);
  const a = i.company();
  rule(i, a);
  const bundle = a.w('create_backup').artifactRef;
  const [one, two] = [1, 2].map(() => i.at(must(i.restore(bundle), 'restore').workspaceId));
  const id = one.powers()[0].id;
  assert.equal(two.run('switch_on_restored_autobook', { id }).error, 'restored_power_not_open');
  assert.deepEqual(two.w('leave_restored_agent_powers_off', { ids: [id] }).leftOff, []);
  assert.deepEqual([one.powers().length, two.powers().length], [1, 1]);
});

test('the same key with another answer gives the first restore back and changes nothing', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  const bundle = a.w('create_backup').artifactRef;
  const input = { newWorkspaceName: 'Kopie einmal', idempotencyKey: key() };
  const first = must(i.restore(bundle, { ...input, agentPowers: 'off' }), 'first');
  const again = i.restore(bundle, { ...input, agentPowers: 'as_backup' });
  assert.ok(again.ok === false || again.workspaceId === first.workspaceId, JSON.stringify(again).slice(0, 300));
  assert.equal(i.at(first.workspaceId).setting('agent.decide_proposals'), undefined);
  assert.equal(i.store.db.prepare("SELECT COUNT(*) FROM workspace WHERE name = 'Kopie einmal'").pluck().get(), 1);
});

test('F9: under ask, a repeated call of a restore that went through answers it, not the question', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  const bundle = a.w('create_backup').artifactRef;
  const input = { newWorkspaceName: 'Kopie wiederholt', idempotencyKey: key() };
  const first = must(i.restore(bundle, input), 'first');
  a.set(KEY, 'ask'); // switched after the restore went through
  assert.equal(i.restore(bundle, input).workspaceId, first.workspaceId);
});

test('a throw in the middle leaves nothing: no company, no list, and the same key goes through afterwards', (t) => {
  const i = install(t);
  const a = i.company();
  a.set('agent.decide_proposals', 'decide');
  const bundle = a.w('create_backup').artifactRef;
  const count = () => ['workspace', 'restored_agent_power', 'workspace_setting_change'].map((x) => i.store.db.prepare(`SELECT COUNT(*) FROM ${x}`).pluck().get());
  const before = count();
  i.store.db.exec("CREATE TEMP TRIGGER crap_stop BEFORE INSERT ON restored_agent_power BEGIN SELECT RAISE(ABORT, 'stop'); END");
  const input = { idempotencyKey: key(), newWorkspaceName: 'Kopie bricht' };
  assert.equal(i.restore(bundle, input).ok, false);
  assert.deepEqual(count(), before);
  i.store.db.exec('DROP TRIGGER crap_stop');
  const copy = i.at(must(i.restore(bundle, input), 'after').workspaceId);
  assert.deepEqual([copy.powers().length, copy.verified()], [1, true]);
});

// --- The join with develop (26.12.2026): settings that came after the rule was written --------------------------------------

test('how a company reckons containers and loads its rates comes back as it was, and is no right of the agent', (t) => {
  const i = install(t);
  const a = i.company();
  const kept = { 'containers.deposits': 'on', 'containers.missing': 'refuse', 'containers.return_note': 'issue', 'fx.rates_load': 'daily', 'fx.rates_load_currencies': 'EUR,USD' };
  const refusedInSource = Object.entries(kept).filter(([k, v]) => !a.run('settings_set', { key: k, value: v }).ok).map(([k]) => k);
  assert.deepEqual(refusedInSource, []);
  const copy = i.copyOf(a, { agentPowers: 'off' });
  assert.deepEqual(Object.fromEntries(Object.keys(kept).map((k) => [k, copy.setting(k)])), Object.fromEntries(Object.entries(kept).map(([k, v]) => [k, JSON.stringify(v)])));
  assert.deepEqual(copy.powers().map((p) => p.ref), []);
});
