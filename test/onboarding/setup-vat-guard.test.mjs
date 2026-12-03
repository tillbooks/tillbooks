// @ts-nocheck
/**
 * THE EINRICHTEN HUB: AN AGENT NEVER SILENCES THE MWST PATH (security review, 02.12.2026). Measured on rows
 * (`workspace_setting`) and on the `setup_status` read, never on a returned `ok` alone.
 *
 *  V1  An agent seat cannot zero the MWST hint (`setup.vat_hint_turnover` is human-only): the engine refuses its
 *      write, its call through the door drafts a person-only Vorschlag, and the stored value does not move.
 *  V2  An agent seat cannot set B7, B8 or B9 aside (`setup.skipped_steps`): refused with `vat_step_person_only`,
 *      on the engine and through the door at the most open dial; the stored list does not move. Other steps it may.
 *  V3  A list a person set aside the VAT steps in may stay in a list the agent writes (only ADDING is refused).
 *  V4  The hub ignores a skip of a VAT step unless a person wrote the list (a row an agent or plugin wrote).
 *
 * SYNTHETIC BY CONSTRUCTION: a fresh in-memory workspace with invented names.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { getSetting, settingsSet } from '../../dist/core/settings/index.js';
import { setupStatus } from '../../dist/core/onboarding/index.js';

const HINT = 'setup.vat_hint_turnover';
const SKIPPED = 'setup.skipped_steps';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId };
}

let seq = 0;
const ikey = (p) => `${p}-${(seq += 1)}`;
const ctxOf = (w, actor) => makeContext(w.deps.store, { workspaceId: w.ws, actor, clock: w.deps.clock, ids: w.deps.ids });
const stored = (w, key) => w.deps.store.db.prepare('SELECT value_json, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.ws, key);

function personSet(w, key, value) {
  const r = getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key, value, idempotencyKey: ikey('p') });
  assert.equal(r.ok, true, JSON.stringify(r));
}

function openDial(w) {
  const r = rest(asStudio(w.deps), 'set_agent_dial', { workspaceId: w.ws, capability: 'customize', level: 'auto', idempotencyKey: ikey('dial') });
  assert.equal(r.ok, true, JSON.stringify(r));
}

const stepState = (w, id) => {
  const r = setupStatus(ctxOf(w, 'studio'), { show: 'all' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.steps.find((s) => s.id === id);
};

test('V1: an agent seat cannot zero the MWST hint, on the engine or through the door', () => {
  const w = world('v1');
  openDial(w);
  const engine = settingsSet(ctxOf(w, 'agent'), { key: HINT, value: 0, idempotencyKey: ikey('e') });
  assert.equal(engine.error, 'human_only');
  const door = rest(asAgent(w.deps), 'settings_set', { workspaceId: w.ws, key: HINT, value: 0, idempotencyKey: ikey('a') });
  // The door drafts a person-only Vorschlag (or refuses); it never applies.
  assert.notEqual(door.ok === true && door.value?.changed === true, true, JSON.stringify(door));
  assert.equal(stored(w, HINT), undefined, 'no row: the default stays in force');
  assert.equal(getSetting(ctxOf(w, 'studio'), HINT), 80000);
  // A person may.
  personSet(w, HINT, 0);
  assert.equal(getSetting(ctxOf(w, 'studio'), HINT), 0);
});

for (const step of ['B7', 'B8', 'B9']) {
  test(`V2: an agent seat cannot set ${step} aside, on the engine or through the door at the most open dial`, () => {
    const w = world(`v2-${step}`);
    openDial(w);
    const engine = settingsSet(ctxOf(w, 'agent'), { key: SKIPPED, value: `Z3,${step}`, idempotencyKey: ikey('e') });
    assert.equal(engine.error, 'human_only', JSON.stringify(engine));
    assert.equal(engine.details?.reason ?? engine.reason, 'vat_step_person_only', JSON.stringify(engine));
    const door = rest(asAgent(w.deps), 'settings_set', { workspaceId: w.ws, key: SKIPPED, value: step, idempotencyKey: ikey('a') });
    assert.equal(door.ok, false, JSON.stringify(door));
    assert.equal(stored(w, SKIPPED), undefined, 'the list did not move');
    // Another step the agent may set aside.
    const other = settingsSet(ctxOf(w, 'agent'), { key: SKIPPED, value: 'Z3', idempotencyKey: ikey('o') });
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.equal(JSON.parse(stored(w, SKIPPED).value_json), 'Z3');
  });
}

test('V3: a VAT step a person set aside may stay in the list the agent writes', () => {
  const w = world('v3');
  personSet(w, SKIPPED, 'B7');
  const r = settingsSet(ctxOf(w, 'agent'), { key: SKIPPED, value: 'B7,Z3', idempotencyKey: ikey('e') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const added = settingsSet(ctxOf(w, 'agent'), { key: SKIPPED, value: 'B7,Z3,B8', idempotencyKey: ikey('e') });
  assert.equal(added.error, 'human_only');
});

test('V4: the hub ignores a skip of a VAT step unless a person wrote the list', () => {
  const w = world('v4');
  // A person's skip is honoured.
  personSet(w, SKIPPED, 'B7,Z3');
  assert.equal(stepState(w, 'B7').state, 'not_relevant');
  assert.equal(stepState(w, 'B7').skipped, true);
  // The same list, last written by an agent seat (a row from before the refusal, or replayed as the agent).
  w.deps.store.db.prepare('UPDATE workspace_setting SET updated_by = ? WHERE workspace_id = ? AND key = ?').run('agent', w.ws, SKIPPED);
  const b7 = stepState(w, 'B7');
  assert.equal(b7.skipped, false);
  assert.equal(b7.state, 'open');
  // A non-VAT step in the same list stays set aside.
  assert.equal(stepState(w, 'Z3').skipped, true);
});
