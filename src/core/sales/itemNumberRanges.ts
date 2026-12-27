/**
 * D00 US-D00.71 (owner, 23.12.2026): how a range of item numbers is WRITTEN, the rule its setting is judged by, and the
 * register of the numbers TILL gave. A leaf module: `settings/settings.ts` imports the rule, `./itemNumbers.ts` gives numbers.
 *
 * `items.number.ranges` holds the ranges as text, joined by commas: `<for>=<prefix><####>[@<start>]`.
 *  - `<for>`: `*` (every item), `product`, `service`, or `category:<id>`; each at most once.
 *  - `<prefix>`: up to 12 letters, digits and `. _ / -` or a blank inside; it may be empty.
 *  - `####`: the least digits of the number, 1 to 9. A longer number grows past them.
 *  - `@<start>`: the first number, optional. Without it the range starts after the highest one its prefix carries in the book.
 *
 * WHY NOT THE DOCUMENT SERIES (`./documentNumbering.ts`): that one is fixed to four document types and to a year, and its
 * counter tells what was given, because an issued document stays for good. An item can be deleted and its number changed, so
 * a counter per prefix is not enough: two ranges may share a prefix with other starts («goods from 2000, services from 1000»),
 * and a range may be changed and changed back. `item_number_given` keeps each number itself, once per company, for good.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isItemKind, type ItemKind } from './itemEnums.js';

export const ITEM_NUMBER_AUTO_KEY = 'items.number.auto';
export const ITEM_NUMBER_RANGES_KEY = 'items.number.ranges';

/** Every number TILL gave an item. Append only: a deleted or renumbered item leaves its row, so the number never comes back. */
export const ITEM_NUMBER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS item_number_given (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  number       TEXT NOT NULL,
  -- The range it came from (prefix and stated start) and its value there; the next one follows the highest value.
  series       TEXT NOT NULL,
  value        INTEGER NOT NULL CHECK (value >= 1),
  -- The item it was given to. No foreign key: the item may be deleted, the row stays.
  item_id      TEXT NOT NULL,
  given_at     TEXT NOT NULL,
  PRIMARY KEY (workspace_id, number)
);
CREATE INDEX IF NOT EXISTS item_number_given_by_series ON item_number_given (workspace_id, series, value);

CREATE TRIGGER IF NOT EXISTS item_number_given_no_update
BEFORE UPDATE ON item_number_given
BEGIN
  SELECT RAISE(ABORT, 'item_number_given_immutable');
END;

CREATE TRIGGER IF NOT EXISTS item_number_given_no_delete
BEFORE DELETE ON item_number_given
BEGIN
  SELECT RAISE(ABORT, 'item_number_given_immutable');
END;
`;

/** Which items a range is for. */
export type ItemNumberScope = { for: 'all' } | { for: 'kind'; kind: ItemKind } | { for: 'category'; categoryId: string };

export type ItemNumberRange = ItemNumberScope & {
  prefix: string;
  digits: number;
  /** The first number, or null: after the highest one the prefix carries in the book. */
  start: number | null;
};

export const ITEM_NUMBER_MAX_PREFIX = 12;
export const ITEM_NUMBER_MAX_DIGITS = 9;
export const ITEM_NUMBER_MAX_START = 999_999_999;

/** What a prefix may hold; it may be empty. */
export const ITEM_NUMBER_PREFIX = /^[\p{L}\p{N}._/ -]*$/u;

/** Parse the stored text, or the reason it cannot be read. An empty text is no range. */
export function parseItemNumberRanges(value: unknown): ItemNumberRange[] | { problem: string; part: string } {
  if (typeof value !== 'string') return { problem: 'range_unreadable', part: String(value) };
  const out: ItemNumberRange[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(',')) {
    const part = raw.trim();
    if (part === '') continue;
    const eq = part.indexOf('=');
    const m = eq <= 0 ? null : /^([^#@]*)(#+)(?:@([0-9]+))?$/.exec(part.slice(eq + 1).trim());
    if (m === null) return { problem: 'range_unreadable', part };
    const target = part.slice(0, eq).trim();
    const scope: ItemNumberScope | null =
      target === '*'
        ? { for: 'all' }
        : isItemKind(target)
          ? { for: 'kind', kind: target }
          : target.startsWith('category:') && target.length > 'category:'.length
            ? { for: 'category', categoryId: target.slice('category:'.length) }
            : null;
    if (scope === null) return { problem: 'range_for_unknown', part };
    if (seen.has(target)) return { problem: 'range_twice', part };
    seen.add(target);
    const prefix = m[1] as string;
    if (prefix.length > ITEM_NUMBER_MAX_PREFIX || !ITEM_NUMBER_PREFIX.test(prefix)) return { problem: 'range_prefix', part };
    const digits = (m[2] as string).length;
    if (digits > ITEM_NUMBER_MAX_DIGITS) return { problem: 'range_digits', part };
    const start = m[3] === undefined ? null : Number(m[3]);
    if (start !== null && (start < 1 || start > ITEM_NUMBER_MAX_START)) return { problem: 'range_start', part };
    out.push({ ...scope, prefix, digits, start });
  }
  return out;
}

/** Which items a range is for, as the text writes it. */
export const itemNumberTarget = (range: ItemNumberScope): string => (range.for === 'all' ? '*' : range.for === 'kind' ? range.kind : `category:${range.categoryId}`);

/** The ranges as the setting stores them: what `parseItemNumberRanges` reads back. */
export function itemNumberRangesText(ranges: readonly ItemNumberRange[]): string {
  return ranges.map((r) => `${itemNumberTarget(r)}=${r.prefix}${'#'.repeat(r.digits)}${r.start === null ? '' : `@${r.start}`}`).join(',');
}

/**
 * The settings rule of `items.number.ranges`: readable, and every category it names is one of this company's. A category the
 * stored text (`stored`) already names may be gone by now: its range gives nothing and never blocks a change to another.
 */
export function refuseItemNumberRanges(ctx: WorkspaceContext, key: string, value: unknown, stored: unknown): Err | null {
  const ranges = parseItemNumberRanges(value);
  if (!Array.isArray(ranges)) return err('invalid_setting_value', { key, value, reason: ranges.problem, part: ranges.part }) as Err;
  const before = parseItemNumberRanges(stored);
  const named = new Set((Array.isArray(before) ? before : []).flatMap((r) => (r.for === 'category' ? [r.categoryId] : [])));
  for (const range of ranges) {
    if (range.for !== 'category' || named.has(range.categoryId)) continue;
    const known = ctx.store.db.prepare('SELECT 1 AS x FROM item_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, range.categoryId);
    if (known === undefined) return err('invalid_setting_value', { key, value, reason: 'range_category_unknown', part: range.categoryId }) as Err;
  }
  return null;
}
