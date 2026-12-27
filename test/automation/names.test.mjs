/**
 * Every trigger and every action the rule picker offers has a name in German and in English.
 *
 * Read off the engine's own catalogue (`list_automation_rules`), never a list typed here, so a capability that
 * registers an event or a write verb without naming it turns this red. The Studio looks a verb up in the same order
 * (`verbLabel` in `app/src/surfaces/Automations/Automations.tsx`): the agent trace's word, the command's, then the
 * rule screen's own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { call, workspace } from './support.mjs';

const APP = new URL('../../app/src/', import.meta.url);

function merge(base, extra) {
  const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
  for (const [k, v] of Object.entries(extra)) base[k] = isObject(base[k]) && isObject(v) ? merge(base[k], v) : v;
  return base;
}

/** The Studio's catalogue in one language: the base file and every surface's fragment. */
function catalogue(locale) {
  const all = JSON.parse(readFileSync(new URL(`i18n/${locale}.json`, APP), 'utf8'));
  for (const dir of readdirSync(new URL('surfaces/', APP)).sort()) {
    const file = new URL(`surfaces/${dir}/messages.${locale}.json`, APP);
    if (existsSync(file)) merge(all, JSON.parse(readFileSync(file, 'utf8')));
  }
  return all;
}

const word = (tree, key) => {
  const value = key.split('.').reduce((node, part) => (node !== null && typeof node === 'object' ? node[part] : undefined), tree);
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
};

const { deps, workspaceId } = workspace('names');
const offered = call(deps, 'list_automation_rules', { workspaceId }).catalogue;

for (const locale of ['de-CH', 'en']) {
  const tree = catalogue(locale);

  test(`every trigger has a name in ${locale}`, () => {
    const triggers = [...new Set(offered.events.map((e) => e.event))];
    assert.ok(triggers.length > 100, 'the engine offered no triggers, so this proves nothing');
    assert.deepEqual(triggers.filter((id) => word(tree, `automation.trigger.${id}`) === undefined), []);
  });

  test(`every action has a name in ${locale}`, () => {
    assert.ok(offered.actions.length > 100, 'the engine offered no actions, so this proves nothing');
    assert.deepEqual(
      offered.actions.filter((id) => [`agent.verb.${id}`, `command.${id}.label`, `automation.verb.${id}`].every((key) => word(tree, key) === undefined)),
      [],
    );
  });

  test(`no two triggers share a name in ${locale}`, () => {
    const names = [...new Set(offered.events.map((e) => e.event))].map((id) => word(tree, `automation.trigger.${id}`));
    assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
  });
}
