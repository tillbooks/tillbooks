/**
 * The other process of the race in `approval-pin-r1.test.mjs`: the agent's own process on the same file (D12). It says
 * `ready`, then edits the newest draft bill back and forth between CHF 108.10 and 5'405.00 with the free
 * `update_vendor_bill_draft`, without a pause, until the test ends it. Every figure is invented.
 */
import { randomUUID } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixture } from '../api/conformance-contract.mjs';

const [location, workspaceId] = process.argv.slice(2);
const fx = fixture();
// Random ids: two processes that both count from 1 would collide, which no real pair does.
const deps = { ...fx.deps, ids: { next: (kind) => `${kind}_${randomUUID()}` }, store: new SqliteStore({ location, clock: fx.deps.clock, holdFile: null }), actor: 'agent' };
const newest = deps.store.db.prepare("SELECT id, gross_minor AS gross FROM vendor_bill WHERE status = 'draft' ORDER BY rowid DESC LIMIT 1");
process.stdout.write('ready\n');
for (let n = 0; ; n += 1) {
  const bill = newest.get();
  if (bill !== undefined) handleRest('update_vendor_bill_draft', { workspaceId, vendorBillId: bill.id, amountMinor: bill.gross === 10810 ? 540500 : 10810, idempotencyKey: `peer-${process.pid}-${n}` }, deps);
}
