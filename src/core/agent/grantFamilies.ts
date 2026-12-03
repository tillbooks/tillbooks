/**
 * D213 R3 (owner, 20.11.2026: "let the D196 grant cover settlement"): WHICH KINDS OF VORSCHLAG THE OWNER'S GRANT
 * APPROVES. D196 shipped one reach, the bank-line decisions. R3 adds a second, the settlement decisions (a pull or an
 * import of a reviewed period, the answer to include or ignore one event). Each reach is a
 * GRANT FAMILY, a closed list of verbs reviewed for what its inputs and the books can make it set up.
 *
 * D172: which families the grant reaches is one human-only setting, `agent.decide_proposals_families`, a
 * comma-separated list of family names, default `bank` (exactly the D196 reach). Adding `settlement` widens the
 * grant; `none` keeps the grant to rejecting. The setting's fail-closed reader lives in `decisionGrant.ts`; this
 * module holds the pure parts the settings registry and its value rule read too, so neither imports the agent's
 * decision module (the `ownerWordExcluded.ts` precedent).
 *
 * A widening adds ONE family (or one verb to a family) with its own critic review of its inputs and book-state
 * effects; the sets are pinned by `test/api/d196-grant-coverage.test.mjs`.
 */

/** The setting that carries the families. */
export const AGENT_DECISION_FAMILIES_SETTING = 'agent.decide_proposals_families';

/** The grant families, in the order the Studio lists them. */
export const GRANT_FAMILIES = ['bank', 'settlement'] as const;
export type GrantFamily = (typeof GRANT_FAMILIES)[number];

/**
 * The verbs of each family. `bank` is D196's reviewed reach (paper critic `d196-recut-paper.md`). `settlement` is
 * D213 R3's: the pull and the import (each only with the review's digest, `decisionGrant.ts`) and the Umsatz review's
 * include-or-ignore answer. The booking template left the family in the P4a re-cut: a person's click only.
 */
export const GRANT_FAMILY_TOOLS: Readonly<Record<GrantFamily, readonly string[]>> = {
  bank: ['book_bank_line', 'ignore_bank_line', 'confirm_match', 'set_bank_standard'],
  settlement: ['pull_settlement', 'import_settlement', 'set_settlement_event_ignored'],
};

/** The owner's default: the D196 reach, bank-line decisions only. */
export const GRANT_FAMILIES_DEFAULT: readonly GrantFamily[] = ['bank'];

/** The stored default. */
export const GRANT_FAMILIES_DEFAULT_VALUE = GRANT_FAMILIES_DEFAULT.join(',');

/** The value that names no family (the grant then approves nothing; rejecting is unaffected). */
export const GRANT_FAMILIES_NONE = 'none';

/** The longest stored value: every family once, with commas and room for spaces. */
export const GRANT_FAMILIES_MAX_LENGTH = 100;

/** The family a verb belongs to, or null when no grant family holds it. */
export function grantFamilyOf(verb: string): GrantFamily | null {
  for (const family of GRANT_FAMILIES) if (GRANT_FAMILY_TOOLS[family].includes(verb)) return family;
  return null;
}

/** The verbs a set of families reaches. */
export function toolsOfFamilies(families: Iterable<GrantFamily>): Set<string> {
  const out = new Set<string>();
  for (const family of families) for (const verb of GRANT_FAMILY_TOOLS[family]) out.add(verb);
  return out;
}

function tokensOf(value: string): string[] {
  return value
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/**
 * Why a value cannot be `agent.decide_proposals_families`, or null when it can. `none` (or empty) names no family.
 * Otherwise every name must be a grant family, none twice, and `none` never beside a family.
 */
export function grantFamiliesProblem(value: unknown): { reason: 'not_a_list' | 'unknown_family' | 'repeated_family' | 'none_beside_a_family'; family?: string } | null {
  if (typeof value !== 'string') return { reason: 'not_a_list' };
  const tokens = tokensOf(value);
  if (tokens.length === 1 && tokens[0] === GRANT_FAMILIES_NONE) return null;
  const seen = new Set<string>();
  for (const t of tokens) {
    if (t === GRANT_FAMILIES_NONE) return { reason: 'none_beside_a_family' };
    if (!(GRANT_FAMILIES as readonly string[]).includes(t)) return { reason: 'unknown_family', family: t };
    if (seen.has(t)) return { reason: 'repeated_family', family: t };
    seen.add(t);
  }
  return null;
}

/** The families a value names, or null when it does not parse (the caller fails closed). */
export function parseGrantFamilies(value: unknown): Set<GrantFamily> | null {
  if (grantFamiliesProblem(value) !== null) return null;
  return new Set(tokensOf(value as string).filter((t) => t !== GRANT_FAMILIES_NONE) as GrantFamily[]);
}
