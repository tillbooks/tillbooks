// @ts-check
/**
 * D334 point 11 (J06 §10): a new calculation takes the place of the draft the same page made before it, so a person who
 * calculates twice does not leave a draft that holds the year. Only that one draft, and both acts are one. Every company
 * and figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book as openBook } from '../support/year-end-book.mjs';

/** The answers are read by name, so a book is untyped here. @typedef {any} Book */
const book = /** @type {(options: any) => Book} */ (openBook);
const CUT = '2026-12-31';

/** @param {any} [more] @returns {Book} */
function world(more = {}) {
  const b = book({ at: '2027-01-10', ...more });
  const itemId = b.must('create_item', { name: 'Schraube', defaultUnitPriceMinor: 1000, trackStock: true }).item.id;
  const locationId = b.must('inventory_ensure_default_location').location.id;
  b.must('inventory_move', { itemId, locationId, qty: 12, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: '2026-12-02' });
  const calc = (/** @type {any} */ input = {}) => b.must('inventory_valuation_create', { asOf: CUT, ...input });
  const status = (/** @type {string} */ id) => b.db.prepare('SELECT status FROM inventory_valuation_run WHERE id = ?').get(id).status;
  const drafts = () => b.db.prepare("SELECT id FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'draft' ORDER BY rowid").all(b.workspaceId).map((/** @type {any} */ r) => r.id);
  const discards = () => b.db.prepare("SELECT entity_id AS id, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'inventory_valuation_run' AND action = 'discard' ORDER BY rowid").all(b.workspaceId).map((/** @type {any} */ r) => ({ ...r }));
  /** The same book, through the transport another seat uses. */
  const as = (/** @type {string} */ actor, /** @type {string} */ verb, /** @type {any} */ input) => handleRest(verb, { workspaceId: b.workspaceId, ...input }, { ...b.deps, actor }).body;
  return { ...b, itemId, locationId, calc, status, drafts, discards, as };
}

test('a second calculation drops the draft it names, as an ordinary discard, and books nothing', () => {
  const b = world();
  const before = b.journal();
  const first = b.calc();
  assert.equal(first.replaced, undefined, 'nothing named, nothing said');
  const second = b.calc({ replacesRunId: first.run.id, netRealisableValues: { [b.itemId]: 1200 }, writeDownReason: 'beschädigt' });
  assert.deepEqual(second.replaced, { runId: first.run.id, discarded: true, reason: null });
  assert.deepEqual(b.drafts(), [second.run.id]);
  assert.deepEqual(b.discards(), [{ id: first.run.id, actor: 'studio' }]);
  const gone = b.must('inventory_valuation_get', { runId: first.run.id });
  assert.deepEqual([gone.run.status, gone.run.discardedBy, gone.run.discardReason, gone.lines.length], ['discarded', 'studio', null, first.lines.length]);
  assert.equal(b.journal(), before);
  // Exactly what the verb of the same name writes.
  const twin = world();
  const other = twin.calc().run;
  twin.must('inventory_valuation_discard', { runId: other.id });
  const row = (/** @type {Book} */ w, /** @type {string} */ id) => {
    const { status, discarded_at, discarded_by, discard_reason } = w.db.prepare('SELECT * FROM inventory_valuation_run WHERE id = ?').get(id);
    return { status, discarded_at, discarded_by, discard_reason };
  };
  assert.deepEqual(row(b, first.run.id), row(twin, other.id));
  assert.equal(b.must('inventory_valuation_post', { runId: second.run.id }).run.deltaRappen, 14_400);
});

test('a draft nobody named stays, even of the same person and day', () => {
  const b = world();
  const beside = b.calc().run.id;
  const first = b.calc().run.id;
  const second = b.calc({ replacesRunId: first }).run.id;
  assert.deepEqual(b.drafts(), [beside, second]);
});

test('the same key twice is one draft and one discard, and a repeat never drops a draft it kept', () => {
  const b = world();
  const first = b.calc().run.id;
  const input = { replacesRunId: first, idempotencyKey: 'neu-1' };
  const second = b.calc(input);
  const again = b.calc(input);
  assert.equal(again.run.id, second.run.id);
  assert.deepEqual(again.replaced, second.replaced);
  assert.deepEqual([b.drafts(), b.discards().length], [[second.run.id], 1]);

  b.must('settings_set', { key: 'inventory.recalculated_draft', value: 'keep' });
  const kept = { replacesRunId: second.run.id, idempotencyKey: 'neu-2' };
  const third = b.calc(kept).run.id;
  b.must('settings_set', { key: 'inventory.recalculated_draft', value: 'replace' });
  assert.deepEqual(b.calc(kept).replaced, { runId: second.run.id, discarded: false, reason: 'repeat' });
  assert.deepEqual([b.drafts(), b.discards().length], [[second.run.id, third], 1]);
});

test('with «keep» every calculation stays as a draft of its own', () => {
  const b = world();
  b.must('settings_set', { key: 'inventory.recalculated_draft', value: 'keep' });
  const first = b.calc().run.id;
  const second = b.calc({ replacesRunId: first });
  assert.deepEqual(second.replaced, { runId: first, discarded: false, reason: 'setting' });
  assert.deepEqual([b.drafts(), b.discards()], [[first, second.run.id], []]);
});

test('a draft of another person, another day, an agent, or one a proposal names stays, and the new one is written', () => {
  const b = world();
  const stays = (/** @type {string} */ runId, /** @type {string} */ reason, /** @type {any} */ input = {}) => {
    const made = b.calc({ replacesRunId: runId, ...input });
    assert.deepEqual(made.replaced, { runId, discarded: false, reason }, reason);
    assert.equal(b.status(runId), 'draft', reason);
    assert.equal(made.run.status, 'draft', reason);
  };
  const otherDay = b.calc({ asOf: '2027-01-05' }).run.id;
  stays(otherDay, 'other_day');

  const byAgent = b.as('agent', 'inventory_valuation_create', { asOf: CUT, idempotencyKey: 'agent-1' });
  assert.equal(byAgent.ok, true, JSON.stringify(byAgent));
  stays(byAgent.run.id, 'agent');
  // An agent does not drop its own that way either: it says so with the discard.
  const itself = b.as('agent', 'inventory_valuation_create', { asOf: CUT, replacesRunId: byAgent.run.id, idempotencyKey: 'agent-2' });
  assert.deepEqual([itself.replaced.discarded, itself.replaced.reason, b.status(byAgent.run.id)], [false, 'agent', 'draft']);

  const byOther = b.calc().run.id;
  b.db.prepare("UPDATE inventory_valuation_run SET created_by = 'actor-zwei' WHERE id = ?").run(byOther);
  stays(byOther, 'other_person');

  const proposed = b.calc().run.id;
  const card = b.as('agent', 'inventory_valuation_post', { runId: proposed, idempotencyKey: 'agent-3' });
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ? AND status = 'pending'").get(b.workspaceId).n, 1, JSON.stringify(card).slice(0, 300));
  stays(proposed, 'waiting_for_approval');
  assert.deepEqual(b.discards(), []);
  // Decided against, the proposal holds the draft no longer.
  const { id } = b.db.prepare("SELECT id FROM agent_action WHERE workspace_id = ? AND status = 'pending'").get(b.workspaceId);
  b.must('reject_drafted_action', { actionId: id, reason: 'Muster' });
  assert.equal(b.calc({ replacesRunId: proposed }).replaced.discarded, true);
});

test('a posted, a dropped and an unknown run are left as they are', () => {
  const b = world();
  const posted = b.calc().run.id;
  b.must('inventory_valuation_post', { runId: posted });
  assert.deepEqual(b.calc({ replacesRunId: posted }).replaced, { runId: posted, discarded: false, reason: 'not_draft' });
  assert.equal(b.status(posted), 'posted');
  const dropped = b.calc().run.id;
  b.must('inventory_valuation_discard', { runId: dropped, reason: 'Muster' });
  assert.deepEqual(b.calc({ replacesRunId: dropped }).replaced, { runId: dropped, discarded: false, reason: 'not_draft' });
  assert.equal(b.discards().length, 1);
  assert.deepEqual(b.calc({ replacesRunId: 'nope' }).replaced, { runId: 'nope', discarded: false, reason: 'not_found' });
  for (const wrong of ['', 7, null, {}]) {
    const r = b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: wrong, idempotencyKey: `falsch-${String(wrong)}` });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'replacesRunId']);
  }
});

test('a refused calculation drops nothing', () => {
  const b = world();
  const first = b.calc().run.id;
  const refused = [
    b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: first, netRealisableValues: { nope: 1 }, idempotencyKey: 'x-1' }),
    b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: first, method: 'nope', idempotencyKey: 'x-2' }),
  ];
  b.must('settings_set', { key: 'valuation.writedown_reason_required', value: 'on' });
  refused.push(b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: first, netRealisableValues: { [b.itemId]: 1200 }, idempotencyKey: 'x-3' }));
  b.must('lock_period', { period: '2026-12', kind: 'soft' });
  refused.push(b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: first, idempotencyKey: 'x-4' }));
  assert.deepEqual(refused.map((r) => r.error), ['not_found', 'unknown_method', 'reason_required', 'period_locked']);
  assert.deepEqual([b.drafts(), b.discards()], [[first], []]);
});

test('the draft and the discard are one act: when the discard cannot be written, the new draft is not there either', () => {
  const b = world();
  const first = b.calc().run.id;
  b.db.exec("CREATE TRIGGER no_discard BEFORE UPDATE ON inventory_valuation_run WHEN NEW.status = 'discarded' BEGIN SELECT RAISE(ABORT, 'nein'); END");
  assert.equal(b.call('inventory_valuation_create', { asOf: CUT, replacesRunId: first, idempotencyKey: 'ganz' }).ok, false);
  assert.deepEqual([b.drafts(), b.discards()], [[first], []]);
  b.db.exec('DROP TRIGGER no_discard');
  assert.equal(b.calc({ replacesRunId: first, idempotencyKey: 'ganz' }).replaced.discarded, true);
});

test('§H-TENANT: a run of a company beside it is not found and stays; a card of the other company holds nothing here', () => {
  const b = world();
  const other = world({ beside: b });
  const theirs = other.calc().run.id;
  const mine = b.calc().run.id;
  assert.deepEqual(b.calc({ replacesRunId: theirs }).replaced, { runId: theirs, discarded: false, reason: 'not_found' });
  assert.deepEqual([other.drafts(), other.discards()], [[theirs], []]);
  other.as('agent', 'inventory_valuation_post', { runId: mine, idempotencyKey: 'fremd' });
  assert.equal(b.calc({ replacesRunId: mine }).replaced.discarded, true);
});

test('the year: two calculations in one drawer leave one draft in its way, and with that one booked the year closes', () => {
  const b = world();
  b.post('2026-02-01', '1020', '3200', 1000);
  b.goTo('2027-05-15');
  const first = b.calc().run.id;
  const second = b.calc({ replacesRunId: first }).run.id;
  const [kind] = b.call('close_year', { year: '2026' }).kinds;
  assert.deepEqual([kind.kind, kind.count], ['inventory_valuation_run', 1]);
  b.must('inventory_valuation_post', { runId: second });
  b.must('close_year', { year: '2026' });
});
