// @ts-nocheck
/**
 * G04 item 18, the screen of option C: the read of the question (`verify_backup {agentPowers: true}`), what only a person's list says, and the
 * Pendenz (`restored_agent_powers`, G15). Nobody is told a right they may not read elsewhere, an agent learns no more than before, and
 * a read writes nothing. The author's tests.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ATTENTION_PROVIDERS } from '../../dist/core/attention/providers.js';
import { AT, backup, company, copyOf, install, key, member, must, of, RULE } from './restored-powers-support.mjs';

/** Every table of the book, row by row: what a read must leave as it was. */
const dump = (i) =>
  JSON.stringify(
    i.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all()
      .map((t) => [t, i.store.db.prepare(`SELECT * FROM "${t}"`).all().map((r) => Object.values(r).map(String))]),
  );
const question = (i, source, extra = {}, as) => i.run('verify_backup', { source, agentPowers: true, ...extra }, as);
const names = (powers) => powers.map((p) => [p.kind, p.kind === 'setting' || p.kind === 'dial' ? p.ref : p.name]);
const QUEUE = 'restored_agent_powers';
const feed = (c, as) => must(c.run('attention_list', { grouping: 'by_kind', idempotencyKey: undefined }, as), 'attention_list');
const rows = (c, as) => feed(c, as).sections.flatMap((s) => s.items).filter((x) => x.queueId === QUEUE);
const badge = (c, as) => must(c.run('attention_summary', { idempotencyKey: undefined }, as), 'attention_summary');

test('the question: under ask the rights of the backup, word for word as the restore would ask, and nothing is written', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('settings_set', { key: RULE, value: 'ask' });
  const source = backup(w.a);
  const files = () => JSON.stringify(readdirSync(join(source, '..'), { recursive: true }).sort());
  const [before, disk] = [dump(i), files()];
  const { agentPowers: q, ...rest } = must(question(i, source), 'question');
  assert.equal(dump(i), before, 'the read writes no row');
  assert.equal(files(), disk, 'and no file');
  assert.equal(q.rule, 'ask');
  const asked = i.restore(source);
  assert.equal(asked.error, 'agent_powers_to_decide');
  // Besides, the page is told which values may be chosen instead: those that give the agent more than what lands.
  assert.deepEqual(q.powers.map(({ wider, ...p }) => p), asked.powers);
  assert.deepEqual(q.powers.find((p) => p.ref === 'agent.decide_proposals').wider, ['reject', 'decide']);
  assert.ok(q.powers.find((p) => p.kind === 'dial').staysOff);
  // Without the option nothing is different from before.
  assert.deepEqual(rest, must(i.run('verify_backup', { source }), 'verify'));
});

test('the question: what may be added exists in the backup, goes through as offered, and is found by its name', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('settings_set', { key: RULE, value: 'ask' });
  const source = backup(w.a);
  // A contact from after the backup is not in it.
  w.a.w('create_contact', { name: 'Neue Beispiel AG', partyRole: 'customer' });
  const q = must(question(i, source), 'question').agentPowers;
  const offered = names(q.addable);
  assert.ok(offered.some(([k, n]) => k === 'grounding' && n === 'Lieferant Beispiel GmbH'));
  assert.ok(offered.some(([k, n]) => k === 'schedule' && n === 'Leasing'));
  assert.ok(!offered.some(([, n]) => n === 'Neue Beispiel AG'));
  assert.ok(!offered.some(([k]) => k === 'dial'), 'a dial family never comes along');
  assert.ok(!offered.some(([, n]) => n === 'Druckhaus Muster GmbH'), 'a rule that has not earned it would only be refused');
  for (const p of q.powers) assert.ok(!q.addable.some((x) => x.kind === p.kind && (x.ref === p.ref || x.name === p.name)), `${p.kind} ${p.ref} is in the list already`);
  assert.deepEqual(names(must(question(i, source, { search: 'leas' }), 'search').agentPowers.addable), [['schedule', 'Leasing']]);
  const value = (p) => (p.kind === 'schedule' ? { every: 'month', anchorDay: 1, start: '2026-08-01', asks: Object.fromEntries(p.asks.map((a) => [a.leg, 120000])) } : p.wider?.[0]);
  const picks = q.addable.filter((p) => p.kind !== 'setting' || p.wider !== undefined);
  const r = must(i.restore(source, { agentPowerChoices: picks.map((p) => ({ kind: p.kind, ref: p.ref, on: true, ...(value(p) === undefined ? {} : { value: value(p) }) })) }), 'restore');
  assert.deepEqual(r.agentPowerChoices.filter((x) => !x.ok).map((x) => [x.kind, x.refInBackup, x.refusal]), []);
});

test('the question: the rule in force is the restore\'s own', (t) => {
  const i = install(t);
  const w = company(i);
  const source = backup(w.a);
  const rule = () => must(question(i, source), 'question').agentPowers;
  assert.deepEqual([rule().rule, rule().addable], ['off', []]);
  assert.equal(rule().powers.length, 8);
  w.a.w('settings_set', { key: RULE, value: 'as_backup' });
  assert.equal(rule().rule, 'as_backup');
  // A file the company did not record is only a file.
  i.store.db.prepare('DELETE FROM backups WHERE workspace_id = ?').run(w.a.workspaceId);
  assert.equal(rule().rule, 'off');
  // Nothing to decide is no question.
  const bare = i.at(must(i.run('create_workspace', { name: 'Leerfeld Beispiel GmbH', idempotencyKey: key() }), 'bare').workspaceId);
  bare.w('settings_set', { key: RULE, value: 'ask' });
  assert.deepEqual(must(question(i, backup(bare)), 'bare').agentPowers, { rule: 'off', powers: [], addable: [], more: 0 });
});

test('the question is a person\'s who may restore the file: no agent, no served subject, no stranger to the books', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('settings_set', { key: RULE, value: 'ask' });
  w.a.w('settings_set', { key: 'access.agent_restore', value: 'on' });
  const source = backup(w.a);
  const told = (r) => assert.ok(!JSON.stringify(r).includes('Fernmeldewerk'), JSON.stringify(r).slice(0, 300));
  for (const [as, error] of [[i.agent, 'human_only'], [{ ...i.person, identitySource: 'served_subject', actor: 'fremd' }, 'permission_denied']]) {
    const r = question(i, source, {}, as);
    assert.equal(r.error, error);
    told(r);
  }
  const token = question(i, source, {}, { ...i.deps, actor: 'token:tok_beispiel', embedder: false });
  assert.equal(token.ok, false);
  told(token);
  // A member of the company who is no owner: refused as the restore refuses them.
  const vera = { ...member(i, w.a, 'vera', ['read_master_data', 'read_sales']), embedder: false };
  const [asked, restored] = [question(i, source, {}, vera), i.restore(source, {}, vera)];
  assert.equal(asked.ok, false);
  assert.equal(asked.error, restored.error);
  told(asked);
  // The agent verifies a file as before, and learns nothing about its rights.
  assert.equal(must(i.run('verify_backup', { source }, i.agent), 'verify').agentPowers, undefined);
});

test('the list says to a person, and only to them, what they lack, what a setting stands on, and what goes one by one', (t) => {
  const i = install(t);
  const w = company(i);
  w.a.w('set_agent_dial', { capability: 'vat-file', level: 'auto' });
  const { c } = copyOf(i, w.a);
  assert.deepEqual(c.powers().filter((p) => p.oneByOne).map((p) => p.ref), ['vat-file']);
  assert.ok(c.powers().every((p) => p.missingRight === undefined));
  const setting = c.powers().find((p) => p.ref === 'agent.decide_proposals');
  assert.equal(setting.now, must(c.run('settings_get', { key: 'agent.decide_proposals' }), 'get').setting?.value ?? setting.now);
  assert.notEqual(setting.now, setting.was);
  assert.deepEqual(setting.wider, ['reject', 'decide']);
  const vera = member(i, c, 'vera', ['read_master_data', 'read_sales']);
  const hers = must(c.list({}, vera), 'vera');
  assert.equal(hers.powers.find((p) => p.kind === 'autobook').missingRight, 'post');
  assert.ok(hers.powers.every((p) => p.missingRight !== undefined));
  const agents = must(c.list({}, i.agent), 'agent').powers;
  for (const field of ['missingRight', 'now', 'wider', 'oneByOne']) assert.ok(agents.every((p) => !(field in p)), field);
});

test('what stands in the list is not offered a second time, a Dauerbuchung neither, though its schedule and its Vorlage are two ids', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  for (const p of c.powers()) {
    const offered = must(c.list({ addable: p.kind, limit: 200 }), p.kind).addable;
    assert.ok(!offered.some((x) => x.ref === p.ref || x.name === p.name), `${p.kind} is in the list already`);
  }
  assert.deepEqual(must(c.list({ addable: 'schedule' }), 'schedule').addable.map((x) => x.name), ['Leasing']);
});

test('a key somebody spent on the inner verb first is not replayed in place of the switch (K1)', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  const dial = of(c, 'dial');
  must(c.run('set_agent_dial', { capability: dial.ref, level: 'ask', idempotencyKey: `squat:dial:${dial.ref}` }), 'the squat');
  must(c.apply([{ kind: 'dial', ref: dial.ref }], 'squat'), 'apply');
  assert.equal(c.one('SELECT level FROM agent_dial WHERE workspace_id = ? AND capability = ?', dial.ref), 'auto');
});

test('the Pendenz: one row, first in Erledigen, counted once, gone when everything is decided', (t) => {
  const i = install(t);
  const w = company(i);
  // The copy first in every table, then the company asked about: a read that forgets the company would find the other's.
  const { c: other } = copyOf(i, w.a);
  const { c } = copyOf(i, w.a);
  assert.deepEqual(rows(w.a), [], 'a company nobody restored has no such line');
  assert.ok(ATTENTION_PROVIDERS.some((p) => p.queueId === QUEUE));
  c.w('tasks_create', { title: 'Ablage', dueAt: '2026-07-10', assigneeUserId: 'studio' });
  const list = feed(c);
  const section = list.sections.find((s) => s.key === 'do');
  assert.ok(section.items.length > 1, 'something else waits too');
  assert.equal(section.items[0].queueId, QUEUE, 'before the overdue task and before Bank');
  assert.deepEqual(section.items[0].titleParams, { count: 8 });
  assert.equal(section.items[0].since, AT);
  assert.equal(section.items[0].count ?? 1, 1);
  assert.equal(section.items[0].decisionOptions, undefined);
  assert.equal(badge(c).queues.find((q) => q.queueId === QUEUE).count, 1);
  assert.equal(badge(c).total, list.total);
  const open = c.powers();
  must(c.apply([{ id: open.find((p) => p.kind === 'autobook').id }]), 'apply');
  assert.deepEqual(rows(c)[0].titleParams, { count: 7 });
  c.w('leave_restored_agent_powers_off', { ids: open.filter((p) => p.kind !== 'autobook').map((p) => p.id) });
  assert.deepEqual(rows(c), []);
  assert.equal(badge(c).queues.some((q) => q.queueId === QUEUE), false);
  assert.deepEqual(rows(other)[0].titleParams, { count: 8 }, 'the other company still waits');
});

test('the Pendenz is for a person who may read one of the rights; no agent finds it in its feed', (t) => {
  const i = install(t);
  const w = company(i);
  const { c } = copyOf(i, w.a);
  assert.deepEqual(rows(c, i.agent), []);
  assert.equal(badge(c, i.agent).queues.some((q) => q.queueId === QUEUE), false);
  const vera = member(i, c, 'vera', ['read_master_data', 'read_sales']);
  assert.deepEqual(rows(c, vera)[0].titleParams, { count: 8 }, 'how many there are is no secret');
  // What is left is a booking rule and a dial family, and Beat may read neither.
  const left = c.powers().filter((p) => p.kind !== 'autobook' && p.kind !== 'dial');
  c.w('leave_restored_agent_powers_off', { ids: left.map((p) => p.id) });
  const beat = member(i, c, 'beat', ['read_master_data', 'read_books']);
  const seen = badge(c, beat);
  assert.deepEqual(rows(c, beat), []);
  assert.equal(seen.queues.some((q) => q.queueId === QUEUE), false);
  assert.equal(must(c.list({}, beat), 'beat').powers.length, 0);
  assert.equal(rows(c, vera).length, 1);
});
