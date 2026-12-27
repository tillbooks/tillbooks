// @ts-nocheck
/**
 * G04 item 18, option C: a person says right by right what the agent may do again, before the restore or after it, with another value if
 * they want, and adds what was not there. One choice is one call of the kind's own verb. The author's tests.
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

test('before the restore: what was said on is on in the copy with the value said, the rest waits', (t) => {
  const i = install(t);
  const w = company(i);
  const choices = [
    { kind: 'autobook', ref: w.autobook, on: true, value: 20000 },
    { kind: 'setting', ref: 'agent.decide_proposals', on: true, value: 'reject' },
    { kind: 'setting', ref: 'rules.autobook_amount_headroom', on: false },
    { kind: 'schedule', ref: w.schedule, on: true, value: { anchorDay: 9 } },
    { kind: 'series', ref: w.series, on: true },
    { kind: 'grounding', ref: w.quiet, on: true },
    { kind: 'automation', ref: w.automation, on: true },
  ];
  const { r, c } = copyOf(i, w.a, { agentPowerChoices: choices });
  assert.deepEqual(outcome(r.agentPowerChoices), ['on', 'on', 'on', 'on', 'on', 'on'], JSON.stringify(r.agentPowerChoices));
  assert.deepEqual(r.agentPowerChoices.map((x) => x.index), [0, 1, 3, 4, 5, 6]);
  assert.deepEqual(r.agentPowerChoices.map((x) => x.refInBackup), [w.autobook, 'agent.decide_proposals', w.schedule, w.series, w.quiet, w.automation]);
  assert.deepEqual(live(c), [{ ceiling: 20000, computed: 12500, by: 'studio' }]);
  assert.equal(c.setting('agent.decide_proposals'), '"reject"');
  assert.equal(c.setting('rules.autobook_amount_headroom'), undefined);
  assert.deepEqual(c.all("SELECT anchor_day AS day, asks_json AS asks, content_by AS by FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active' AND mode = 'post'"), [{ day: 9, asks: '{"0":250000}', by: 'person' }]);
  assert.equal(c.one('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ?'), 1);
  assert.equal(c.one("SELECT ledger_grounding_enabled FROM contact WHERE workspace_id = ? AND name = 'Lieferant Beispiel GmbH'"), 1);
  assert.equal(c.one("SELECT enabled FROM automation_rule WHERE workspace_id = ? AND name = 'Begrüssen'"), 1);
  assert.deepEqual(c.powers().map((p) => p.ref).sort(), ['post', 'rules.autobook_amount_headroom', c.one("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Kundin Beispiel AG'")].sort());
  assert.equal(r.agentPowersOff, 3);
  // C7: told as switched on, with the value beside it where it is another one.
  assert.deepEqual([settled(c, 'autobook'), settled(c, 'schedule'), settled(c, 'series')], [[['on', '20000']], [['on', '{"anchorDay":9}']], [['on', null]]]);
  assert.deepEqual(settled(c, 'setting').sort(), [['on', '"reject"'], [null, null]].sort());
  // The source is untouched.
  assert.deepEqual(live(w.a).map((g) => g.ceiling), [12500]);
});

test('without the field nothing changes; an empty list means none; under ask it is the answer', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('settings_set', { key: 'access.restore_agent_powers', value: 'ask' });
  const bundle = backup(w.a);
  const asked = i.restore(bundle);
  assert.equal(asked.error, 'agent_powers_to_decide');
  const setting = asked.powers.find((p) => p.ref === 'agent.decide_proposals');
  assert.deepEqual(setting.schema.values, ['off', 'reject', 'decide'], 'the question says which values there are');
  assert.deepEqual(asked.powers.find((p) => p.kind === 'schedule').rhythm, { every: 'month', anchorDay: 5, start: '2026-08-01', end: null });
  const none = must(i.restore(bundle, { agentPowerChoices: [] }), 'none');
  assert.deepEqual([none.agentPowerChoices, none.agentPowersOff], [[], 8]);
  assert.equal('agentPowerChoices' in must(i.restore(bundle, { agentPowers: 'off' }), 'off'), false);
});

test('a faulty entry refuses the whole call by name, every one of them, and nothing is written', (t) => {
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const before = [i.count('workspace'), i.count('audit_log'), i.count('idempotency')];
  const faulty = [
    [{ kind: 'wage', ref: 'x', on: true }, 'unknown_kind'],
    [{ kind: 'autobook', ref: 'bstd_nowhere', on: true }, 'unknown_right'],
    [{ kind: 'setting', ref: 'agent.decide_proposals', on: true, value: 'all' }, 'value_outside_schema'],
    [{ kind: 'setting', ref: 'documents.default_payment_terms', on: true, value: 3 }, 'unknown_right'],
    [{ kind: 'setting', ref: 'access.agent_restore', on: true }, 'value_required'],
    [{ kind: 'autobook', ref: w.autobook, on: true, value: 0 }, 'ceiling_not_a_positive_whole_amount'],
    [{ kind: 'autobook', ref: w.unearned, on: true, value: 10.5 }, 'ceiling_not_a_positive_whole_amount'],
    [{ kind: 'dial', ref: 'post', on: true }, 'dial_never_comes_along'],
    [{ kind: 'series', ref: w.series, on: true, value: true }, 'takes_no_value'],
    [{ kind: 'series', ref: w.series, on: false }, 'said_twice'],
    [{ kind: 'schedule', ref: w.schedule, on: true, value: { mode: 'post' } }, 'value_invalid'],
    [{ kind: 'schedule', ref: w.newVorlage, on: true }, 'value_required'],
    [{ kind: 'grounding', ref: w.quiet, on: false }, 'unknown_right'],
    [{ kind: 'automation', ref: w.automation }, 'on_or_off_missing'],
    [{ kind: 'setting', ref: 'rules.autobook_amount_headroom', on: false, value: 200 }, 'value_of_a_right_left_off'],
  ];
  const r = i.restore(bundle, { agentPowerChoices: [{ kind: 'grounding', ref: w.contact, on: true }, ...faulty.map(([f]) => f)] });
  assert.equal(r.error, 'agent_power_choices_invalid');
  assert.deepEqual(r.problems.map((p) => [p.index, p.reason]), faulty.map(([, reason], n) => [n + 1, reason]));
  assert.equal(i.restore(bundle, { agentPowerChoices: [], agentPowers: 'as_backup' }).field, 'agentPowerChoices');
  assert.equal(i.restore(bundle, { agentPowerChoices: {} }).error, 'invalid_input');
  assert.deepEqual([i.count('workspace'), i.count('audit_log'), i.count('idempotency')], before);
});

test('a choice its own verb refuses undoes nothing: the company stands, the others are on, this one waits with its reason', (t) => {
  const i = install(t);
  const w = company(i);
  // Switched off in the source, so the copy's rule is refused by its own verb while the setting beside it goes through.
  w.a.w('settings_set', { key: 'rules.autobook', value: 'off' });
  const { r, c } = copyOf(i, w.a, { agentPowerChoices: [{ kind: 'autobook', ref: w.autobook, on: true }, { kind: 'autobook', ref: w.unearned, on: true }, { kind: 'grounding', ref: w.contact, on: true }] });
  assert.deepEqual(outcome(r.agentPowerChoices), ['autobook_off', 'autobook_off', 'on']);
  assert.equal(live(c).length, 0);
  const waiting = of(c, 'autobook');
  assert.deepEqual([waiting.refused.error, waiting.refused.at, r.agentPowersOff], ['autobook_off', AT, c.powers().length]);
  // Settings go first, wherever they stand in the list.
  const later = must(c.apply([{ id: waiting.id }, { kind: 'setting', ref: 'rules.autobook', value: 'offer' }]), 'later');
  assert.deepEqual([outcome(later.items), later.okCount, later.refusedCount, later.open], [['on', 'on'], 2, 0, c.powers().length]);
  assert.equal(live(c).length, 1);
  // C5: what the backup did not have must still be earned.
  const unearned = c.one("SELECT id FROM bank_standard WHERE workspace_id = ? AND counterparty_label = 'Druckhaus Muster GmbH'");
  c.w('settings_set', { key: 'rules.autobook_offer_after', value: 5 });
  assert.deepEqual(outcome(must(c.apply([{ kind: 'autobook', ref: unearned, value: 500 }]), 'unearned').items), ['autobook_not_earned']);
});

test('a break between the restore and the choices loses no right, and the same call finishes it once', (t) => {
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const input = { agentPowerChoices: [{ kind: 'autobook', ref: w.autobook, on: true }, { kind: 'grounding', ref: w.contact, on: true }], idempotencyKey: 'broken-off' };
  // The power goes after the restore committed, before the first right is looked at.
  const recall = i.store.recallIdempotent;
  i.store.recallIdempotent = function (ws, k, verb) {
    if (verb === 'apply_restored_agent_powers') throw new Error('the power went');
    return recall.call(this, ws, k, verb);
  };
  let answer;
  try {
    answer = i.restore(bundle, input);
  } catch {
    answer = undefined;
  }
  assert.notEqual(answer?.ok, true);
  delete i.store.recallIdempotent;
  const c = i.at(i.store.db.prepare("SELECT id FROM workspace WHERE name = 'Kopie Beispiel'").pluck().get());
  assert.equal(live(c).length, 0);
  assert.equal(of(c, 'autobook') !== undefined && of(c, 'grounding') !== undefined, true);
  const books = i.count('workspace');
  const again = must(i.restore(bundle, input), 'again');
  assert.deepEqual([again.workspaceId, outcome(again.agentPowerChoices), i.count('workspace')], [c.workspaceId, ['on', 'on'], books]);
  // Switched off since: the repeated call answers what it did and switches nothing on.
  c.w('revoke_rule_autobook', { standardId: c.one('SELECT standard_id FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL') });
  assert.deepEqual(outcome(must(i.restore(bundle, input), 'third').agentPowerChoices), ['on', 'on']);
  assert.equal(live(c).length, 0);
  assert.equal(i.restore(bundle, { ...input, agentPowerChoices: [] }).error, 'idempotency_key_conflict');
  const { agentPowerChoices: _, ...bare } = input;
  assert.equal(i.restore(bundle, bare).error, 'idempotency_key_conflict');
});

test('afterwards, by id or by name: once per key, each in its own transaction, on the rows', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const rule = of(c, 'autobook');
  const choices = [{ id: rule.id, value: 20000 }, { kind: 'dial', ref: 'post' }, { kind: 'autobook', ref: rule.ref }, { nonsense: true }];
  const audit = () => c.one("SELECT COUNT(*) FROM audit_log WHERE workspace_id = ? AND entity_kind IN ('rule_autobook_grant', 'agent_dial', 'restored_agent_power')");
  const zero = audit();
  const first = must(c.apply(choices, 'once'), 'first');
  assert.deepEqual(outcome(first.items), ['on', 'on', 'duplicate_in_batch', 'agent_power_choices_invalid']);
  const after = [audit(), i.count('rule_autobook_grant')];
  assert.ok(after[0] > zero);
  assert.deepEqual(must(c.apply(choices, 'once'), 'again').items, first.items);
  assert.deepEqual([audit(), i.count('rule_autobook_grant')], after, 'the same call wrote nothing twice');
  assert.deepEqual(outcome(must(c.apply([{ id: rule.id, value: 1 }], 'once'), 'other value').items), ['idempotency_key_conflict']);
  assert.deepEqual(outcome(must(c.apply([{ id: rule.id }], 'new-key'), 'settled').items), ['restored_power_not_open']);
  assert.deepEqual([c.apply([]).error, c.apply('x').error], ['invalid_input', 'invalid_input']);
  c.w('settings_set', { key: 'agent.batch_max_items', value: 1 });
  assert.equal(c.apply(choices).error, 'batch_too_large');
});

test('another company\'s rights cannot be named: neither its rows nor its ids', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const { c: other } = copyOf(i, w.a);
  const before = JSON.stringify([live(other), other.powers()]);
  const items = must(c.apply([{ id: of(other, 'autobook').id }, { kind: 'autobook', ref: w.autobook }, { kind: 'grounding', ref: w.contact }, { kind: 'series', ref: w.series }, { kind: 'automation', ref: w.automation }]), 'apply').items;
  assert.deepEqual(items.map((x) => x.refusal.error), ['restored_power_not_open', ...Array(4).fill('agent_power_choices_invalid')]);
  assert.equal(JSON.stringify([live(other), other.powers()]), before);
  assert.equal(live(w.a).length, 1);
});

test('a typed ceiling after a restore: up_to_earned holds it to what the rule had, by name', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  c.w('settings_set', { key: CEILING, value: 'up_to_earned' });
  const rule = of(c, 'autobook');
  const over = c.run('switch_on_restored_autobook', { id: rule.id, ceilingMinor: 12501 });
  assert.deepEqual([over.error, over.earnedMinor, over.currency, over.setting], ['autobook_ceiling_above_earned', 12500, 'CHF', CEILING]);
  assert.equal(c.run('switch_on_restored_autobook', { id: rule.id, ceilingMinor: -5 }).field, 'ceilingMinor');
  assert.deepEqual(outcome(must(c.apply([{ id: rule.id, value: 99999 }]), 'over').items), ['autobook_ceiling_above_earned']);
  assert.equal(of(c, 'autobook').refused.error, 'autobook_ceiling_above_earned');
  c.w('switch_on_restored_autobook', { id: rule.id, ceilingMinor: 9000 });
  assert.deepEqual([live(c), settled(c, 'autobook')], [[{ ceiling: 9000, computed: 12500, by: 'studio' }], [['on', '9000']]]);
});

test('on its own page: another value that still widens the agent is told as on, one that does not as left off', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  c.w('settings_set', { key: 'rules.autobook_amount_headroom', value: 200 });
  assert.deepEqual(settled(c, 'setting').filter(([s]) => s !== null), [['on', '200']]);
  c.w('settings_set', { key: 'agent.decide_proposals', value: 'reject' });
  const { c: strict } = copyOf(i, w.a);
  strict.w('settings_set', { key: 'rules.autobook_amount_headroom', value: 120 });
  assert.deepEqual(settled(strict, 'setting').filter(([s]) => s !== null), [['left_off', null]]);
});

test('what could be added now: per kind, with its verb and what blocks it, only what the caller may read', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const add = (kind, extra) => must(c.list({ addable: kind, ...extra }), kind).addable;
  assert.deepEqual(add('autobook').map((p) => [p.name, p.switchOn.verb, p.blocked.error]), [['Druckhaus Muster GmbH', 'grant_rule_autobook', 'needs_setting_answer']]);
  assert.deepEqual(add('grounding').map((p) => p.name), ['Lieferant Beispiel GmbH'], 'the one in the list is not named twice');
  assert.equal(add('schedule').some((p) => p.name === 'Leasing' && p.needs.includes('anchorDay')), true);
  assert.equal(add('dial').some((p) => p.ref === 'post'), false);
  assert.equal(add('dial').some((p) => p.ref === 'send'), true);
  const headroom = add('setting', { search: 'access.agent_restore' });
  assert.deepEqual(headroom.map((p) => [p.ref, p.now, p.wider, p.needs]), [['access.agent_restore', 'off', ['on'], ['value']]]);
  const few = must(c.list({ addable: 'setting', limit: 2 }), 'few');
  assert.equal(few.addable.length, 2);
  assert.ok(few.more > 0 && few.powers.length === 8, 'the list itself stands beside it');
  assert.deepEqual([c.list({ addable: 'wage' }).error, c.list({ addable: 'dial', limit: 0 }).field], ['invalid_input', 'limit']);
  // Everything offered and not blocked goes through as offered.
  const quiet = add('grounding')[0];
  assert.deepEqual(outcome(must(c.apply([{ kind: 'grounding', ref: quiet.ref }, { kind: 'dial', ref: 'send' }, { kind: 'schedule', ref: add('schedule').find((p) => p.name === 'Leasing').ref, value: { every: 'month', anchorDay: 1, start: '2026-09-01', asks: { 0: 5000 } } }]), 'add').items), ['on', 'on', 'on']);
  assert.equal(add('grounding').length, 0);
  // The agent is told only that it is not the agent's to do, and the dial not at all.
  assert.deepEqual([...new Set(must(c.list({ addable: 'setting' }, i.agent), 'agent').addable.map((p) => p.blocked.error))], ['human_only']);
  assert.equal(c.list({ addable: 'dial' }, i.agent).error, 'permission_denied');
});

test('a member switches on only what their own right covers; the rest waits', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const { roleId } = c.w('define_role', { name: 'Stamm Beispiel', capabilities: ['read_master_data', 'read_sales'] });
  const { token } = c.w('invite_member', { email: 'v.b@muster.example', role: roleId });
  const vera = { ...i.deps, actor: 'vera' };
  must(i.run('accept_invite', { token, idempotencyKey: key() }, vera), 'accept');
  const items = must(c.apply([{ id: of(c, 'autobook').id }, { kind: 'dial', ref: 'post' }, { kind: 'setting', ref: 'agent.decide_proposals', value: 'reject' }], key(), vera), 'vera').items;
  assert.deepEqual(outcome(items), ['permission_denied', 'permission_denied', 'permission_denied']);
  assert.equal(of(c, 'autobook').refused, undefined, 'who asked says nothing about the right');
});

test('no agent widens itself, by any door', async (t) => {
  const i = install(t);
  const w = company(i);
  const bundle = backup(w.a);
  const { c } = copyOf(i, w.a);
  const state = () => JSON.stringify([live(c), c.powers(), c.all('SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? ORDER BY key'), c.all('SELECT capability, level FROM agent_dial WHERE workspace_id = ? ORDER BY capability')]);
  // The widest an agent ever stands: every family on auto that a person can open.
  for (const capability of ['post', 'send', 'settings']) c.run('set_agent_dial', { capability, level: 'auto' });
  c.run('settings_set', { key: 'agent.settings_sections', value: 'verkauf,bank,agent,zugriff' });
  const open = c.powers();
  const before = state();
  const choices = open.map((p) => ({ id: p.id }));
  const input = { workspaceId: c.workspaceId, choices, idempotencyKey: 'agent' };
  const grant = { workspaceId: c.workspaceId, id: of(c, 'autobook').id, ceilingMinor: 1, idempotencyKey: 'agent-2' };
  // The verb itself, and REST.
  assert.equal(i.run('apply_restored_agent_powers', input, i.agent).error, 'human_only');
  for (const [verb, args] of [['apply_restored_agent_powers', input], ['switch_on_restored_autobook', grant]]) assert.notEqual(i.within(() => handleRest(verb, args, i.agent).body).ok, true, verb);
  // Through another verb: call_tool, and as a rule's action.
  assert.notEqual(i.within(() => handleRest('call_tool', { workspaceId: c.workspaceId, name: 'apply_restored_agent_powers', args: input }, i.agent).body).ok, true);
  for (const as of [undefined, i.agent]) {
    const rule = c.run('create_automation_rule', { name: `Selber ${as === undefined}`, trigger: { event: 'contact.created' }, action: { tool: 'apply_restored_agent_powers', inputTemplate: { choices } } }, as);
    assert.equal(rule.error, 'action_not_automatable');
  }
  // Under a person's name but not in a person's words: a released Vorschlag, a rule, a plugin, the scheduler.
  const ctx = (origin) => makeContext(i.store, { workspaceId: c.workspaceId, actor: 'studio', origin, clock: i.deps.clock, ids: i.deps.ids, capabilities: capabilityPort(i.store, c.workspaceId, 'studio') });
  const real = ctx().origin;
  for (const kind of ['release', 'rule', 'plugin', 'scheduled']) {
    assert.equal(applyRestoredAgentPowers(ctx({ ...real, kind }), input, () => assert.fail('nothing is called')).error, 'human_only', kind);
  }
  // The restore.
  const chosen = { agentPowerChoices: [{ kind: 'autobook', ref: w.autobook, on: true }] };
  const books = i.count('workspace');
  assert.equal(i.restore(bundle, chosen, i.agent).error, 'human_only');
  w.a.w('settings_set', { key: 'access.agent_restore', value: 'on' });
  assert.equal(i.restore(bundle, { ...chosen, reason: 'Prüfung' }, i.agent).error, 'human_only');
  assert.equal(i.count('workspace'), books);
  // MCP, and a seat that signs in with a token.
  for (const [verb, args] of [['apply_restored_agent_powers', input], ['switch_on_restored_autobook', grant], ['restore_backup', { source: bundle, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'mcp', ...chosen }]]) {
    assert.match(JSON.stringify(i.within(() => callTool(i.agent, verb, args))), /human_only/, verb);
  }
  assert.equal(i.run('apply_restored_agent_powers', input, { ...i.deps, actor: 'token:tok_beispiel' }).ok, false);
  assert.equal(state(), before);
});

test('what a block reaches comes back at its default: an agent confirms no older order of a customer who was blocked since', (t) => {
  const i = install(t);
  const { a, contact } = company(i);
  a.w('settings_set', { key: 'contacts.override_standing', value: 'person' });
  a.w('settings_set', { key: 'contacts.block_reach', value: 'new_only' });
  a.w('sales_order_create', { contactId: contact, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }] });
  a.w('contacts_set_standing', { contactId: contact, blockScope: 'all', blockReason: 'Zahlt nicht' });
  const c = i.at(must(i.restore(backup(a)), 'restore').workspaceId);
  assert.ok(c.powers().some((p) => p.ref === 'contacts.block_reach'), 'it stands in the list, to be switched on again by a person');
  const salesOrderId = c.one('SELECT id FROM sales_order WHERE workspace_id = ?');
  const said = c.run('sales_order_confirm', { salesOrderId }, i.agent);
  assert.deepEqual([said.ok, said.error], [false, 'customer_blocked'], JSON.stringify(said).slice(0, 400));
});
