// @ts-check
/**
 * An event that is offered once per record (`eachOf`) hands a rule a rewritten payload: the element is `result` and part
 * of `input`. The personnel judgement (`eventNeeds`, A24 US-A24.15) names its paths in the verb's own answer, so a verb
 * with a personnel or Spesen need would lose it on the way. Until the judgement maps those paths, no such verb may use
 * `eachOf`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTOMATION_EVENTS } from '../../dist/core/automation/events.js';
import { personnelFieldRules } from '../../dist/core/agent/personnelNeeds.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';

const STATE = /** @type {any} */ ({ summary: true, wageFileRights: ['hr.payroll'] });
/** @param {string} verb @returns {string[]} what a rule would have to be judged by */
const needsOf = (verb) => [
  ...personnelFieldRules(verb, 'args', STATE).map((r) => `args.${r.path}`),
  ...personnelFieldRules(verb, 'answer', STATE).map((r) => `answer.${r.path}`),
  ...requiredCapabilitiesFor(verb, {}).filter((c) => c.startsWith('spesen.') || c.startsWith('hr.')),
];

test('no event offered once per record comes from a verb that carries personnel or Spesen data', () => {
  const each = AUTOMATION_EVENTS.filter((e) => e.eachOf !== undefined);
  assert.ok(each.length > 0, 'the guard found no eachOf event, so it guards nothing');
  for (const e of each) assert.deepEqual(needsOf(e.emittedBy), [], `${e.event} (${e.emittedBy})`);
});

test('the guard sees such a need where there is one', () => {
  const seen = AUTOMATION_EVENTS.filter((e) => e.emittedBy !== '' && needsOf(e.emittedBy).length > 0);
  assert.ok(seen.length > 0);
});
