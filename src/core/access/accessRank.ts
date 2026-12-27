/**
 * The one rank table for the `access.*` keys (`docs/ux/verwaltung-build-plan.md`, point 3, "Loosening is owner-only
 * for every access key"). Pure: it compares two values of one key and says whether the change loosens. The judge of
 * `accessWrite.ts` and the settings rule (`ACCESS_RULE` in `settings.ts`) both read it, so a key cannot be strict in
 * one place and loose in the other.
 *
 * And the values the G23 profiles set (point 3, the column "Profiles that set it"): `team`, `gruppe` and
 * `grossbetrieb` tighten the ceiling and the anchor. A profile only ever tightens, so a non-owner allowed to apply it
 * passes; taking it off is a loosening and owner-only.
 */

export const SELF_BINDING_SETTING = 'access.self_binding';
export const ANCHOR_REQUIRES_HUMAN_SETTING = 'access.anchor_requires_human';
/** D278 (critic V): what the agent seat may still do on access; `as_today` (default) or `person_only`. */
export const AGENT_SETUP_SETTING = 'access.agent_setup';
/** D291: whether the agent seat may restore a backup (`off`, the default, is today's refusal). */
export const AGENT_RESTORE_SETTING = 'access.agent_restore';

/** The access keys whose loosening is owner-only, in the order of the plan's rank table. */
export const RANKED_ACCESS_KEYS: readonly string[] = [
  'access.self_binding',
  'access.grant_ceiling',
  'access.action_rights',
  'access.sod_mode',
  'access.sod_rules',
  'access.anchor_requires_human',
  'access.agent_setup',
  'access.agent_restore',
  'access.api_tokens',
  'access.api_token_max_days',
  'access.agent_record_scope',
  // D321: two automation keys that decide whose rights a rule runs with and where personnel data may flow. They are
  // judged by the same table (the settings rules ask the one judge), though they are not `access.*` rows.
  'automation.personnel_flow',
  'automation.edit_keeps_author',
];

const RANKS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  'access.self_binding': { off: 0, on: 1 },
  'access.grant_ceiling': { off: 0, own_rights: 1 },
  'access.action_rights': { off: 0, on: 1 },
  'access.sod_mode': { off: 0, warn: 1, refuse: 2 },
  'access.anchor_requires_human': { false: 0, true: 1 },
  'access.agent_setup': { as_today: 0, person_only: 1 },
  // D291: `on` is the LOOSER state, the agent may restore.
  'access.agent_restore': { on: 0, off: 1 },
  // `api_tokens` on is the LOOSER state: tokens may be minted (plan point 3).
  'access.api_tokens': { true: 0, false: 1 },
  // A24 US-A24.15 (security audit 12.2026, critic r3 F2): `book_readers` shows every read_books holder the personnel
  // fields of the agent's records, so it is the LOOSER state; going back to `by_right` is a tightening.
  'access.agent_record_scope': { book_readers: 0, by_right: 1 },
  // D321: `hr_actions` lets a rule copy personnel data into an HR action, `never` lets it read none: the LOOSER
  // state is `hr_actions`. A rule that keeps its first author lets an editor act with that author's rights: `true`
  // is the LOOSER state.
  'automation.personnel_flow': { hr_actions: 0, never: 1 },
  'automation.edit_keeps_author': { true: 0, false: 1 },
};

/**
 * Does moving `key` from `current` to `next` loosen it? `sodModeNow` is the current `access.sod_mode` (the pairs
 * loosen only while they apply). An unknown value ranks as the loosest, so a garbage write never counts as a
 * tightening.
 */
export function accessKeyLoosens(key: string, current: unknown, next: unknown, sodModeNow: unknown): boolean {
  if (key === 'access.sod_rules') return String(sodModeNow) !== 'off' && next !== current;
  // A longer token lifetime is a loosening.
  if (key === 'access.api_token_max_days') return typeof next !== 'number' || typeof current !== 'number' ? next !== current : next > current;
  const rank = RANKS[key];
  if (rank === undefined) return false;
  const r = (v: unknown): number => rank[String(v)] ?? -1;
  return r(next) < r(current);
}

/** What the G23 profiles set for the access keys (D278, D281: `team`, `gruppe`, `grossbetrieb`). */
export const ACCESS_PROFILE_VALUES: Readonly<Record<'team' | 'gruppe' | 'grossbetrieb', Readonly<Record<string, string | boolean>>>> = {
  team: { 'access.grant_ceiling': 'own_rights', 'access.anchor_requires_human': true, 'access.agent_setup': 'person_only' },
  gruppe: { 'access.grant_ceiling': 'own_rights', 'access.anchor_requires_human': true, 'access.agent_setup': 'person_only' },
  grossbetrieb: { 'access.grant_ceiling': 'own_rights', 'access.anchor_requires_human': true, 'access.agent_setup': 'person_only' },
};
