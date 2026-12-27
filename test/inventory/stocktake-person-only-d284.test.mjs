/**
 * D284 dec-6 (owner, 17.12.2026): a stocktake line approval and a migration step approval are a person's act.
 * Before the fix the agent seat (a governed seat) approved both. Each refusal writes nothing, and a person still
 * approves. Fixtures come from the conformance SCENARIOS (synthetic by construction).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

const tables = ['cycle_count_line', 'migration_step', 'migration_approval', 'audit_log'];

function snapshot(db) {
  const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  return JSON.stringify(tables.filter((t) => have.has(t)).map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
}

for (const verb of ['inventory_stocktake_approve_lines', 'migration_record_approval']) {
  test(`${verb}: the agent seat is refused person_only and writes nothing; a person approves`, () => {
    const fx = fixture();
    try {
      const input = SCENARIOS[verb](fx);
      assert.equal(fx.deps.actor, 'studio', 'the scenario approves as a person');
      const before = snapshot(fx.deps.store.db);
      const refused = getAction(verb).run({ ...fx.deps, actor: 'agent' }, { ...input, idempotencyKey: `${input.idempotencyKey}-agent` });
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.error, 'person_only', JSON.stringify(refused));
      assert.equal(snapshot(fx.deps.store.db), before, 'the refusal wrote nothing');
      const done = getAction(verb).run(fx.deps, input);
      assert.equal(done.ok, true, JSON.stringify(done));
    } finally {
      fx.deps.store.close();
    }
  });
}

// --- critic on the governance fix: the commit itself, not only the approval step -------------------------------

const asAgent = (fx) => ({ ...fx.deps, actor: 'agent' });
const movements = (fx) => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ?').get(fx.workspaceId)?.n;

/** A J04 session the agent opened with tolerances so wide no line needs review, counted with a difference. */
function wideSession(fx, key) {
  const input = SCENARIOS.inventory_stocktake_create(fx);
  const s = getAction('inventory_stocktake_create').run(asAgent(fx), { ...input, varianceQtyThreshold: 1000000, variancePctThreshold: 1000000, idempotencyKey: `${key}-sess` });
  assert.equal(s.ok, true, JSON.stringify(s));
  const line = fx.deps.store.db.prepare('SELECT id, item_id, location_id, book_qty FROM cycle_count_line WHERE session_id = ?').get(s.session.id);
  const c = getAction('inventory_stocktake_count').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId: s.session.id, lines: [{ itemId: line.item_id, locationId: line.location_id, countedQty: line.book_qty + 50 }], idempotencyKey: `${key}-cnt` });
  assert.equal(c.ok, true, JSON.stringify(c));
  return { sessionId: s.session.id, lineId: line.id };
}

test('inventory_stocktake_commit: wide agent tolerances book nothing without a person; after a person approves, the agent commits', () => {
  const fx = fixture();
  try {
    const { sessionId, lineId } = wideSession(fx, 'wide');
    const before = movements(fx);
    const refused = getAction('inventory_stocktake_commit').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, idempotencyKey: 'wide-cm' });
    assert.equal(refused.error, 'person_only', JSON.stringify(refused));
    assert.deepEqual(refused.lineIds, [lineId]);
    assert.equal(movements(fx), before, 'the refusal booked nothing');
    const approved = getAction('inventory_stocktake_approve_lines').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, sessionId, lineIds: [lineId], idempotencyKey: 'wide-apr' });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const done = getAction('inventory_stocktake_commit').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, idempotencyKey: 'wide-cm2' });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(movements(fx), before + 1, 'one difference, one movement');
  } finally {
    fx.deps.store.close();
  }
});

test('inventory_stocktake_commit: a person commits a counted difference within tolerance as before', () => {
  const fx = fixture();
  try {
    const { sessionId } = wideSession(fx, 'pers');
    const done = getAction('inventory_stocktake_commit').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, sessionId, idempotencyKey: 'pers-cm' });
    assert.equal(done.ok, true, JSON.stringify(done));
  } finally {
    fx.deps.store.close();
  }
});

test('stock_stocktake_commit (no approval step): the agent is refused a count with a difference, writes nothing; a person commits it', () => {
  const fx = fixture();
  try {
    const input = SCENARIOS.stock_stocktake_commit(fx);
    const db = fx.deps.store.db;
    const snap = () => JSON.stringify([db.prepare('SELECT * FROM stock_movement ORDER BY rowid').all(), db.prepare('SELECT status FROM stocktake_session').all()]);
    const before = snap();
    const refused = getAction('stock_stocktake_commit').run(asAgent(fx), { ...input, idempotencyKey: 'stk-agent' });
    assert.equal(refused.error, 'person_only', JSON.stringify(refused));
    assert.equal(snap(), before, 'the refusal wrote nothing');
    const done = getAction('stock_stocktake_commit').run({ ...fx.deps, actor: 'studio' }, input);
    assert.equal(done.ok, true, JSON.stringify(done));
  } finally {
    fx.deps.store.close();
  }
});

test('stock_stocktake_commit: a count that matches the book stays the agent\'s to commit', () => {
  const fx = fixture();
  try {
    const input = SCENARIOS.stock_stocktake_commit(fx);
    const line = fx.deps.store.db.prepare('SELECT item_id, location_id, book_qty FROM stocktake_line WHERE session_id = ?').get(input.sessionId);
    const counted = getAction('stock_stocktake_count').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId: input.sessionId, itemId: line.item_id, locationId: line.location_id, countedQty: line.book_qty });
    assert.equal(counted.ok, true, JSON.stringify(counted));
    const done = getAction('stock_stocktake_commit').run(asAgent(fx), input);
    assert.equal(done.ok, true, JSON.stringify(done));
  } finally {
    fx.deps.store.close();
  }
});

// --- critic round 2: the approval binds the quantity a person saw ------------------------------------------------

test('inventory_stocktake_commit: a count changed after the person approved needs a new approval (count again, or recount)', () => {
  for (const variant of ['count_again', 'recount']) {
    const fx = fixture();
    try {
      const { sessionId, lineId } = wideSession(fx, `rc-${variant}`);
      const line = fx.deps.store.db.prepare('SELECT item_id, location_id, book_qty FROM cycle_count_line WHERE id = ?').get(lineId);
      const approved = getAction('inventory_stocktake_approve_lines').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, sessionId, lineIds: [lineId], idempotencyKey: `rc-${variant}-apr` });
      assert.equal(approved.ok, true, JSON.stringify(approved));
      if (variant === 'recount') {
        const back = getAction('inventory_stocktake_request_recount').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, lineIds: [lineId], reason: 'nochmals', idempotencyKey: `rc-${variant}-back` });
        assert.equal(back.ok, true, JSON.stringify(back));
      }
      const recount = getAction('inventory_stocktake_count').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, lines: [{ itemId: line.item_id, locationId: line.location_id, countedQty: 0 }], idempotencyKey: `rc-${variant}-cnt2` });
      assert.equal(recount.ok, true, JSON.stringify(recount));
      const before = movements(fx);
      const refused = getAction('inventory_stocktake_commit').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, idempotencyKey: `rc-${variant}-cm` });
      assert.equal(refused.error, 'person_only', `${variant}: ${JSON.stringify(refused)}`);
      assert.equal(movements(fx), before, `${variant}: nothing booked`);
    } finally {
      fx.deps.store.close();
    }
  }
});

// --- critic round 3 (LOW): a line approved before the upgrade carries no stamp; a person re-approves it -----------

test('inventory_stocktake_approve_lines: a line approved before the upgrade (no approved_qty) is stamped by a person\'s re-approval, then the agent commits', () => {
  const fx = fixture();
  try {
    const { sessionId, lineId } = wideSession(fx, 'pre');
    must(getAction('inventory_stocktake_approve_lines').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, sessionId, lineIds: [lineId], idempotencyKey: 'pre-apr' }), 'first approval');
    // As a line approved before the D284 columns existed reads: approved, no stamp.
    fx.deps.store.db.prepare('UPDATE cycle_count_line SET approved_qty = NULL, approved_by = NULL WHERE id = ?').run(lineId);
    const refused = getAction('inventory_stocktake_commit').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, idempotencyKey: 'pre-cm' });
    assert.equal(refused.error, 'person_only', JSON.stringify(refused));
    must(getAction('inventory_stocktake_approve_lines').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, sessionId, lineIds: [lineId], idempotencyKey: 'pre-apr2' }), 're-approval');
    const stamp = fx.deps.store.db.prepare('SELECT counted_qty, approved_qty, approved_by FROM cycle_count_line WHERE id = ?').get(lineId);
    assert.equal(stamp.approved_qty, stamp.counted_qty, 'the re-approval stamps the counted quantity');
    assert.equal(stamp.approved_by, 'studio');
    const done = getAction('inventory_stocktake_commit').run(asAgent(fx), { workspaceId: fx.workspaceId, sessionId, idempotencyKey: 'pre-cm2' });
    assert.equal(done.ok, true, JSON.stringify(done));
  } finally {
    fx.deps.store.close();
  }
});

function must(res, label) {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  return res;
}
