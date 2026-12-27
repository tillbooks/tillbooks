/**
 * G07's one verb: `search_global`, the cross-entity read over every searchable kind.
 *
 * `kind: 'read'`, so it carries `readOnlyHint` on MCP and no `idempotencyKey` (a read needs none,
 * P5). It owns no table and posts nothing: the engine fans a tenant-scoped query out across the
 * declarative `SEARCHABLE_ENTITY_KINDS` roster plus the G00 custom-field values at call time, and
 * `test/search/search-global.test.mjs` asserts it writes not one row.
 *
 * THE A24 POSTURE IS PER RESULT, NOT PER VERB (US-G07.5, the F00 `dashboard_overview` shape): the
 * boundary declares `ungated('asserted_in_engine', ...)` and the engine fences each kind by that
 * kind's own read capability, silently omitting what the caller could not open. A caller holding
 * zero read domains gets `{ok:true, results:[]}`, indistinguishable from "nothing matches".
 *
 * Defined here rather than inline in `registry.ts` for the reason every sibling module states: the
 * registry is the one append-only tool list and several agents append to it at once, so the smaller
 * the hunk the cheaper the merge. The helpers arrive as a parameter to keep the module graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { searchGlobal, SEARCH_MIN_QUERY_LENGTH, SEARCH_MAX_LIMIT } from '../core/search/index.js';
import type { ActionKind } from './actionKind.js';

export interface SearchActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The G07 verb, spread into `ACTIONS` as one line. */
export function searchActions(h: SearchActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const STR_LIST = { type: 'array', items: STR } as const;

  return [
    ctxAction(
      'search_global',
      'read',
      `Die globale Suche (global search): one query across every searchable record kind at once (Kontakte, Artikel, Belege, Projekte, Deals, Aufgaben, Lieferantenrechnungen, Aufträge, Bestellungen, Anlagen asset, and since D212 Bankzeilen bank_line, Buchungen journal_entry, Konten account, Buchungsregeln bank_rule, Abrechnungsereignisse settlement_event, offene Vorschläge vorschlag, and Mitarbeitende employee (by name only), Mandate retainer, Serienrechnungen recurring_schedule), including workspace-defined custom fields of type text/select/multiselect, findable the moment a value is set (no reindex exists). Every word of q must match, in any order (token-AND); on the records a word also matches as an amount in any common spelling (129.90, 129,90, 1'290.90, 129.-) and as a date (15.11., 15.11.2026, 2026-11-15). Offers, invoices, bills, orders and purchase orders are also found by their customer or supplier, an amount, a day and the words of their lines («Muster 1250»; a sales order not by an amount): the customer only for a caller who may read contacts, a purchase order's amount only for one who may read costs. When nothing holds what was typed, a word of five letters or more may be one letter wrong and the answer says typos: true (typos one | off in the call, else the person's search.typo_tolerance; never a word with a digit, never a custom field). Results are grouped hits {entityKind, entityId, title, snippet?, matchedVia, route, and on a record date?, amountMinor?, currency?}, ranked exact > prefix > contains > a paper found by its customer, amount, day or line > custom-field-only (no relevance score is invented), deduped, paged by limit/cursor with hasMore/nextCursor; truncatedKinds names every kind that has more than this answer brings (a record kind: the newest are searched; any other kind: 200 hits, best titles first). Every kind is fenced by that kind's own read capability: a kind the caller cannot read is silently absent, never counted, never hinted at, so an empty result set is indistinguishable from "no such record". q under ${SEARCH_MIN_QUERY_LENGTH} characters answers query_too_short; an entityKinds value outside the searchable roster answers unknown_entity_kind naming the roster; limit is capped at ${SEARCH_MAX_LIMIT}; savedViewId re-runs a saved global search (its stored q/entityKinds merge under any explicitly named field), so either q or savedViewId must be present. Reads only the local database and never local correspondence (mail, voice, drafts): those kinds are structurally absent from the roster. A pure read: writes nothing, needs no idempotencyKey.`,
      ctxSchema({ q: STR, entityKinds: STR_LIST, limit: INT, cursor: STR, savedViewId: STR, typos: { type: 'string', enum: ['one', 'off'] } }, []),
      (ctx, input) => searchGlobal(ctx, as(input)),
    ),
  ];
}
