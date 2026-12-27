/**
 * M-S5: two people claim the same dinner. Whoever approves is asked, the claimant never learns what a colleague
 * claimed, and nothing is refused (`spesen.duplicate_check`). Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClaim, upsertLine, submitClaim, approveClaim, getClaim, rejectClaim } from '../../dist/core/hr/index.js';
import { makeContext } from '../../dist/core/context.js';
import { ok, err } from '../../dist/core/result.js';
import { setup, addEmployee } from './support.mjs';

let n = 0;
const key = () => `k${(n += 1)}`;
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const asPerson = (t, actor, caps = ['spesen.submit']) =>
  makeContext(t.store, { workspaceId: t.workspaceId, actor, clock: t.ctx.clock, ids: t.ctx.ids, capabilities: { assert: (c) => (caps.includes(c) ? ok({}) : err('permission_denied', { capability: c })) } });
const CODE = 'claimed_by_another';

function book(t = setup()) {
  const a = addEmployee(t.ctx, { firstName: 'Nora', lastName: 'Keller', name: 'Nora Keller', actorRef: 'nora' }, 'a').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Timo', lastName: 'Wyss', name: 'Timo Wyss', actorRef: 'timo' }, 'b').employeeId;
  const claim = (who, employeeId, line) => {
    const ctx = asPerson(t, who);
    const { claimId } = must(createClaim(ctx, { employeeId, title: 'Juni', idempotencyKey: key() }));
    const written = must(upsertLine(ctx, { claimId, line: { expenseDate: '2026-06-11', category: 'meals', amountMinor: 4600, taxCode: null, merchant: 'Gasthaus Sternen', ...line }, idempotencyKey: key() }));
    must(submitClaim(ctx, { claimId, idempotencyKey: key() }));
    return { claimId, lineId: written.lineId, warnings: written.warnings };
  };
  const seen = (claimId) => must(approveClaim(t.ctx, { claimId, idempotencyKey: key() })).preview.warnings.filter((w) => w.code === CODE);
  return { t, a, b, claim, seen };
}

test('whoever approves sees the same expense on another person’s claim, on both sides, and may still approve', () => {
  const { t, a, b, claim, seen } = book();
  const one = claim('nora', a, {});
  const two = claim('timo', b, { merchant: ' gasthaus  STERNEN ' });
  assert.deepEqual(seen(two.claimId), [{ lineId: two.lineId, code: CODE, otherClaimId: one.claimId, otherEmployeeName: 'Nora Keller' }]);
  assert.deepEqual(seen(one.claimId), [{ lineId: one.lineId, code: CODE, otherClaimId: two.claimId, otherEmployeeName: 'Timo Wyss' }]);
  must(approveClaim(t.ctx, { claimId: one.claimId, confirm: true, idempotencyKey: key() }));
  assert.equal(seen(two.claimId).length, 1, 'an approved one still counts');
});

test('the claimant is told nothing, not on writing and not on reading', () => {
  const { t, a, b, claim } = book();
  claim('nora', a, {});
  const two = claim('timo', b, {});
  assert.deepEqual(two.warnings, []);
  const read = must(getClaim(asPerson(t, 'timo'), { claimId: two.claimId }));
  assert.deepEqual(read.warnings, []);
  assert.doesNotMatch(JSON.stringify(read), /Nora|claimed_by_another/);
});

test('another day, amount, merchant, a missing merchant, a rejected claim or the setting off: no question', () => {
  for (const line of [{ expenseDate: '2026-06-12' }, { amountMinor: 4605 }, { merchant: 'Krone' }, { merchant: undefined }]) {
    const { a, b, claim, seen } = book();
    claim('nora', a, {});
    assert.deepEqual(seen(claim('timo', b, line).claimId), [], JSON.stringify(line));
  }
  const { t, a, b, claim, seen } = book();
  const one = claim('nora', a, {});
  const two = claim('timo', b, {});
  t.store.db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(t.workspaceId, 'spesen.duplicate_check', '"off"', '2026-06-01T00:00:00Z', 'test');
  assert.deepEqual(seen(two.claimId), []);
  t.store.db.prepare("DELETE FROM workspace_setting WHERE key = 'spesen.duplicate_check'").run();
  must(rejectClaim(t.ctx, { claimId: one.claimId, reason: 'doppelt', idempotencyKey: key() }));
  assert.deepEqual(seen(two.claimId), []);
});

test('a claim of another company never raises the question', () => {
  const { t, a, claim, seen } = book();
  const mine = claim('nora', a, {});
  // The same expense in a second book of the same store. Its rows name the first book's person id nowhere.
  const db = t.store.db;
  const other = 'ws-other';
  db.pragma?.('foreign_keys = OFF');
  db.exec('PRAGMA foreign_keys = OFF');
  for (const [table, id, extra] of [['employee', a, {}], ['expense_claim', mine.claimId, { employee_id: 'x-employee' }], ['expense_line', mine.lineId, { claim_id: `x-${mine.claimId}` }]]) {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    const copy = { ...row, id: table === 'employee' ? 'x-employee' : `x-${id}`, workspace_id: other, ...extra };
    const cols = Object.keys(copy);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => copy[c]));
  }
  assert.deepEqual(seen(mine.claimId), []);
});
