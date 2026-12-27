// @ts-nocheck
/**
 * G04 item 18: `reopen_restored_agent_powers`, the way back from a wrong click. A right that was left off, or switched on and taken back, stands in the
 * list again, off, and is switched on by the same calls with the same limits. Nothing is switched on by it, no grant is edited, and no older word
 * comes over it. The author's tests.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { capabilityPort } from '../../dist/core/access/capability.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { reopenRestoredAgentPowers } from '../../dist/core/data/restoredPowerReopen.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { backup, company, copyOf, install, key, member, must, of } from './restored-powers-support.mjs';

const VERB = 'reopen_restored_agent_powers';
const KINDS = ['autobook', 'schedule', 'series', 'dial', 'setting', 'automation', 'grounding'];
const reopen = (c, ids, as, idempotencyKey = key()) => c.run(VERB, { ids, idempotencyKey }, as);
/** Opens one right again and answers its place in the list. */
const again = (c, id) => {
  const [item] = must(reopen(c, [id]), 'reopen').items;
  assert.equal(item.ok, true, JSON.stringify(item));
  return item.listId;
};
const why = (r) => must(r, 'reopen').items.map((x) => (x.ok ? (x.alreadyOpen ? 'open' : 'ok') : x.refusal.error));
const leave = (c, ids) => assert.deepEqual(c.w('leave_restored_agent_powers_off', { ids }).leftOff, ids);
const outcome = (r) => must(r, 'apply').items.map((x) => (x.ok ? x.as : x.refusal.error));
const verified = (c) => must(c.run('get_audit_log', { idempotencyKey: undefined }), 'audit').chainVerified;
/** What of the agent is on: everything a right of the list could have switched. */
const state = (c) =>
  JSON.stringify([
    c.all('SELECT * FROM rule_autobook_grant WHERE workspace_id = ? ORDER BY rowid'),
    c.all('SELECT * FROM vorlage_schedule WHERE workspace_id = ? ORDER BY rowid'),
    c.all('SELECT id, auto_issue, pending_change FROM recurring_schedule WHERE workspace_id = ? ORDER BY rowid'),
    c.all('SELECT capability, level, updated_at FROM agent_dial WHERE workspace_id = ? ORDER BY capability'),
    c.all('SELECT key, value_json, updated_at FROM workspace_setting WHERE workspace_id = ? ORDER BY key'),
    c.all('SELECT id, enabled FROM automation_rule WHERE workspace_id = ? ORDER BY rowid'),
    c.all('SELECT id, ledger_grounding_enabled FROM contact WHERE workspace_id = ? ORDER BY rowid'),
  ]);
/** How a person takes a right back that is on, by the verb of its own page. */
const takeBack = (c, p) =>
  ({
    autobook: () => c.w('revoke_rule_autobook', { standardId: p.ref }),
    schedule: () => c.w('set_vorlage_schedule', { ...p.switchOn.input, mode: 'propose' }),
    series: () => c.w('update_recurring_schedule', { scheduleId: p.ref, patch: { autoIssue: false } }),
    dial: () => c.w('set_agent_dial', { capability: p.ref, level: 'ask' }),
    setting: () => c.w('settings_set', { key: p.ref, value: p.now }),
    automation: () => c.w('disable_automation_rule', { ruleId: p.ref }),
    grounding: () => c.w('update_contact', { contactId: p.ref, patch: { ledgerGroundingEnabled: false } }),
  })[p.kind]();
const shown = ({ id: _id, switchOn, ...p }) => ({ ...p, switchOn: { ...switchOn, input: { ...switchOn.input, id: undefined } } });

for (const kind of KINDS)
  test(`${kind}: on, off, opened again, on; and left off, opened again, on`, (t) => {
    const i = install(t);
    const { c } = copyOf(i, company(i).a);
    const order = c.powers().map((p) => `${p.kind}:${p.ref}`);
    const first = of(c, kind);
    let id = first.id;
    for (const round of ['switched on by mistake', 'and once more']) {
      assert.deepEqual(outcome(c.apply([{ id }])), ['on'], round);
      const on = state(c);
      assert.deepEqual(why(reopen(c, [id])), ['restored_power_on'], 'one that is on stays on');
      assert.equal(state(c), on);
      takeBack(c, first);
      assert.equal(c.powers().some((p) => p.id === id), false, 'today it leaves the list');
      const off = state(c);
      const next = again(c, id);
      assert.notEqual(next, id);
      assert.equal(state(c), off, 'nothing is switched by it, no grant touched');
      const row = c.powers().find((p) => p.id === next);
      assert.deepEqual(shown(row), shown(first), 'with what it was');
      assert.deepEqual(c.powers().map((p) => `${p.kind}:${p.ref}`), order, 'where it was');
      id = next;
    }
    leave(c, [id]);
    assert.equal(c.powers().some((p) => p.kind === kind && p.ref === first.ref), false);
    const off = state(c);
    const last = again(c, id);
    assert.equal(state(c), off);
    assert.deepEqual(why(reopen(c, [id])), ['open'], 'an older id finds the row that is open');
    assert.deepEqual(outcome(c.apply([{ id }])), ['restored_power_not_open'], 'but switches nothing on');
    assert.equal(state(c), off);
    must(c.run(c.powers().find((p) => p.id === last).switchOn.verb, c.powers().find((p) => p.id === last).switchOn.input), 'by the call the list names');
    assert.equal(c.powers().some((p) => p.kind === kind && p.ref === first.ref), false);
    if (kind !== 'autobook') return;
    assert.deepEqual(c.all('SELECT amount_ceiling_minor AS m FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL').map((g) => g.m), [12500]);
  });

test('the audit trail names every reopening and still verifies; the settled rows and the new ones stand as written', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const id = of(c, 'dial').id;
  leave(c, [id]);
  const before = c.all('SELECT * FROM restored_agent_power WHERE workspace_id = ? ORDER BY rowid');
  const listId = again(c, id);
  assert.deepEqual(c.all('SELECT * FROM restored_agent_power WHERE workspace_id = ? ORDER BY rowid').slice(0, before.length), before);
  assert.deepEqual(c.all("SELECT entity_id, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'restored_agent_power' AND action = 'reopen'"), [{ entity_id: listId, actor: 'studio' }]);
  assert.equal(verified(c), true);
  assert.throws(() => i.store.db.prepare("UPDATE restored_agent_power SET seen_ref = 'x' WHERE id = ?").run(listId), /only the settling/);
  assert.throws(() => i.store.db.prepare('UPDATE restored_agent_power SET settled_at = NULL, settled_as = NULL WHERE id = ?').run(id), /only the settling/);
});

test('once: the same call again answers what it did and touches nothing, also when the right was decided since', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const ids = ['dial', 'grounding'].map((kind) => of(c, kind).id);
  leave(c, ids);
  const first = must(reopen(c, ids, undefined, 'once'), 'first');
  assert.deepEqual([first.okCount, first.open], [2, 8]);
  leave(c, first.items.map((x) => x.listId));
  const second = must(reopen(c, ids, undefined, 'once'), 'second');
  assert.deepEqual(second.items, first.items);
  assert.deepEqual([second.open, c.powers().length], [6, 6]);
  // A refusal is not remembered: the same key goes through once its reason is gone.
  const p = of(c, 'series');
  assert.deepEqual(outcome(c.apply([{ id: p.id }])), ['on']);
  assert.deepEqual(why(reopen(c, [p.id], undefined, 'later')), ['restored_power_on']);
  takeBack(c, p);
  assert.deepEqual(why(reopen(c, [p.id], undefined, 'later')), ['ok']);
});

test('tenant: with the other company stored first, neither its rows nor an unknown id is opened, and the others of the call are', (t) => {
  const i = install(t);
  const w = company(i);
  const { c: other } = copyOf(i, w.a);
  const { c } = copyOf(i, w.a);
  const [theirs, mine] = [of(other, 'dial').id, of(c, 'dial').id];
  leave(other, [theirs]);
  leave(c, [mine]);
  assert.deepEqual(why(reopen(c, [theirs, mine, 'rap_beispiel'])), ['restored_power_unknown', 'ok', 'restored_power_unknown']);
  assert.deepEqual([other.powers().length, c.powers().length], [7, 8]);
  assert.equal(w.a.powers().length, 0);
});

test('rights: manage_settings, and besides the right the switch asks, one by one', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const ids = KINDS.map((kind) => of(c, kind).id);
  leave(c, ids);
  const beat = member(i, c, 'beat', ['read_master_data', 'read_sales', 'post']);
  assert.equal(reopen(c, ids, beat).error, 'permission_denied');
  const vera = member(i, c, 'vera', ['read_master_data', 'read_sales', 'manage_settings', 'manage_master_data']);
  const hers = must(reopen(c, ids, vera), 'vera').items;
  assert.deepEqual(hers.map((x) => (x.ok ? 'ok' : `${x.refusal.error} ${x.refusal.capability}`)), ['post', 'post', 'issue', 'manage_agent_dial', 'manage_agent_dial', 'manage_automations'].map((r) => `permission_denied ${r}`).concat('ok'));
  // The second setting was never decided and stands there all along.
  assert.deepEqual(c.powers().map((p) => p.kind), ['setting', 'grounding']);
});

test('a person only, at every door: agent, token, plugin, REST, MCP, a released Vorschlag, a rule and the scheduler', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const id = of(c, 'grounding').id;
  leave(c, [id]);
  const before = [state(c), c.powers().length];
  for (const actor of ['agent', 'token:tok_beispiel']) assert.equal(reopen(c, [id], { ...i.deps, actor }).ok, false, actor);
  assert.equal(reopen(c, [id], i.agent).error, 'human_only');
  withinPluginCall('studio', () => assert.equal(reopen(c, [id]).error, 'human_only'));
  const wire = { workspaceId: c.workspaceId, ids: [id], idempotencyKey: key() };
  assert.equal(i.within(() => handleRest(VERB, wire, i.agent)).body.error, 'human_only');
  assert.match(JSON.stringify(i.within(() => callTool(i.agent, VERB, wire))), /human_only/);
  assert.notEqual(i.within(() => handleRest('call_tool', { workspaceId: c.workspaceId, name: VERB, args: wire }, i.agent)).body.ok, true);
  const ctx = (actor, origin) => makeContext(i.store, { workspaceId: c.workspaceId, actor, origin, clock: i.deps.clock, ids: i.deps.ids, capabilities: capabilityPort(i.store, c.workspaceId, actor) });
  for (const kind of ['release', 'rule', 'scheduled', 'plugin']) assert.equal(reopenRestoredAgentPowers(ctx('studio', { ...ctx('studio').origin, kind }), wire).error, 'human_only', kind);
  const draft = i.within(() => enqueueDraftedAction(ctx('agent'), { actionTool: VERB, payload: wire, dialCapability: 'post', idempotencyKey: key() }));
  const actionId = draft.actionId ?? draft.action?.id ?? draft.action?.actionId;
  if (actionId !== undefined) assert.notEqual(c.run('approve_drafted_action', { actionId }).ok, true);
  const rule = c.run('create_automation_rule', { name: 'Wieder öffnen', trigger: { event: 'contact.created' }, action: { tool: VERB, inputTemplate: { ids: [id] } } });
  assert.equal(rule.error, 'action_not_automatable');
  assert.deepEqual([state(c), c.powers().length], before);
});

test('a booking rule: the limits stay; a grant of today is not touched; one paused, changed or removed does not come back', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const p = of(c, 'autobook');
  const live = () => c.all('SELECT id, amount_ceiling_minor AS m FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL AND suspended_at IS NULL');
  // Switched on with a typed ceiling and taken back: the backup's ceiling is offered, not the typed one.
  assert.deepEqual(outcome(c.apply([{ id: p.id, value: 90000 }])), ['on']);
  takeBack(c, p);
  const two = again(c, p.id);
  assert.equal(of(c, 'autobook').ceiling.amountMinor, 12500);
  c.w('settings_set', { key: 'rules.autobook_typed_ceiling', value: 'up_to_earned' });
  assert.deepEqual(outcome(c.apply([{ id: two, value: 12501 }])), ['autobook_ceiling_above_earned']);
  assert.deepEqual(outcome(c.apply([{ id: two, value: 500 }])), ['on']);
  const [grant] = live();
  assert.deepEqual(why(reopen(c, [two])), ['restored_power_on']);
  assert.deepEqual(live(), [grant]);
  // TILL paused it because a booking of it was corrected; ending it afterwards does not wash that off.
  i.store.db.prepare("UPDATE rule_autobook_grant SET suspended_at = '2026-07-16T09:00:00.000Z', suspended_reason = 'changed_booking' WHERE workspace_id = ? AND id = ?").run(c.workspaceId, grant.id);
  assert.deepEqual(why(reopen(c, [two])), ['restored_power_changed']);
  takeBack(c, p);
  assert.deepEqual(why(reopen(c, [two])), ['restored_power_changed']);

  const { c: d } = copyOf(i, i.at(c.workspaceId));
  assert.equal(of(d, 'autobook'), undefined);
  const e = copyOf(i, company(i).a).c;
  const id = of(e, 'autobook').id;
  leave(e, [id]);
  i.store.db.prepare('UPDATE bank_standard SET superseded_at = ? WHERE workspace_id = ? AND id = ?').run('2026-07-16T09:00:00.000Z', e.workspaceId, e.one('SELECT standard_id FROM rule_autobook_grant WHERE workspace_id = ?'));
  assert.deepEqual(why(reopen(e, [id])), ['restored_power_changed']);
});

test('a grant given on the rule\'s own page after the reopening closes the row; the next reopening asks a person again', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const p = of(c, 'autobook');
  leave(c, [p.id]);
  const id = again(c, p.id);
  const standard = p.ref;
  i.store.db
    .prepare("INSERT INTO rule_autobook_grant (id, workspace_id, standard_id, granted_by, granted_at, amount_ceiling_minor, ceiling_currency, clean_uses) VALUES ('agrant_beispiel', ?, ?, 'studio', '2026-07-16T09:00:00.000Z', 700, 'CHF', 5)")
    .run(c.workspaceId, standard);
  assert.equal(of(c, 'autobook'), undefined);
  takeBack(c, p);
  assert.equal(of(c, 'autobook'), undefined, 'the later word holds');
  const next = again(c, id);
  assert.equal(c.one('SELECT COUNT(*) FROM restored_agent_power WHERE workspace_id = ? AND kind = ? AND settled_at IS NULL', 'autobook'), 1, 'one right, one open row');
  assert.equal(of(c, 'autobook').id, next);
});

test('a Dauerbuchung with another rhythm since, one taken away, an ended Serie, a merged contact and an archived rule do not come back', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const ids = Object.fromEntries(['schedule', 'series', 'automation'].map((k) => [k, of(c, k)]));
  leave(c, Object.values(ids).map((p) => p.id));
  c.w('set_vorlage_schedule', { ...ids.schedule.switchOn.input, mode: 'propose', anchorDay: 17 });
  c.w('end_recurring_schedule', { scheduleId: ids.series.ref });
  c.w('archive_automation_rule', { ruleId: ids.automation.ref });
  assert.deepEqual(why(reopen(c, Object.values(ids).map((p) => p.id))), ['restored_power_changed', 'restored_power_changed', 'restored_power_changed']);
  assert.equal(c.powers().length, 5);
});

for (const kind of KINDS.filter((k) => k !== 'dial'))
  test(`${kind}: an older restore call repeated after a reopening switches nothing on`, (t) => {
    const i = install(t);
    const w = company(i);
    const ref = kind === 'setting' ? 'agent.decide_proposals' : w[{ grounding: 'contact' }[kind] ?? kind];
    const source = backup(w.a);
    const input = { agentPowerChoices: [{ kind, ref, on: true }], idempotencyKey: 'alt' };
    // The restore broke off before its choices ran, so the same call would still finish them.
    const recall = i.store.recallIdempotent;
    i.store.recallIdempotent = function (ws, k, verb) {
      if (verb === 'apply_restored_agent_powers') throw new Error('gone');
      return recall.call(this, ws, k, verb);
    };
    try {
      i.restore(source, input);
    } catch {
      // as meant
    }
    delete i.store.recallIdempotent;
    const c = i.at(i.store.db.prepare("SELECT id FROM workspace WHERE name = 'Kopie Beispiel'").pluck().get());
    const p = c.powers().find((x) => x.kind === kind && (kind !== 'setting' || x.ref === ref));
    leave(c, [p.id]);
    const id = again(c, p.id);
    const before = state(c);
    assert.deepEqual(outcome({ ok: true, items: must(i.restore(source, input), 'repeated').agentPowerChoices }), ['restored_power_not_open']);
    assert.equal(state(c), before);
    assert.equal(c.powers().find((x) => x.id === id)?.refused, undefined);
    assert.deepEqual(outcome(c.apply([{ id }])), ['on'], 'a person still may');
  });

test('a restore whose choice went through answers the same again after the right was taken back and opened again', (t) => {
  const i = install(t);
  const w = company(i);
  const source = backup(w.a);
  const input = { agentPowerChoices: [{ kind: 'grounding', ref: w.contact, on: true }], idempotencyKey: 'einmal' };
  const c = i.at(must(i.restore(source, input), 'restore').workspaceId);
  const contact = c.one("SELECT ref FROM restored_agent_power WHERE workspace_id = ? AND kind = 'grounding'");
  const id = c.one("SELECT id FROM restored_agent_power WHERE workspace_id = ? AND kind = 'grounding'");
  c.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: false } });
  again(c, id);
  const before = state(c);
  assert.deepEqual(outcome({ ok: true, items: must(i.restore(source, input), 'repeated').agentPowerChoices }), ['on'], 'what it did then');
  assert.equal(state(c), before);
});

test('a backup of the company: a row opened again comes along open and works there; what was decided before is not this company\'s to open', (t) => {
  const i = install(t);
  const { c } = copyOf(i, company(i).a);
  const open = KINDS.map((kind) => of(c, kind)).filter((p) => p.kind !== 'grounding');
  // Each switched on and taken back first, so its traces travel too.
  assert.deepEqual(outcome(c.apply(open.map((p) => ({ id: p.id })))), open.map(() => 'on'));
  for (const p of open) takeBack(c, p);
  for (const p of open) again(c, p.id);
  const contact = of(c, 'grounding').id;
  leave(c, [contact]);
  const source = backup(c);
  const { c: d } = copyOf(i, c);
  const list = (x) => x.powers().map((p) => [p.kind, p.name]);
  assert.deepEqual(list(d), list(c));
  const settled = d.one("SELECT id FROM restored_agent_power WHERE workspace_id = ? AND kind = 'grounding'");
  assert.deepEqual(why(reopen(d, [settled])), ['restored_power_unknown']);
  const mine = of(d, 'autobook').id;
  leave(d, [mine]);
  again(d, mine);
  const all = d.powers();
  assert.deepEqual(outcome(d.apply(all.map((p) => ({ id: p.id })))), all.map(() => 'on'));
  assert.deepEqual(d.powers(), []);
  // Named in the question as what stays off, and a choice for it goes through in the new company.
  const r = must(i.restore(source, { agentPowerChoices: [{ kind: 'series', ref: of(c, 'series').ref, on: true }] }), 'chosen');
  assert.deepEqual(outcome({ ok: true, items: r.agentPowerChoices }), ['on']);
});
