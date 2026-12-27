// Ruling R-L44: the ONE test helper that creates the switch record's table `payroll_promotions` in a test book, from
// the constant `PAYROLL_PROMOTIONS_DDL` in `src/core/payroll/mode.ts`, and writes its rows. No engine code in L1
// creates the table (slice L12 does); a test that needs a switched book uses this helper and nothing else.
//
// SYNTHETIC BY CONSTRUCTION: ids and instants are invented.

import { PAYROLL_PROMOTIONS_DDL } from '../../dist/core/payroll/mode.js';

/** Create `payroll_promotions` in `db` (once) from the engine's own DDL. */
export function createPromotionsTable(db) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payroll_promotions'").get();
  if (exists === undefined) db.exec(PAYROLL_PROMOTIONS_DDL);
}

let seq = 0;

/** Write one switch record row (`to_inhouse` by default) for `workspaceId` at `createdAt`, creating the table first. */
export function recordPromotion(db, workspaceId, { direction = 'to_inhouse', createdAt = '2026-12-20T09:00:00.000Z', id } = {}) {
  createPromotionsTable(db);
  const rowId = id ?? `pp_test_${++seq}`;
  db.prepare('INSERT INTO payroll_promotions (id, workspace_id, direction, created_at) VALUES (?, ?, ?, ?)').run(rowId, workspaceId, direction, createdAt);
  return rowId;
}
