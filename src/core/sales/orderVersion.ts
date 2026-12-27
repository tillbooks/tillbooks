/**
 * D03 US-D03.51: what an order says right now, as one short word. A page or an agent reads it with the order and sends it
 * back with its change (`sales_order_update.expectedVersion`); when somebody else changed the order in between, the two
 * differ and the change is refused `order_changed` instead of taking the other one back without a word.
 *
 * Derived from the rows, never stored, so no writer can forget to raise it. Left out is what moves without anybody
 * changing the order: the backlog (another order takes the goods) and the paper filed or mailed last; and the account a line was
 * written with (V7), which no answer shows.
 */

import { createHash } from 'node:crypto';

const ORDER_LEFT_OUT: ReadonlySet<string> = new Set(['confirmation_file_id', 'confirmation_hash', 'confirmation_sent_at', 'confirmation_sent_to']);
const LINE_LEFT_OUT: ReadonlySet<string> = new Set(['backorder_qty', 'written_account_id']);

const kept = (row: object, leftOut: ReadonlySet<string>) => Object.entries(row).filter(([k]) => !leftOut.has(k)).sort(([a], [b]) => (a < b ? -1 : 1));

export function orderVersion(order: object, lines: readonly object[]): string {
  const said = JSON.stringify([kept(order, ORDER_LEFT_OUT), lines.map((l) => kept(l, LINE_LEFT_OUT))]);
  return createHash('sha256').update(said).digest('hex').slice(0, 16);
}
