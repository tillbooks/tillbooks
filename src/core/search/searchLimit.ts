/**
 * D361, THE LENGTH OF A SEARCH. A search text is matched against every row, so its cost is text times pattern: it is
 * held to `mcp.search_max_length` characters. The door measures the fields of a call (`src/api/input-boundary.ts`);
 * a SAVED VIEW carries search texts past the door, so its filters are measured here, when the view is stored and
 * again when it is applied (a view can also arrive by a configuration package or a restore).
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Err } from '../result.js';
import { getSetting } from '../settings/settings.js';

export const SEARCH_MAX_LENGTH_SETTING = 'mcp.search_max_length';
export const SEARCH_MAX_LENGTH_DEFAULT = 200;
export const SEARCH_MAX_LENGTH_MIN = 50;
export const SEARCH_MAX_LENGTH_MAX = 2_000;

/** A field of one of these names is a search text. */
export const SEARCH_FIELD_NAMES: readonly string[] = ['q', 'query', 'search'];

/** Filters of a saved view that are search texts under another name, by the kind of record the view lists. */
const VIEW_SEARCH_FILTERS: Readonly<Record<string, readonly string[]>> = {
  gl_archive_entry: ['text'],
  contact: ['segment', 'role'],
};

/** The workspace's `mcp.search_max_length`, or the default when there is no workspace or it cannot be read. */
export function searchMaxLength(ctx: WorkspaceContext | undefined): number {
  if (ctx === undefined) return SEARCH_MAX_LENGTH_DEFAULT;
  try {
    const value = getSetting<number>(ctx, SEARCH_MAX_LENGTH_SETTING);
    return Number.isInteger(value) && value >= SEARCH_MAX_LENGTH_MIN && value <= SEARCH_MAX_LENGTH_MAX ? value : SEARCH_MAX_LENGTH_DEFAULT;
  } catch {
    return SEARCH_MAX_LENGTH_DEFAULT;
  }
}

/** The refusal of a search text over its limit. `setting` is named only to a caller who may know how the workspace is set. */
export function searchTooLongRefusal(found: { field: string; length: number }, maxLength: number, setting?: string, more: Record<string, unknown> = {}): Err {
  return err('invalid_input', {
    field: found.field,
    reason: 'text_too_long',
    length: found.length,
    maxLength,
    ...more,
    ...(setting !== undefined ? { setting, hint: `search for a shorter part, or raise the setting ${setting}` } : {}),
    sentence: {
      en: `The search text in ${found.field} has ${found.length} characters. A search takes at most ${maxLength}. Search for a shorter part of it.`,
      'de-CH': `Der Suchtext in ${found.field} hat ${found.length} Zeichen. Eine Suche nimmt höchstens ${maxLength}. Suche nach einem kürzeren Teil davon.`,
    },
  });
}

/** The longest text inside a filter value (a text, or a list or object of them). */
function longestText(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value === null || typeof value !== 'object') return 0;
  return Object.values(value).reduce((most: number, v) => Math.max(most, longestText(v)), 0);
}

/** Refuses the filters of a saved view when one of its search texts is over the limit; null when all are fine. */
export function refuseLongViewSearch(ctx: WorkspaceContext, entityKind: string, filters: unknown, savedViewId?: string): Err | null {
  if (filters === null || typeof filters !== 'object') return null;
  const names = [...SEARCH_FIELD_NAMES, ...(Object.hasOwn(VIEW_SEARCH_FILTERS, entityKind) ? VIEW_SEARCH_FILTERS[entityKind]! : [])];
  let max: number | undefined;
  for (const [key, value] of Object.entries(filters)) {
    if (!names.includes(key)) continue;
    const length = longestText(value);
    if (length <= SEARCH_MAX_LENGTH_MIN) continue;
    max ??= searchMaxLength(ctx);
    if (length > max) return searchTooLongRefusal({ field: `filters.${key}`, length }, max, SEARCH_MAX_LENGTH_SETTING, savedViewId === undefined ? {} : { savedViewId });
  }
  return null;
}
