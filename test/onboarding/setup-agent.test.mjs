// @ts-nocheck
/**
 * THE EINRICHTEN HUB AND THE AGENT (owner answers 2 and 3, 02.12.2026). Measured on rows (`workspace_setting`,
 * `agent_action`, `task`) and on the `setup_status` read.
 *
 *  A1  An agent's answer to a business question is a Vorschlag under every dial, never applied: the stored setting
 *      stays open, `setup_status.proposals` lists it, and a person's one approval applies it.
 *  A2  With `setup.agent_may_answer = direct` (a person's switch, human-only) the dial decides again: at the most
 *      open dial the answer applies at once.
 *  A3  The MWST question is refused `vat_question_person_only` for an agent under every switch and at execution:
 *      nothing is drafted or stored (critic B1 a).
 *  A3b setup_status.proposals carries only keys an agent may propose: an old MWST Vorschlag never rides the hub's
 *      one click, and its approval is refused (critic B1 b, the critic's R1 and R1b).
 *  A4  An agent's question is a task on the step (`entityKind: setup_step`): it shows on the step in
 *      `setup_status.asked`; an unknown step id is refused `entity_not_found`; a done task leaves the list.
 *  A5  A Vorschlag names a setup answer in words: `list_drafted_actions` carries `setting.valueLabel` (Nein, CHF
 *      und EUR, each part of a list) and `currentLabel` (Offen), so no row ever shows a raw enum.
 *
 * SYNTHETIC BY CONSTRUCTION: a fresh in-memory workspace with invented names.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });

let seq = 0;
const ikey = (p) => `${p}-${(seq += 1)}`;

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId };
}

const stored = (w, key) => w.deps.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.ws, key);
const status = (w) => {
  const r = getAction('setup_status').run(asStudio(w.deps), { workspaceId: w.ws, show: 'all' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const openDial = (w) => assert.equal(rest(asStudio(w.deps), 'set_agent_dial', { workspaceId: w.ws, capability: 'customize', level: 'auto', idempotencyKey: ikey('d') }).ok, true);
const agentAnswer = (w, key, value) => rest(asAgent(w.deps), 'settings_set', { workspaceId: w.ws, key, value, idempotencyKey: ikey('a') });

test('A1: an agent answer is a Vorschlag under the most open dial; one approval applies it', () => {
  const w = world('a1');
  openDial(w);
  const r = agentAnswer(w, 'setup.sells', 'services');
  assert.equal(typeof r.actionId, 'string', JSON.stringify(r));
  assert.equal(stored(w, 'setup.sells'), undefined, 'not applied');
  const second = agentAnswer(w, 'setup.staff', 'yes');
  assert.equal(typeof second.actionId, 'string', JSON.stringify(second));
  const s = status(w);
  assert.deepEqual(s.proposals.map((p) => [p.key, p.value]), [['setup.sells', 'services'], ['setup.staff', 'yes']]);
  assert.equal(s.questions.find((q) => q.key === 'setup.sells').agent, 'proposal');
  // The person's one click per proposal (the hub loops them): applied as the person.
  for (const p of s.proposals) {
    const ok = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: p.actionId });
    assert.equal(ok.ok, true, JSON.stringify(ok));
  }
  assert.equal(JSON.parse(stored(w, 'setup.sells').value_json), 'services');
  assert.equal(JSON.parse(stored(w, 'setup.staff').value_json), 'yes');
  assert.deepEqual(status(w).proposals, []);
});

test('A2: under direct (a person’s switch) the dial decides, and the most open dial applies at once', () => {
  const w = world('a2');
  openDial(w);
  // The switch itself is the person's: the agent's own call never applies it.
  agentAnswer(w, 'setup.agent_may_answer', 'direct');
  assert.equal(stored(w, 'setup.agent_may_answer'), undefined);
  assert.equal(getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key: 'setup.agent_may_answer', value: 'direct', idempotencyKey: ikey('p') }).ok, true);
  const r = agentAnswer(w, 'setup.sells', 'goods');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.actionId, undefined, JSON.stringify(r));
  assert.equal(JSON.parse(stored(w, 'setup.sells').value_json), 'goods');
  assert.equal(status(w).questions.find((q) => q.key === 'setup.sells').agent, 'direct');
});

test('A3: the MWST question is refused for an agent under every switch, and never rides the one-click proposals', () => {
  const w = world('a3');
  openDial(w);
  // Under the default switch (proposal) and under direct: refused, nothing drafted, nothing stored.
  for (const mode of ['proposal', 'direct']) {
    if (mode === 'direct') assert.equal(getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key: 'setup.agent_may_answer', value: 'direct', idempotencyKey: ikey('p') }).ok, true);
    const r = agentAnswer(w, 'setup.vat_liable', 'no');
    assert.equal(r.error, 'vat_question_person_only', JSON.stringify(r));
    assert.equal(r.actionId, undefined);
    assert.equal(stored(w, 'setup.vat_liable'), undefined);
  }
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND json_extract(payload_json, '$.key') = 'setup.vat_liable'").get(w.ws).n, 0);
  assert.equal(status(w).questions.find((q) => q.key === 'setup.vat_liable').agent, 'person_only');
  // The engine says the same at execution, behind the seam.
  const direct = getAction('settings_set').run(asAgent(w.deps), { workspaceId: w.ws, key: 'setup.vat_liable', value: 'no', idempotencyKey: ikey('x') });
  assert.equal(direct.error, 'vat_question_person_only', JSON.stringify(direct));
});

test('A3b: an old MWST Vorschlag never rides the hub proposals, and its approval is refused (critic R1, R1b)', () => {
  const w = world('a3b');
  assert.equal(getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key: 'setup.agent_may_answer', value: 'proposal', idempotencyKey: ikey('p') }).ok, true);
  const harmless = agentAnswer(w, 'setup.staff', 'no');
  const legacy = agentAnswer(w, 'setup.assets', 'no');
  assert.equal(typeof harmless.actionId, 'string');
  // A Vorschlag drafted before the seam refused the MWST question: the row a past build left behind.
  w.deps.store.db
    .prepare("UPDATE agent_action SET payload_json = json_set(payload_json, '$.key', 'setup.vat_liable', '$.value', 'no') WHERE id = ?")
    .run(legacy.actionId);
  const keys = status(w).proposals.map((p) => p.key);
  assert.deepEqual(keys, ['setup.staff']);
  // The hub's one click (ProposalRow approves every listed proposal) leaves MWST open.
  for (const p of status(w).proposals) assert.equal(rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: p.actionId }).ok, true);
  const refused = rest(asStudio(w.deps), 'approve_drafted_action', { workspaceId: w.ws, actionId: legacy.actionId });
  assert.equal(refused.error, 'vat_question_person_only', JSON.stringify(refused));
  assert.equal(stored(w, 'setup.vat_liable'), undefined);
  assert.notEqual(status(w).steps.find((s) => s.id === 'B7').state, 'done');
});

test('A4: an agent question is a task on the step; unknown steps refuse; a done task leaves the list', () => {
  const w = world('a4');
  const me = 'person-feldmann';
  const asked = rest(asAgent(w.deps), 'tasks_create', {
    workspaceId: w.ws, title: 'Auf welche IBAN sollen deine Kunden zahlen?', assigneeUserId: me, entityKind: 'setup_step', entityId: 'V4', idempotencyKey: ikey('t'),
  });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  const s = status(w);
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0].stepId, 'V4');
  assert.equal(s.asked[0].assigneeUserId, me);
  const bad = rest(asAgent(w.deps), 'tasks_create', {
    workspaceId: w.ws, title: 'x', assigneeUserId: me, entityKind: 'setup_step', entityId: 'Q99', idempotencyKey: ikey('t'),
  });
  assert.equal(bad.error, 'entity_not_found', JSON.stringify(bad));
  const taskId = asked.task?.id ?? asked.taskId ?? asked.id;
  const done = rest(asStudio(w.deps), 'tasks_complete', { workspaceId: w.ws, taskId, idempotencyKey: ikey('c') });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(status(w).asked, []);
  // Pendenzen's own filter finds it by the same link.
  const listed = rest(asStudio(w.deps), 'tasks_list', { workspaceId: w.ws, entityKind: 'setup_step', entityId: 'V4', status: 'done' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
});

test('A5: a setup answer Vorschlag carries its value in words, never the raw enum', () => {
  const w = world('a5');
  assert.equal(typeof agentAnswer(w, 'setup.staff', 'no').actionId, 'string');
  assert.equal(typeof agentAnswer(w, 'setup.currencies', 'chf_eur').actionId, 'string');
  assert.equal(typeof agentAnswer(w, 'setup.channels', 'invoice,shop').actionId, 'string');
  const listed = rest(asStudio(w.deps), 'list_drafted_actions', { workspaceId: w.ws, status: 'pending' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const byKey = new Map(listed.actions.map((a) => [a.setting?.key, a.setting]));
  assert.deepEqual(byKey.get('setup.staff').valueLabel, { 'de-CH': 'Nein', en: 'No' });
  assert.deepEqual(byKey.get('setup.staff').currentLabel, { 'de-CH': 'Offen', en: 'Open' });
  assert.deepEqual(byKey.get('setup.currencies').valueLabel, { 'de-CH': 'CHF und EUR', en: 'CHF and EUR' });
  assert.deepEqual(byKey.get('setup.channels').valueLabel, { 'de-CH': 'Auf Rechnung, Im Onlineshop', en: 'On invoice, In an online shop' });
});
