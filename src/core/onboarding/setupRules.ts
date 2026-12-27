/**
 * The Einrichten hub's value rules, a leaf the settings module calls from its rule table: a list answer names only
 * the question's own values (each once, `none` alone where the question has it), and the steps set aside name only
 * catalog step ids. Pure; no store, no context.
 */

import { isSetupStepId, multiValueProblem, setupQuestion, VAT_STEP_IDS } from './setupCatalog.js';
import { SETUP_SOURCES_KEY, setupSourcesProblem } from './firstRunSettings.js';
import { SETUP_SKIPPED_STEPS_KEY } from './setupSettings.js';

/** Why `value` is refused for `key`, or null. */
export function setupListProblem(key: string, value: unknown): string | null {
  if (key === SETUP_SOURCES_KEY) return setupSourcesProblem(value);
  if (key === SETUP_SKIPPED_STEPS_KEY) {
    if (typeof value !== 'string') return 'not a string';
    if (value === '') return null;
    const seen = new Set<string>();
    for (const id of value.split(',')) {
      if (!isSetupStepId(id)) return `unknown step '${id}'`;
      if (seen.has(id)) return `'${id}' is named twice`;
      seen.add(id);
    }
    return null;
  }
  const def = setupQuestion(key);
  if (def === undefined || def.multi !== true) return null;
  return multiValueProblem(def, value);
}

/**
 * The steps only a person may set aside: the MWST steps (security review, 02.12.2026). An agent that puts them in
 * `setup.skipped_steps` would silence the VAT path a person must decide (D257).
 */
export const PERSON_ONLY_SKIP_STEPS: readonly string[] = VAT_STEP_IDS;

/** The person-only steps `next` sets aside that `previous` did not: what an agent seat may not add. */
export function personOnlySkipsAdded(previous: unknown, next: unknown): string[] {
  const before = parseSkippedSteps(previous);
  const after = parseSkippedSteps(next);
  return PERSON_ONLY_SKIP_STEPS.filter((id) => after.has(id) && !before.has(id));
}

/** The stored list of steps set aside, as a set (unknown ids dropped). */
export function parseSkippedSteps(value: unknown): Set<string> {
  if (typeof value !== 'string' || value === '') return new Set();
  return new Set(value.split(',').filter((id) => isSetupStepId(id)));
}
