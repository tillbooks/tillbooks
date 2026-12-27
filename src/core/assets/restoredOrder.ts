/**
 * THE ORDER OF THE REGISTER IN A COMPANY THAT AN OLDER RELEASE RESTORED (H02, first part of the step to generation 57).
 *
 * The place of an `asset_transaction` row is its `rowid`, and everything that asks what came first on an asset reads that: a
 * supplier refund, a split, an undo, the reports. Up to beta 11 a restore wrote the rows of a company sorted by their type
 * (the copy took them from an index, without an order), so in the restored company every acquisition stands before every
 * depreciation, and an opening or an extra depreciation after them. Later releases copy in the order of the rows and would
 * carry that on for good, so it is put right once, here (`docs/planning/design/asset-refund-paper.md`, Part 2d).
 *
 * The order is read from the audit log and from no clock: every register row is recorded there when it is written, and a
 * restore has always carried the log in its own order (it has to, for the chain of hashes). Only the places change, among the
 * rows a restore brought in: no column of any row, and no row written since.
 */
import type { Database } from 'better-sqlite3';
import { ASSET_TRANSACTION_NO_UPDATE_SQL } from './transactionSchema.js';

interface PlacedRow {
  place: number;
  entry: string;
  /** Where the audit log records that the row was written. Null: it does not. */
  written: number | null;
}

/** The place in the audit log of the newest restore of a company, by any release that can restore. Null: it was never restored. */
function restoredAt(db: Database, workspaceId: string): number | null {
  const row = db
    .prepare(`SELECT MAX(rowid) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'import' AND entity_id LIKE '{"restoredFrom":%'`)
    .get(workspaceId) as { n: number | null };
  return row.n;
}

/**
 * The register rows of a company with the place the audit log gives each: where its posting is recorded, and for a row that
 * takes another one back, where that undo is recorded on the row it takes back.
 */
function placedRows(db: Database, workspaceId: string): PlacedRow[] {
  // The log is read once: a search per register row would walk the company's whole log each time.
  const posted = new Map<string, number>();
  const undone = new Map<string, number>();
  const log = db
    .prepare(`SELECT rowid AS n, entity_id AS id, action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'asset_transaction' AND action IN ('post', 'reverse') ORDER BY rowid`)
    .all(workspaceId) as { n: number; id: string; action: string }[];
  for (const { n, id, action } of log) {
    const first = action === 'post' ? posted : undone;
    if (!first.has(id)) first.set(id, n);
  }
  const rows = db
    .prepare('SELECT rowid AS place, id, journal_entry_id AS entry, source_document_type AS of, source_document_id AS target FROM asset_transaction WHERE workspace_id = ? ORDER BY rowid')
    .all(workspaceId) as { place: number; id: string; entry: string; of: string | null; target: string | null }[];
  const placed = rows.map((row) => ({ place: row.place, entry: row.entry, written: posted.get(row.id) ?? (row.of === 'asset_transaction' && row.target !== null ? undone.get(row.target) : undefined) ?? null }));
  // The undo of a split writes a second row, for the part, into the same entry and records the undo once.
  const byEntry = new Map<string, number>();
  for (const row of placed) if (row.written !== null && !byEntry.has(row.entry)) byEntry.set(row.entry, row.written);
  return placed.map((row) => ({ ...row, written: row.written ?? byEntry.get(row.entry) ?? null }));
}

/** Puts the rows of every restored company back into the order they were written in. A company in order is not touched. */
export function orderRestoredRegisters(db: Database): void {
  const moves: { from: number; to: number }[] = [];
  for (const { id } of db.prepare('SELECT DISTINCT workspace_id AS id FROM asset_transaction').all() as { id: string }[]) {
    const restore = restoredAt(db, id);
    if (restore === null) continue;
    // What the restore brought in was recorded before it. A row the log does not record keeps its place.
    const rows = placedRows(db, id).filter((row) => row.written !== null && row.written < restore);
    const ordered = [...rows].sort((a, b) => (a.written as number) - (b.written as number) || a.place - b.place);
    rows.forEach((row, i) => {
      const moved = ordered[i] as PlacedRow;
      if (moved.place !== row.place) moves.push({ from: moved.place, to: row.place });
    });
  }
  if (moves.length === 0) return;
  // The table refuses every update. Its guard is taken off for the places alone and put back.
  db.exec('DROP TRIGGER IF EXISTS asset_transaction_no_update');
  const place = db.prepare('UPDATE asset_transaction SET rowid = ? WHERE rowid = ?');
  for (const { from } of moves) place.run(-from, from);
  for (const { from, to } of moves) place.run(to, -from);
  db.exec(ASSET_TRANSACTION_NO_UPDATE_SQL);
}
