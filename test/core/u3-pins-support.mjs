/**
 * The settings a data migration is ALLOWED to write into a live book: the U3 pins (G23, D230; the
 * generations of `SETTING_DEFAULT_CHANGES`, D232's 21 and 22 first). Every workspace that exists when the
 * book migrates keeps the default it ran on as an explicit `system` row plus one history row. Anything
 * else in the two settings tables is a setting a migration invented, which the migration suites refuse.
 *
 * Exact, not a count: the rows are derived from the ledger and the book's own workspaces and compared
 * value for value, so a pin with the wrong value, seat or capability goes red as surely as a stray row.
 */

import assert from 'node:assert/strict';

import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';

/** The U3 changes a book at `fromGeneration` pins on its way to this build: one per key, a default that moved twice at its first value. */
export function u3ChangesAbove(fromGeneration) {
  return SETTING_DEFAULT_CHANGES.filter((c) => c.generation > fromGeneration && settingDef(c.key)?.askFirst !== true).filter((c, i, all) => all.findIndex((x) => x.key === c.key) === i);
}

/** How many setting rows (and history rows) the U3 pins add to `db`'s workspaces. */
export function u3PinCount(db, fromGeneration) {
  const workspaces = db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
  return workspaces * u3ChangesAbove(fromGeneration).length;
}

/** Assert that the settings tables hold exactly the U3 pins of a book upgraded from `fromGeneration`. */
export function assertOnlyU3Pins(db, fromGeneration, what = 'upgraded book') {
  const workspaces = db.prepare('SELECT id FROM workspace ORDER BY id').all().map((r) => r.id);
  const changes = u3ChangesAbove(fromGeneration);
  const order = (a, b) => (a.workspace_id === b.workspace_id ? a.key.localeCompare(b.key) : a.workspace_id.localeCompare(b.workspace_id));
  const expected = workspaces.flatMap((ws) => changes.map((c) => ({ workspace_id: ws, key: c.key, from: JSON.stringify(c.from) }))).sort(order);

  const settings = db.prepare('SELECT workspace_id, key, value_json, updated_by FROM workspace_setting').all().sort(order);
  assert.deepEqual(
    settings,
    expected.map((e) => ({ workspace_id: e.workspace_id, key: e.key, value_json: e.from, updated_by: 'system' })),
    `${what}: the only settings are the U3 pins of the defaults that moved; no other setting is invented`,
  );
  const history = db
    .prepare('SELECT workspace_id, key, kind, old_value_json, new_value_json, actor, seat, capability FROM workspace_setting_change')
    .all()
    .sort(order);
  assert.deepEqual(
    history,
    expected.map((e) => ({
      workspace_id: e.workspace_id,
      key: e.key,
      kind: 'set',
      old_value_json: null,
      new_value_json: e.from,
      actor: 'system',
      seat: 'system',
      capability: 'migration',
    })),
    `${what}: each U3 pin carries exactly one history row, written by the migration`,
  );
}
