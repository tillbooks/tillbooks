/**
 * The rate an open item in a foreign currency was taken over at from another system (G21 US-G21.9, `document.migrated_fx_rate`).
 *
 * Such an item has no posted entry its francs could be read off, so the document keeps the rate itself. The import writes it;
 * generation 53 established it once for the items taken over before (`establishMigratedRates`). No rate recorded, corrected
 * or set later moves it.
 *
 * Only an item for which that step found no record at all is still looked up, by the rule it was imported under, until its
 * first settlement keeps what it booked at (`keepMigratedRate`): from then on 1100 carries the item at that rate.
 */

import type { Database } from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';
import { convertMinor, formatRate, parseRate, RATE_SCALE } from './rateMath.js';
import { resolveFxRate } from './rates.js';

export interface MigratedItem {
  readonly id: string;
  readonly currency: string;
  readonly issue_date: string;
}

/** The kept rate, else the one the item is valued at today, else the refusal that says why there is none. */
export function migratedRateOf(ctx: WorkspaceContext, item: MigratedItem): string | Err {
  const kept = ctx.store.db
    .prepare('SELECT migrated_fx_rate FROM document WHERE workspace_id = ? AND id = ?')
    .pluck()
    .get(ctx.workspaceId, item.id) as string | null | undefined;
  if (typeof kept === 'string') return kept;
  const found = resolveFxRate(ctx, { currency: item.currency, date: item.issue_date, byImportRule: true });
  return found.ok ? found.resolved.rate : found;
}

/** Write down the rate a migrated item stands at, once: a kept one is never written again. A native document keeps none. */
export function keepMigratedRate(ctx: WorkspaceContext, documentId: string): void {
  const item = ctx.store.db
    .prepare(
      `SELECT d.id, d.currency, d.issue_date FROM document d JOIN workspace w ON w.id = d.workspace_id
        WHERE d.workspace_id = ? AND d.id = ? AND d.origin = 'migrated' AND d.migrated_fx_rate IS NULL
          AND d.currency <> w.base_currency AND d.issue_date IS NOT NULL`,
    )
    .get(ctx.workspaceId, documentId) as MigratedItem | undefined;
  if (item === undefined) return;
  const rate = migratedRateOf(ctx, item);
  if (typeof rate !== 'string') return;
  ctx.store.db.prepare('UPDATE document SET migrated_fx_rate = ? WHERE workspace_id = ? AND id = ?').run(rate, ctx.workspaceId, documentId);
}

/** The rate that turns `foreign` into exactly `francs`, or null (no such amount, or none a rate can state). */
function rateGiving(foreign: number, francs: number): string | null {
  if (foreign <= 0 || francs <= 0) return null;
  const scaled = (BigInt(francs) * RATE_SCALE + BigInt(foreign) / 2n) / BigInt(foreign);
  const rate = formatRate(scaled);
  return parseRate(rate) !== null && convertMinor(foreign, scaled) === francs ? rate : null;
}

interface ImportAnswer {
  readonly side?: string;
  readonly imported?: readonly { readonly documentId?: string; readonly openBaseMinor?: number }[];
  readonly control?: { readonly status?: string; readonly migratedOpenMinor?: number };
}

/**
 * The francs of each item as its import answered them, and whether 1100 proved them. The answer is held for a retry of the
 * call, in no backup.
 *
 * An answer whose open items agreed with 1100 proves its own. Where a list came over in several calls only the last one can
 * agree, because 1100 holds the whole opening from the start: it proves the calls before it too, if the francs of all of
 * them add up to what it compared.
 */
function importedFrancs(db: Database, workspaceId: string): Map<string, { minor: number; tied: boolean }> {
  const francs = new Map<string, { minor: number; tied: boolean }>();
  const answers = db
    .prepare(
      `SELECT result_json FROM idempotency WHERE workspace_id = ? AND (verb = 'import_open_items' OR verb LIKE '%>import_open_items')
        ORDER BY created_at, rowid`,
    )
    .pluck()
    .all(workspaceId) as string[];
  let sum = 0;
  for (const text of answers) {
    const answer = JSON.parse(text) as ImportAnswer;
    if (answer.side !== 'ar') continue;
    const passed = answer.control?.status === 'passed';
    for (const item of answer.imported ?? []) {
      if (item.documentId === undefined || typeof item.openBaseMinor !== 'number') continue;
      francs.set(item.documentId, { minor: item.openBaseMinor, tied: passed });
      sum += item.openBaseMinor;
    }
    if (passed && answer.control?.migratedOpenMinor === sum) for (const item of francs.values()) item.tied = true;
  }
  return francs;
}

/**
 * Generation 53, once per item of every company, by the best record of its francs (US-G21.9): its import's answer, where
 * the open items agreed with 1100 there; else the rate it is valued at now, by the rule of that time; else the answer all
 * the same; else nothing. A payment made before is no such record: a Rappen of rounding in a small one is francs in the rest.
 */
export function establishMigratedRates(db: Database): void {
  const items = db
    .prepare(
      `SELECT d.workspace_id, d.id, d.currency, d.issue_date, d.total_minor FROM document d JOIN workspace w ON w.id = d.workspace_id
        WHERE d.origin = 'migrated' AND d.migrated_fx_rate IS NULL AND d.currency <> w.base_currency AND d.issue_date IS NOT NULL`,
    )
    .all() as (MigratedItem & { workspace_id: string; total_minor: number })[];
  const answered = new Map<string, ReturnType<typeof importedFrancs>>();
  const keep = db.prepare('UPDATE document SET migrated_fx_rate = ? WHERE workspace_id = ? AND id = ?');
  for (const item of items) {
    const workspaceId = item.workspace_id;
    if (!answered.has(workspaceId)) answered.set(workspaceId, importedFrancs(db, workspaceId));
    const francs = answered.get(workspaceId)?.get(item.id);
    const imported = francs === undefined ? null : rateGiving(item.total_minor, francs.minor);
    // A step runs before there is a caller. The reading asks its context for the company and the file, nothing else.
    const found = migratedRateOf({ workspaceId, store: { db } } as unknown as WorkspaceContext, item);
    const valued = typeof found === 'string' ? found : null;
    const scaled = valued === null ? null : parseRate(valued);
    // The rate on file that gives the very same francs is the one that was used, to its last digit.
    const same = scaled !== null && convertMinor(item.total_minor, scaled) === francs?.minor;
    const rate = francs?.tied === true && !same ? (imported ?? valued) : (valued ?? imported);
    if (rate !== null) keep.run(rate, workspaceId, item.id);
  }
}
