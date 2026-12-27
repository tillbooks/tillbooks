/**
 * D178 point 7, the per-person preference registry's four verbs (two reads, two writes), defined here and
 * spread into `ACTIONS` as ONE line (the `settingsActions` precedent), so several agents appending to the
 * append-only registry at once collide over a line rather than a block.
 *
 * Every preference is a def of `src/core/customization/prefDefs/`; these verbs are generic over it. A
 * preference belongs to the CALLING SEAT: no verb takes an actor, so a person (or the agent seat) reads and
 * writes only its own. Membership is asserted in the engine (`ungated(...)` at the A24 boundary, the
 * `notifications_set_preference` shape): every member, viewer included, sets their own look.
 *
 * The writes are `reversible:ui-state` (D160.2, the person's own UI state) and take no idempotency key:
 * both are absolute setters, and a set to the value in force or a reset with nothing stored writes nothing.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { prefsGet, prefsList, prefsReset, prefsSet } from '../core/customization/index.js';
import type { ActionKind } from './actionKind.js';

export interface PrefsActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

/**
 * A preference's value: the def's own schema (integer, number, boolean, string, enum, or a JSON array or
 * object) decides. `anyOf` declares the union for the conformance gate and leaves the boundary type check
 * nothing to reject, so `prefs.ts` stays the single validator (the `set_field_value` precedent).
 */
const VALUE = {
  anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array' }, { type: 'object' }],
} as const;

export function prefsActions(h: PrefsActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  return [
    ctxAction(
      'prefs_list',
      'read',
      "List a person's preferences (Meine Einstellungen), optionally one area: per preference the key, the value in force, the default, isDefault, the value schema, the scope (person: every workspace; workspace: this one only), the area, en and de-CH texts. Yours, or as an agent the person forPerson names (pref_not_yours names who you may). An unknown area is unknown_pref_area.",
      ctxSchema({ area: STR, forPerson: STR }),
      (ctx, input) => prefsList(ctx, input),
    ),
    ctxAction(
      'prefs_get',
      'read',
      "Read one preference by key (for example appearance.theme): the value in force, the default and whether it is the default. Yours, or as an agent the person forPerson names. An unknown key is unknown_pref, with the key it most likely meant as suggestion and the known keys.",
      ctxSchema({ key: STR, forPerson: STR }, ['key']),
      (ctx, input) => prefsGet(ctx, input),
    ),
    ctxAction(
      'prefs_set',
      'write:reversible:ui-state',
      "Set a person's preference (a look or arrangement, never anything the books do; workspace behaviour is settings_set). A person sets their own. An agent passes forPerson, the person whose screen it arranges, while agent.may_set_person_prefs is on; refusals are pref_not_yours with a reason (name_the_person lists the persons; person_only for a key that stays the person's, and for a key written through its own verbs, such as insights.board, use names them). value must fit the key's schema (invalid_pref_value). The way back is prefs_set to previousValue, or prefs_reset.",
      ctxSchema({ key: STR, value: VALUE, forPerson: STR }, ['key', 'value']),
      (ctx, input) => prefsSet(ctx, input),
    ),
    ctxAction(
      'prefs_reset',
      'write:reversible:ui-state',
      "Return a preference to its default, one key or every preference of one area (exactly one of key or area). Yours, or as an agent the person forPerson names (as prefs_set). Nothing stored means nothing changes. Answers the keys it reset. The way back is prefs_set.",
      ctxSchema({ key: STR, area: STR, forPerson: STR }),
      (ctx, input) => prefsReset(ctx, input),
    ),
  ];
}
