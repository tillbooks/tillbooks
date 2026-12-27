// @ts-nocheck
/**
 * An answer that drops something says so: travel on a billed hour (US-B01.29), approved hours nobody billed when a
 * project closes (US-B02.10). No amount changes. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { setProjectStatus } from '../../dist/core/projects/projects.js';
import { ok, err } from '../../dist/core/result.js';
import { w0World, approvedEntry, linesOf } from '../retainers/w0-support.mjs';

let n = 0;
const key = () => `k${(n += 1)}`;
const good = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
function book(tag) {
  const w = w0World({ tag });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  return w;
}
const travel = (w, id, minutes, km, cost) =>
  w.store.db.prepare('UPDATE time_entry SET travel_minutes = ?, travel_km = ?, travel_cost_minor = ? WHERE id = ?').run(minutes, km, cost, id);
const bill = (w, ids) => good(w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key() }));

test('travel on an hour is named in the preview and in the draft, and the sum stays the hours', () => {
  const w = book('tr');
  const plain = approvedEntry(w, 60);
  const far = approvedEntry(w, 90);
  travel(w, far, 35, 48, 3150);
  const preview = good(w.call('billing_unbilled_preview', {}));
  const entries = preview.groups.flatMap((c) => c.projects.flatMap((p) => p.phases.flatMap((ph) => ph.entries)));
  assert.deepEqual(entries.find((e) => e.id === far).travel, { minutes: 35, km: 48, costMinor: 3150 });
  assert.equal('travel' in entries.find((e) => e.id === plain), false);
  assert.deepEqual(preview.travelNotBilled, { minutes: 35, km: 48, costMinor: 3150, entryIds: [far] });
  const made = bill(w, [plain, far]);
  assert.deepEqual(made.warnings.filter((x) => x.code === 'travel_not_billed'), [{ code: 'travel_not_billed', minutes: 35, km: 48, costMinor: 3150, entryIds: [far] }]);
  assert.equal(made.totalRappen, preview.totalRappen);
  assert.equal(linesOf(w, made.invoiceId).length, 1);
  const again = good(w.call('billing_unbilled_preview', {}));
  assert.equal('travelNotBilled' in again, false);
});

test('without travel nothing is said, a cost alone is enough', () => {
  const w = book('tc');
  assert.equal((bill(w, [approvedEntry(w, 60)]).warnings ?? []).some((x) => x.code === 'travel_not_billed'), false);
  const e = approvedEntry(w, 60);
  travel(w, e, null, null, 900);
  assert.equal(bill(w, [e]).warnings.find((x) => x.code === 'travel_not_billed').costMinor, 900);
});

test('closing over approved hours passes and says what is still to bill; billed hours are not named', () => {
  const w = book('cl');
  const billed = approvedEntry(w, 60);
  const left = approvedEntry(w, 120);
  bill(w, [billed]);
  const projectId = w.store.db.prepare('SELECT project_id FROM time_entry WHERE id = ?').get(left).project_id;
  good(w.call('project_set_status', { projectId, status: 'active', idempotencyKey: key() }));
  const pile = good(w.call('billing_unbilled_preview', { projectId }));
  const k = key();
  const closed = good(w.call('project_set_status', { projectId, status: 'closed', idempotencyKey: k }));
  assert.equal(closed.project.status, 'closed');
  assert.deepEqual(closed.stillToBill, { entryCount: 1, minutes: 120, openExpenses: 0, totals: pile.totals });
  assert.deepEqual(good(w.call('project_set_status', { projectId, status: 'closed', idempotencyKey: k })).stillToBill, closed.stillToBill, 'the replay says it too');
  bill(w, [left]);
  good(w.call('project_reopen', { projectId, reason: 'Nachtrag', idempotencyKey: key() }));
  assert.equal('stillToBill' in good(w.call('project_set_status', { projectId, status: 'closed', idempotencyKey: key() })), false);
});

test('travel over hours of two currencies has no one cost', () => {
  const w = book('tw');
  const a = approvedEntry(w, 60);
  const b = approvedEntry(w, 60);
  travel(w, a, 10, null, 1000);
  travel(w, b, 10, null, 1000);
  w.store.db.prepare("UPDATE time_entry SET rate_currency = 'EUR' WHERE id = ?").run(b);
  const said = good(w.call('billing_unbilled_preview', {})).travelNotBilled;
  assert.deepEqual([said.minutes, said.costMinor], [20, null]);
});

test('a replay of the closing answers the totals only to who may see them', () => {
  const w = book('cr');
  const left = approvedEntry(w, 120);
  const projectId = w.store.db.prepare('SELECT project_id FROM time_entry WHERE id = ?').get(left).project_id;
  good(w.call('project_set_status', { projectId, status: 'active', idempotencyKey: key() }));
  const k = key();
  assert.ok(good(w.call('project_set_status', { projectId, status: 'closed', idempotencyKey: k })).stillToBill.totals);
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'lead', clock: { now: () => '2026-07-20T09:00:00.000Z' }, ids: sequenceIdGen(), capabilities: { assert: (c) => (c === 'billing.read' ? err('permission_denied', { capability: c }) : ok({})) } });
  const replay = good(setProjectStatus(ctx, { projectId, status: 'closed', idempotencyKey: k }));
  assert.deepEqual(replay.stillToBill, { entryCount: 1, minutes: 120, openExpenses: 0 });
});
