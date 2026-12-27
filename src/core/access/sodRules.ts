/**
 * D278 / US-A24.54, the grammar of `access.sod_rules`: pairs `a+b` separated by commas, each side a right
 * (capability id) or an action id (a verb, D281 decision 1). A leaf beside `accessRules.ts` so the settings write
 * path (`settings.ts`) can check a value without importing the access engine.
 */
import { isCapability } from './capabilities.js';
import { CAPABILITY_FOR_ACTION } from './actionCapabilities.js';

/** Is `id` an action (a registered verb) the access rules can name? */
export function isActionId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(CAPABILITY_FOR_ACTION, id);
}

export interface SodPair {
  a: string;
  b: string;
}

/** Parse `access.sod_rules`: pairs `a+b` separated by commas, each side a right or an action id. */
export function parseSodRules(text: string): { pairs: SodPair[] } | { problem: Record<string, unknown> } {
  const pairs: SodPair[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(',')) {
    const entry = raw.trim();
    if (entry === '') continue;
    const sides = entry.split('+').map((x) => x.trim());
    if (sides.length !== 2 || sides[0] === '' || sides[1] === '') return { problem: { reason: 'pair_shape', pair: entry } };
    const [a, b] = sides as [string, string];
    for (const side of [a, b]) {
      if (!isCapability(side) && !isActionId(side)) return { problem: { reason: 'unknown_right_or_action', item: side } };
    }
    if (a === b) return { problem: { reason: 'pair_with_itself', pair: entry } };
    const key = [a, b].sort().join('+');
    if (seen.has(key)) return { problem: { reason: 'pair_twice', pair: entry } };
    seen.add(key);
    pairs.push({ a, b });
  }
  return { pairs };
}

/** The setting rule's check (`settings.ts`): a value that does not parse is `invalid_setting_value`. */
export function sodRulesProblem(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return { reason: 'not_text' };
  const parsed = parseSodRules(value);
  return 'problem' in parsed ? parsed.problem : null;
}

