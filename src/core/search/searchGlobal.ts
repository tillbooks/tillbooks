/**
 * G07, `searchGlobal`: one query, fanned out across every searchable kind (P1, P5).
 *
 * A PURE READ MODEL. Every call re-queries the live tables at call time: there is no index to
 * rebuild, no cache to go stale, and no reindex step to forget, which is why a custom field is
 * findable on the very next call after `set_field_value` (US-G07.2). It writes not one row, and
 * the conformance harness holds that with a whole-database snapshot.
 *
 * RBAC IS PER KIND, NEVER A TOP-LEVEL GATE (US-G07.5, the F00 dashboards posture). Each kind is
 * fenced by its own registry `readCapability` through `ctx.capabilities`; a refused kind
 * contributes zero rows and no signal (no count, no placeholder), so search can never disclose the
 * existence of a record the caller could not open. An actor holding no read domain at all gets a
 * plain `{ok:true, results:[]}`, indistinguishable from "nothing matches".
 *
 * RANKING IS DETERMINISTIC AND UNSCORED (data honesty): exact title match, then title prefix, then
 * title contains (which also covers matches on a non-title column such as an email or a note),
 * then custom-field-only, ties broken by `created_at` DESC then id. No numeric relevance figure is
 * computed, so none can be misread as one.
 *
 * WHAT IS REMEMBERED OF A PAPER (24.12.2026): an offer, invoice, bill or order is also found by its customer, an amount, a day and
 * the words of its lines (`papers.ts`), after the records whose own name was typed.
 *
 * ONE LETTER WRONG (24.12.2026): only when nothing holds what was typed, the same kinds are read again and a word of five letters or
 * more may be one letter away. The answer then says `typos: true`. The person's `search.typo_tolerance` decides (one letter by
 * default), `typos` in the call goes before it.
 *
 * ONE ADAPTER FAILING NEVER FAILS THE SEARCH (P9): the kind is dropped and named in `failedKinds`,
 * so the GUI renders its honest partial-failure notice while every other group still answers.
 */

import type { WorkspaceContext } from '../context.js';
import { prefsGetWhole } from '../customization/prefs.js';
import { applySavedView } from '../customization/views.js';
import { err, ok, type Result } from '../result.js';
import {
  SEARCHABLE_ENTITY_KINDS,
  SEARCHABLE_KIND_IDS,
  SEARCHABLE_RECORD_KINDS,
  searchableKindDef,
  searchableRecordKindDef,
  type SearchableKindDef,
  type SearchableRecordKindDef,
} from './registry.js';
import { parseRecordQuery, recordMatches, searchText } from './recordQuery.js';
import { RECORD_SCAN_LIMIT, type RecordCandidate, type RecordReader } from './candidate.js';
import { NAMED_RECORD_READERS, PAPER_READERS } from './papers.js';
import { RECORD_READERS } from './records.js';
import { foldText } from './matcher.js';
import { textHolds } from './fold.js';
import { foldedStart, holdsTyped } from './sqlFold.js';

/** Below this the palette shows a hint and the verb refuses: one character matches everything. */
export const SEARCH_MIN_QUERY_LENGTH = 2;

/** The default and maximum page sizes over the ranked, merged list. */
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;

/** The custom-field types that free-text match. `money|date|bool|contact_ref|entity_ref` never do
 *  (a Rappen integer or a ULID has no meaningful substring), asserted by test so a future type
 *  never silently starts matching raw internal values (US-G07.2 boundary). */
export const SEARCHED_FIELD_TYPES: readonly string[] = ['text', 'select', 'multiselect'];

export interface SearchGlobalInput {
  /** Required unless a savedViewId supplies it: below 2 characters the verb refuses. */
  q?: string;
  entityKinds?: string[];
  limit?: number;
  cursor?: string;
  /** A saved global search (G00, `entityKind:'global_search'`): its stored `{q, entityKinds}` merge
   *  UNDER the explicit fields, so a value named in the request always wins (US-G07.4). */
  savedViewId?: string;
  /** Whether a word may be one letter wrong when nothing holds it as typed; absent: the person's `search.typo_tolerance`. */
  typos?: 'one' | 'off';
}

export interface SearchResultRow {
  entityKind: string;
  entityId: string;
  title: string;
  snippet?: string;
  matchedVia: 'field' | 'custom_field';
  route: string;
  /** D212 phase C: a record's own day (ISO), amount (signed as the record states it) and currency, when it has them. */
  date?: string;
  amountMinor?: number;
  currency?: string;
}

interface Candidate extends SearchResultRow {
  rank: number;
  createdAt: string;
}

/** The rank of a FIELD match, judged against the title the person will see. */
function fieldRank(title: string, q: string): number {
  const t = foldText(title);
  const needle = foldText(q);
  if (t === needle) return 0;
  if (t.startsWith(needle)) return 1;
  return 2;
}

/** A paper found by its customer, an amount, a day or a line: after every record whose own words were typed. */
const REMEMBERED_RANK = 3;
const CUSTOM_FIELD_RANK = 4;

/** The most hits one kind answers; a kind that has more is named in `truncatedKinds`, never cut without a word. */
export const ADAPTER_LIMIT = 200;
const FIELD_VALUE_LIMIT = 400;

/**
 * One kind's adapter: a single tenant-scoped SELECT off the registry row's declared facts. D212 phase C:
 * TOKEN-AND, every word of the query in any matched column, in any order (one word is the old substring
 * match exactly).
 */
function adapterRows(
  ctx: WorkspaceContext,
  def: SearchableKindDef,
  words: readonly string[],
  q: string,
): { id: string; title: string | null; created_at: string }[] {
  const one = holdsTyped(def.matchColumns);
  const match = words.map(() => one).join(' AND ');
  const extra = def.extraWhere === undefined ? '' : ` AND (${def.extraWhere})`;
  const sql =
    `SELECT id, ${def.titleSql} AS title, created_at ` +
    `FROM ${def.table} WHERE workspace_id = ? AND (${match})${extra} ` +
    // The best title first, so a cut never takes the record whose name was typed.
    `ORDER BY till_fold(${def.titleSql}) = ? DESC, till_fold(${def.titleSql}) LIKE ? ESCAPE '\\' DESC, created_at DESC, id LIMIT ${ADAPTER_LIMIT + 1}`;
  const args = [ctx.workspaceId, ...words.flatMap((w) => def.matchColumns.map(() => w)), foldText(q), foldedStart(q)];
  return ctx.store.db.prepare(sql).all(...args) as { id: string; title: string | null; created_at: string }[];
}

/** A named kind's rows as records, its matched columns as their text: what the search for a wrong letter reads. */
const columnReader =
  (def: SearchableKindDef): RecordReader =>
  (ctx) => {
    const extra = def.extraWhere === undefined ? '' : ` AND (${def.extraWhere})`;
    const rows = ctx.store.db
      .prepare(
        `SELECT id, ${def.titleSql} AS title, created_at, ${def.matchColumns.map((c, i) => `${c} AS c${i}`).join(', ')}
           FROM ${def.table} WHERE workspace_id = ?${extra} ORDER BY created_at DESC, id LIMIT ?`,
      )
      .all(ctx.workspaceId, RECORD_SCAN_LIMIT) as ({ id: string; title: string | null; created_at: string } & Record<string, string | null>)[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title ?? '',
      createdAt: r.created_at,
      text: searchText(def.matchColumns.map((_, i) => r[`c${i}`])),
      amounts: [],
      dates: [],
    }));
  };

/** One kind's record as a hit. */
function toHit(def: { kind: string; route: string }, r: RecordCandidate, rank: number): Candidate {
  return {
    entityKind: def.kind,
    entityId: r.id,
    title: r.title,
    matchedVia: 'field',
    route: def.route,
    rank,
    createdAt: r.createdAt,
    ...(r.snippet !== undefined ? { snippet: r.snippet } : {}),
    ...(r.date !== undefined ? { date: r.date } : {}),
    ...(r.amountMinor !== undefined ? { amountMinor: r.amountMinor } : {}),
    ...(r.currency !== undefined ? { currency: r.currency } : {}),
  };
}

/** The call's own word, else the person's preference; a seat without one (the agent) reads the default. */
function forgivesTypos(ctx: WorkspaceContext, asked: SearchGlobalInput['typos']): boolean {
  if (asked !== undefined) return asked === 'one';
  const pref = prefsGetWhole(ctx, { key: 'search.typo_tolerance' });
  return !(pref.ok && pref.pref.value === 'off');
}

/** Resolve a custom-field-only candidate's title through its kind's own base row (registry facts). */
function resolveTitle(
  ctx: WorkspaceContext,
  def: SearchableKindDef,
  entityId: string,
): { title: string | null; created_at: string } | undefined {
  const extra = def.extraWhere === undefined ? '' : ` AND (${def.extraWhere})`;
  const sql =
    `SELECT ${def.titleSql} AS title, created_at FROM ${def.table} ` +
    `WHERE workspace_id = ? AND id = ?${extra}`;
  return ctx.store.db.prepare(sql).get(ctx.workspaceId, entityId) as
    | { title: string | null; created_at: string }
    | undefined;
}

/** A decoded custom-field value's searchable strings: the value for text/select, the members for multiselect. */
function decodedStrings(valueJson: string): string[] {
  try {
    const value: unknown = JSON.parse(valueJson);
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
    return [];
  } catch {
    return [];
  }
}

/** The label a snippet renders: the def's de-CH label, then en, then the stable key. */
function fieldLabel(labelI18nJson: string, key: string): string {
  try {
    const labels: unknown = JSON.parse(labelI18nJson);
    if (labels !== null && typeof labels === 'object') {
      const map = labels as Record<string, unknown>;
      const deCh = map['de-CH'];
      if (typeof deCh === 'string') return deCh;
      const en = map['en'];
      if (typeof en === 'string') return en;
    }
  } catch {
    // fall through to the key
  }
  return key;
}

/**
 * The verb. `(ctx, input) -> Result`, returns its rejections (P9), scopes every query to
 * `ctx.workspaceId` (§H-TENANT), and never writes.
 */
export function searchGlobal(ctx: WorkspaceContext, input: SearchGlobalInput): Result {
  // The G00 seam, one unconditional call, exactly as `listAccounts` makes it: a saved search is
  // stored filters re-RUN live (P5), never a cached result set.
  const viewed = applySavedView(ctx, 'global_search', input);
  if (!viewed.ok) return viewed;
  input = viewed.filter;

  const q = typeof input.q === 'string' ? input.q.trim() : '';
  if (q.length < SEARCH_MIN_QUERY_LENGTH) {
    return err('query_too_short', { minLength: SEARCH_MIN_QUERY_LENGTH });
  }

  let requested: readonly SearchableKindDef[];
  let requestedRecords: readonly SearchableRecordKindDef[];
  if (input.entityKinds === undefined) {
    requested = SEARCHABLE_ENTITY_KINDS;
    requestedRecords = SEARCHABLE_RECORD_KINDS;
  } else {
    const defs: SearchableKindDef[] = [];
    const records: SearchableRecordKindDef[] = [];
    for (const kind of input.entityKinds) {
      const def = searchableKindDef(kind);
      const record = def === undefined ? searchableRecordKindDef(kind) : undefined;
      if (def === undefined && record === undefined) {
        return err('unknown_entity_kind', { entityKind: kind, known: [...SEARCHABLE_KIND_IDS] });
      }
      if (def !== undefined) defs.push(def);
      if (record !== undefined) records.push(record);
    }
    requested = defs;
    requestedRecords = records;
  }

  if (input.typos !== undefined && input.typos !== 'one' && input.typos !== 'off') return err('invalid_input', { field: 'typos', known: ['one', 'off'] });

  const rawLimit = typeof input.limit === 'number' ? Math.floor(input.limit) : SEARCH_DEFAULT_LIMIT;
  if (rawLimit < 1) return err('invalid_limit', { limit: input.limit, max: SEARCH_MAX_LIMIT });
  const limit = Math.min(rawLimit, SEARCH_MAX_LIMIT);

  let offset = 0;
  if (input.cursor !== undefined) {
    offset = Number.parseInt(input.cursor, 10);
    if (Number.isNaN(offset) || offset < 0) return err('invalid_cursor', { cursor: input.cursor });
  }

  // The per-kind RBAC fence (US-G07.5): a kind the actor cannot read is dropped SILENTLY, before
  // any query touches its table. This is the only capability check in the verb, deliberately: a
  // top-level gate could not state a nine-domain rule without lying in one direction or the other.
  const readable = requested.filter((def) => ctx.capabilities.assert(def.readCapability).ok);
  const readableRecords = requestedRecords.filter((def) => ctx.capabilities.assert(def.readCapability).ok);

  const words = q.split(/\s+/).filter((w) => w !== '');
  const byKey = new Map<string, Candidate>();
  const failedKinds: string[] = [];
  const truncatedKinds: string[] = [];

  const tokens = parseRecordQuery(q);
  /** A kind's records, read once per call. */
  const read = new Map<string, RecordCandidate[]>();
  const recordsOf = (kind: string, reader: RecordReader): RecordCandidate[] => {
    const had = read.get(kind);
    if (had !== undefined) return had;
    const rows = reader(ctx);
    read.set(kind, rows);
    return rows;
  };

  for (const def of readable) {
    try {
      const rows = adapterRows(ctx, def, words, q);
      for (const row of rows.slice(0, ADAPTER_LIMIT)) {
        const title = row.title ?? '';
        byKey.set(`${def.kind}:${row.id}`, toHit(def, { id: row.id, title, createdAt: row.created_at, text: '', amounts: [], dates: [] }, fieldRank(title, q)));
      }
      const paper = PAPER_READERS[def.kind];
      if (paper === undefined) {
        if (rows.length > ADAPTER_LIMIT) truncatedKinds.push(def.kind);
        continue;
      }
      // A paper is also found by what a person remembers of it, and says its customer, day and amount either way.
      const records = recordsOf(def.kind, paper);
      for (const r of records) {
        const own = byKey.get(`${def.kind}:${r.id}`);
        if (own !== undefined || recordMatches(tokens, r)) byKey.set(`${def.kind}:${r.id}`, toHit(def, r, own?.rank ?? REMEMBERED_RANK));
      }
      if (records.length >= RECORD_SCAN_LIMIT) truncatedKinds.push(def.kind);
    } catch {
      // P9: one adapter failing must not fail the whole search. Named, never silent.
      failedKinds.push(def.kind);
    }
  }

  // D212 phase C: the record kinds, token-AND with amounts and dates read (`recordQuery.ts`). One reader
  // failing drops its kind and names it (P9), exactly like an adapter above.
  const readerOf = (kind: string): RecordReader => {
    const reader = RECORD_READERS[kind];
    if (reader === undefined) throw new Error(`no reader for record kind ${kind}`);
    return reader;
  };
  for (const def of readableRecords) {
    try {
      const records = recordsOf(def.kind, readerOf(def.kind));
      // A contract that only its customer or a day found comes after the customer.
      const ownName = (r: RecordCandidate): boolean =>
        NAMED_RECORD_READERS[def.kind] === undefined || (r.borrowed !== true && recordMatches(tokens, { text: searchText([r.title]), amounts: [], dates: [] }));
      for (const r of records) if (recordMatches(tokens, r)) byKey.set(`${def.kind}:${r.id}`, toHit(def, r, ownName(r) ? fieldRank(r.title, q) : REMEMBERED_RANK));
      if (records.length >= RECORD_SCAN_LIMIT) truncatedKinds.push(def.kind);
    } catch {
      failedKinds.push(def.kind);
    }
  }

  // The OP7 branch (US-G07.2): live custom-field values, joined to their LIVE defs (not draft, not
  // archived), free-text types only. The SQL search over the JSON-encoded value is a prefilter; the
  // decoded value is re-checked in JS so a match on JSON punctuation never surfaces.
  const readableKinds = new Set(readable.map((d) => d.kind));
  if (readableKinds.size > 0) {
    const placeholders = [...readableKinds].map(() => '?').join(', ');
    try {
      const matching = `FROM custom_field_value v
             JOIN custom_field_def d ON d.id = v.field_def_id
            WHERE v.workspace_id = ?
              AND d.workspace_id = ?
              AND d.archived = 0 AND d.draft = 0
              AND d.type IN (${SEARCHED_FIELD_TYPES.map(() => '?').join(', ')})
              AND v.entity_kind IN (${placeholders})
              AND ${holdsTyped(['v.value'])}`;
      const asked = [ctx.workspaceId, ctx.workspaceId, ...SEARCHED_FIELD_TYPES, ...readableKinds, q];
      const valueRows = ctx.store.db
        .prepare(`SELECT v.entity_kind, v.entity_id, v.value, d.key, d.label_i18n ${matching} LIMIT ${FIELD_VALUE_LIMIT + 1}`)
        .all(...asked) as { entity_kind: string; entity_id: string; value: string; key: string; label_i18n: string }[];

      if (valueRows.length > FIELD_VALUE_LIMIT) {
        const kinds = ctx.store.db.prepare(`SELECT DISTINCT v.entity_kind AS kind ${matching}`).all(...asked) as { kind: string }[];
        for (const { kind } of kinds) if (!truncatedKinds.includes(kind)) truncatedKinds.push(kind);
      }
      for (const row of valueRows.slice(0, FIELD_VALUE_LIMIT)) {
        const matched = decodedStrings(row.value).find((s) => textHolds(s, q));
        if (matched === undefined) continue;
        const key = `${row.entity_kind}:${row.entity_id}`;
        const existing = byKey.get(key);
        const snippet = `${fieldLabel(row.label_i18n, row.key)}: ${matched}`;
        if (existing !== undefined) {
          // Already a field match: keep its rank, add the richer snippet if it has none.
          if (existing.snippet === undefined) existing.snippet = snippet;
          continue;
        }
        const def = searchableKindDef(row.entity_kind);
        if (def === undefined) continue;
        const base = resolveTitle(ctx, def, row.entity_id);
        // A value whose base row is gone, archived away or merged resolves to nothing: dropped.
        if (base === undefined) continue;
        byKey.set(key, {
          entityKind: def.kind,
          entityId: row.entity_id,
          title: base.title ?? '',
          snippet,
          matchedVia: 'custom_field',
          route: def.route,
          rank: CUSTOM_FIELD_RANK,
          createdAt: base.created_at,
        });
      }
    } catch {
      failedKinds.push('custom_field');
    }
  }

  // Nothing holds what was typed: the same kinds, one letter wrong. A kind that failed above stays named and is not read again.
  let typos = false;
  if (byKey.size === 0 && tokens.some((t) => t.near !== null) && forgivesTypos(ctx, input.typos)) {
    const again = [
      ...readable.map((def) => ({ def, reader: PAPER_READERS[def.kind] ?? columnReader(def) })),
      ...readableRecords.map((def) => ({ def, reader: RECORD_READERS[def.kind] })),
    ];
    for (const { def, reader } of again) {
      if (reader === undefined || failedKinds.includes(def.kind)) continue;
      try {
        const records = recordsOf(def.kind, reader);
        for (const r of records) if (recordMatches(tokens, r, true)) byKey.set(`${def.kind}:${r.id}`, toHit(def, r, REMEMBERED_RANK));
        if (records.length >= RECORD_SCAN_LIMIT && !truncatedKinds.includes(def.kind)) truncatedKinds.push(def.kind);
      } catch {
        failedKinds.push(def.kind);
      }
    }
    typos = byKey.size > 0;
  }

  const ranked = [...byKey.values()].sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    if (a.entityKind !== b.entityKind) return a.entityKind < b.entityKind ? -1 : 1;
    return a.entityId < b.entityId ? -1 : 1;
  });

  const page = ranked.slice(offset, offset + limit).map((c): SearchResultRow => {
    const row: SearchResultRow = {
      entityKind: c.entityKind,
      entityId: c.entityId,
      title: c.title,
      matchedVia: c.matchedVia,
      route: c.route,
    };
    if (c.snippet !== undefined) row.snippet = c.snippet;
    if (c.date !== undefined) row.date = c.date;
    if (c.amountMinor !== undefined) row.amountMinor = c.amountMinor;
    if (c.currency !== undefined) row.currency = c.currency;
    return row;
  });

  const hasMore = offset + limit < ranked.length;
  return ok({
    q,
    results: page,
    total: ranked.length,
    hasMore,
    ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
    failedKinds,
    truncatedKinds,
    ...(typos ? { typos: true } : {}),
  });
}
