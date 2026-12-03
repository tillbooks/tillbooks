// @ts-nocheck
/**
 * D234 W2: the shared world of the W2 Serie suites. A book for Atelier Feldmann GmbH (synthetic), one customer,
 * a clock that moves, and a direct setting write (the money keys are human only, so the agent seat of the test
 * deps cannot set them through `settings_set`).
 */
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

export const call = (deps, name, input) => getAction(name).run(deps, input);

export function world(seed, { registered = false } = {}) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  assert.equal(call(deps, 'vat_seed_defaults', { workspaceId }).ok, true);
  if (registered) deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  const contact = call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: `${seed}-c` });
  assert.equal(contact.ok, true, JSON.stringify(contact));
  return { deps, workspaceId, contactId: contact.contact.id, seed };
}

/** The deps with the clock on `iso` (a day or an instant). */
export function on(w, iso) {
  return { ...w.deps, clock: fixedClock(iso.length === 10 ? `${iso}T09:00:00.000Z` : iso) };
}

export function setSetting(w, key, value) {
  w.deps.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), '2026-07-16T09:00:00.000Z', 'owner');
}

let serial = 0;
export function serie(w, extra = {}, deps = w.deps) {
  serial += 1;
  const res = call(deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
    interval: 'monthly',
    anchorDate: '2026-07-01',
    idempotencyKey: `${w.seed}-s-${serial}`,
    ...extra,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.schedule;
}

export const tick = (w, day, extra = {}) => {
  const res = call(on(w, day), 'run_due_recurring', { workspaceId: w.workspaceId, ...extra });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

export function runs(w, scheduleId) {
  return w.deps.store.db
    .prepare('SELECT period_key, outcome, error, document_id, note FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? ORDER BY period_key, rowid')
    .all(w.workspaceId, scheduleId);
}

export function settled(w, scheduleId) {
  return runs(w, scheduleId).filter((r) => ['drafted', 'issued', 'discarded', 'skipped'].includes(r.outcome));
}

export function linesOf(w, documentId) {
  return w.deps.store.db
    .prepare('SELECT description, unit_price_minor, supply_date, quantity_milli FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, documentId);
}

export function invoiceCount(w) {
  return w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.workspaceId).n;
}

export function scheduleRow(w, id) {
  return w.deps.store.db.prepare('SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
}
