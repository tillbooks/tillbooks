// Shared book for the lot defect probes (invented data only: Atelier Feldmann GmbH, Kräutersalbe).
// The verbs are reached through the action registry, as an agent reaches them.
import { book, stockItem, confirmedOrder, lineRows } from '../sales/so-w0-support.mjs';

export { confirmedOrder, lineRows };

/** A book with one item followed by lot at one place. Today is 16.07.2026. */
export function lotBook(name = 'Kräutersalbe') {
  const w = book();
  const s = stockItem(w, 0, name);
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  return { w, ...s };
}

export const receive = (w, s, lotId, units, day = '2026-03-01') =>
  w.must('inventory_move', { itemId: s.itemId, locationId: s.locationId, lotId, qty: units, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: day, idempotencyKey: w.key('recv') });

/** Every text cell of every table of the book that contains `needle`: [table, column]. */
export function whereStored(w, needle) {
  const hits = [];
  const tables = w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  for (const table of tables) {
    let rows;
    try {
      rows = w.store.db.prepare(`SELECT * FROM "${table}"`).all();
    } catch {
      continue;
    }
    for (const row of rows) for (const [column, value] of Object.entries(row)) if (typeof value === 'string' && value.includes(needle)) hits.push(`${table}.${column}`);
  }
  return [...new Set(hits)];
}

export const say = (t, label, value) => t.diagnostic(`ACTUAL ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
