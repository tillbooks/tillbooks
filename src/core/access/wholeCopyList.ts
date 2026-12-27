/**
 * SR-C (A24 US-A24.85, D296): THE LIST OF A WHOLE-BOOK COPY.
 *
 * A whole-book copy (a backup, an export, a landscape copy, a restore) carries the payroll tables whole. Under
 * `payroll.gl_detail = summary` a book promised that wage detail stays behind the payroll rights, and the general
 * ledger then holds none; a copy is the one door where every salary could still leave. So a copy of such a book needs
 * every right on its list, `hr.payroll` and `hr.sensitive`, held by the copier in that book. A book on `per_person`
 * (today, the default) has the empty list, and every copy verb needs its own capability only (D278).
 *
 * The list is the setting alone (SR-C reconcile, correction (a)): it never asks whether the book holds payroll rows or
 * an employee, so a refusal tells a copier nothing about what the book contains, and no table enumeration can go stale.
 *
 * Read from a raw database handle, because the books a copy carries are read where their data lives: the session's
 * own store (a backup, an export), a source ledger opened read-only by path (a landscape copy), or the staged snapshot
 * of a bundle (a restore). A read that throws counts as filled (fail closed); a stored value that is not `summary`
 * reads as the default, exactly as `getSetting` reads it.
 */

import type { SqliteStore } from '../store/sqlite-store.js';
import type { IdentitySource } from './actors.js';
import { capabilityFor } from './capability.js';

/** The setting that fills the list (D296). */
export const WHOLE_COPY_LIST_SETTING = 'payroll.gl_detail';

/** The rights a copy of a listed book needs, in the order a refusal names them. */
export const WHOLE_COPY_RIGHTS = Object.freeze(['hr.payroll', 'hr.sensitive'] as const);

export type WholeCopyRight = (typeof WHOLE_COPY_RIGHTS)[number];

/** The one method of a database handle this module uses (better-sqlite3's `Database`, or a store's `db`). */
interface ReadsRows {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

/**
 * The list of book `workspaceId` in `db`: both rights while the book is on `summary`, else empty. Fails closed: a
 * database or a settings table that cannot be read answers the full list.
 */
export function wholeCopyList(db: ReadsRows, workspaceId: string): readonly WholeCopyRight[] {
  let row: { value_json: string } | undefined;
  try {
    row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(workspaceId, WHOLE_COPY_LIST_SETTING) as
      | { value_json: string }
      | undefined;
  } catch {
    return WHOLE_COPY_RIGHTS;
  }
  if (row === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(row.value_json);
  } catch {
    // An unparseable stored value is the default to `getSetting` too: the payroll posts per person, as today.
    return [];
  }
  return value === 'summary' ? WHOLE_COPY_RIGHTS : [];
}

/**
 * The refusal when the copier lacks a listed right: `permission_denied`, naming the first missing right as
 * `capability` (the shape every client already renders), every missing one as `missingRights`, and the book.
 */
export function wholeCopyRefusalDetail(workspaceId: string, missing: readonly string[], extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { capability: missing[0], missingRights: [...missing], workspaceId, reason: 'whole_copy_needs_listed_rights', ...extra };
}

/**
 * The rights of `list` that `actor` does NOT hold in book `workspaceId` of `store`, each decided by `capabilityFor`
 * (the one A24 decision: an owner holds every right, an unprovisioned book grants a local caller everything, a role
 * holds what it lists). `store` may be a read-only ledger wrapped as `{ db }`: `capabilityFor` reads `store.db` only.
 */
export function missingWholeCopyRights(
  store: Pick<SqliteStore, 'db'>,
  workspaceId: string,
  actor: string,
  list: readonly string[],
  identitySource?: IdentitySource,
): string[] {
  return list.filter((right) => !capabilityFor(store as SqliteStore, workspaceId, actor, right, identitySource));
}
