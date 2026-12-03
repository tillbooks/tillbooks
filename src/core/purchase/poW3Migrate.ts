/**
 * D236 Einkauf, slice W3PO: the U3 pin for the coordinator to wire into the one generation 29 migration step
 * (`einkaufGeneration29`, `src/core/store/migrations.ts`). Raw `db`, no WorkspaceContext.
 */

import type Database from 'better-sqlite3';

import { pinForBuyingWorkspaces, WITH_ORDERS } from './poD236Migrate.js';

/**
 * `purchasing.bill_project_split` (ek-use-project): a new book drafts one bill per VAT code AND project (`split`);
 * every existing book WITH ORDERS keeps today's one bill per VAT code (`common`) as an explicit row. Idempotent (a workspace that
 * already holds a row is left alone). The other W3PO keys default to today's behaviour and need no pin.
 */
export function pinPoW3Defaults(db: Database.Database, at: string = new Date().toISOString()): number {
  return pinForBuyingWorkspaces(db, 'purchasing.bill_project_split', 'common', 'D236: an existing book keeps one bill per VAT code', WITH_ORDERS, at);
}
