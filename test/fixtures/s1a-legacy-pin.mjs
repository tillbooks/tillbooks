// Verkauf S1a (D232, A11 US-A11.6 builder note): a shared test world whose suite is about something OTHER than the
// issue preflight behaves like an existing book. These are exactly the two rows the U3 migrations (generations 21
// and 22) write for every workspace that exists when a book is migrated: an invoice that cannot carry a payment
// part still issues (`allow`), and its reminder asks for today's account (`current`). A suite about the preflight
// itself creates its workspace without this pin and meets the new defaults (`refuse`, `none`).
//
// SYNTHETIC BY CONSTRUCTION: only setting rows, no data.

/** Pin today's issue behaviour on one workspace (the U3 rows). Idempotent. */
export function pinLegacyIssue(db, workspaceId) {
  const at = '2026-01-01T00:00:00.000Z';
  const upsert = db.prepare(
    `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'system')
     ON CONFLICT(workspace_id, key) DO NOTHING`,
  );
  upsert.run(workspaceId, 'invoices.issue_without_payment_part', '"allow"', at);
  upsert.run(workspaceId, 'dunning.frozen_null_account', '"current"', at);
  return workspaceId;
}

/**
 * Undo the pin on a workspace whose suite asserts what a FRESH workspace's settings are (the configuration
 * package and the settings registry suites): it starts with no explicit rows at all.
 */
export function unpinLegacyIssue(db, workspaceId) {
  db.prepare(
    "DELETE FROM workspace_setting WHERE workspace_id = ? AND updated_by = 'system' AND key IN ('invoices.issue_without_payment_part', 'dunning.frozen_null_account')",
  ).run(workspaceId);
  return workspaceId;
}
