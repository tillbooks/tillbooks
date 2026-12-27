/**
 * The change a DRAFT valuation run names (ui-audit stock-3): it is what a post would book now, worked out by the
 * arithmetic of the post, on the run and on the approval card, and a draft that is out of date promises nothing.
 *
 * MEASURED before the fix, by this file: `inventory_valuation_create` answered `deltaRappen: 0` and the post then
 * booked 18'000 Rappen; the card of an agent's proposal said CHF 0.00 for the same post.
 *
 * What must not move: the journal the post writes (asserted on rows) and the refusals. A waiting proposal is pinned to
 * that change (D309, critic S1): once it moved, the card says so and the approval books nothing. Every figure and name
 * is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

/** @typedef {any} Body */

const CUT = '2026-03-31';

function book() {
  const fx = fixture();
  const db = fx.deps.store.db;
  const as = (/** @type {string} */ actor, /** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) =>
    /** @type {Body} */ (handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body);
  // The person at the host, not a transport seat: an agent's call to a posting verb waits for approval.
  const S = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {Body} */ (getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input }));
  const A = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) => as('agent', verb, input);
  let n = 0;
  const key = () => `vdc-${(n += 1)}`;
  const ok = (/** @type {Body} */ r, what = 'call') => {
    assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const itemId = ok(S('create_item', { name: 'Schraube M8', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: key() })).item.id;
  const locationId = ok(S('inventory_ensure_default_location')).location.id;
  const receive = (/** @type {number} */ qty, /** @type {number} */ unitCostMinor, day = '2026-03-02') =>
    ok(S('inventory_move', { itemId, locationId, qty, movementType: 'receipt', unitCostMinor, effectiveDate: day, idempotencyKey: key() }), 'receipt');
  const draft = (asOf = CUT) => ok(S('inventory_valuation_create', { asOf, idempotencyKey: key() }), 'create').run;
  const get = (/** @type {string} */ runId) => ok(S('inventory_valuation_get', { runId }), 'get').run;
  const listed = (/** @type {string} */ runId) => ok(S('inventory_valuation_list'), 'list').items.find((/** @type {Body} */ r) => r.id === runId);
  const post = (/** @type {string} */ runId) => S('inventory_valuation_post', { runId, idempotencyKey: key() });
  /** The signed amount one entry put on the inventory account (1200). */
  const booked = (/** @type {string | null} */ entryId) =>
    entryId === null
      ? 0
      : db
          .prepare(
            `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net FROM journal_line l
               JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
              WHERE e.workspace_id = ? AND l.entry_id = ? AND a.number = '1200'`,
          )
          .get(fx.workspaceId, entryId).net;
  const rows = () => db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM journal_line) AS n').get().n;
  /** The card of a waiting (or closed) proposal, and its pin as stored. */
  const card = (/** @type {string} */ actionId, status = 'pending') =>
    ok(S('list_drafted_actions', { status }), 'list_drafted_actions').actions.find((/** @type {Body} */ a) => a.actionId === actionId);
  const propose = (/** @type {string} */ runId) => {
    const d = A('inventory_valuation_post', { runId, idempotencyKey: key() });
    assert.equal(d.drafted, true, JSON.stringify(d).slice(0, 500));
    return /** @type {string} */ (d.actionId);
  };
  const approve = (/** @type {string} */ actionId) => S('approve_drafted_action', { actionId });
  /** A manual entry that puts `amount` Rappen on the inventory account, outside every run. */
  const manual = (/** @type {number} */ amount, date = '2026-03-01') =>
    ok(
      S('post_entry', {
        date,
        source: 'manual',
        description: 'Korrektur Lager',
        lines: [
          { account: fx.accId('1200'), debit: amount },
          { account: fx.accId('2800'), credit: amount },
        ],
        idempotencyKey: key(),
      }),
      'manual entry',
    );
  return { manual, fx, db, S, ok, key, itemId, locationId, receive, draft, get, listed, post, booked, rows, card, propose, approve };
}

test('a draft names the change its post books, on create, get and list, and the post books exactly that', () => {
  const b = book();
  b.receive(12, 1500);
  const run = b.draft();
  assert.equal(run.status, 'draft');
  assert.equal(run.deltaRappen, 18000, 'the first run books the whole value');
  assert.equal(run.stale, false);
  assert.equal(b.get(run.id).deltaRappen, 18000);
  assert.equal(b.listed(run.id).deltaRappen, 18000);
  assert.equal(b.db.prepare('SELECT delta_rappen AS d FROM inventory_valuation_run WHERE id = ?').get(run.id).d, 0, 'the draft row stores no amount');

  const posted = b.ok(b.post(run.id), 'post').run;
  assert.equal(posted.deltaRappen, run.deltaRappen);
  assert.equal(b.booked(posted.journalEntryId), 18000);
  assert.equal('stale' in posted, false, 'a posted run is a record, never out of date');

  // The second run names only the increase.
  b.receive(10, 1200, '2026-04-10');
  const next = b.draft('2026-04-30');
  assert.equal(next.deltaRappen, 12000);
  assert.equal(b.booked(b.ok(b.post(next.id)).run.journalEntryId), 12000);
});

test('the change follows the books: another run posted or reversed while the draft waits', () => {
  const b = book();
  b.receive(12, 1500);
  const waiting = b.draft();
  const other = b.draft();
  b.ok(b.post(other.id), 'post the other');
  assert.equal(b.get(waiting.id).deltaRappen, 0, 'the other run booked it already');
  b.ok(b.S('inventory_valuation_reverse', { runId: other.id, idempotencyKey: b.key() }), 'reverse');
  assert.equal(b.get(waiting.id).deltaRappen, 18000, 'the reversal gave it back');
  assert.equal(b.booked(b.ok(b.post(waiting.id)).run.journalEntryId), 18000);
});

test('an opening balance on the account counts, and a change downwards has its sign', () => {
  const b = book();
  b.manual(20000, '2026-01-01');
  b.receive(12, 1500);
  const run = b.draft();
  assert.equal(run.deltaRappen, -2000);
  assert.equal(b.booked(b.ok(b.post(run.id)).run.journalEntryId), -2000);
});

test('a draft whose stock moved since names no amount, and the post refuses it', () => {
  const b = book();
  b.receive(12, 1500);
  const run = b.draft();
  b.receive(1, 900, '2026-03-20');
  const before = b.rows();
  for (const seen of [b.get(run.id), b.listed(run.id)]) {
    assert.equal(seen.deltaRappen, null);
    assert.equal(seen.stale, true);
  }
  assert.equal(b.post(run.id).error, 'stale_draft');
  assert.equal(b.rows(), before, 'nothing booked');
  // A movement after the cut-off leaves the draft alone.
  const fresh = b.draft();
  b.receive(5, 700, '2026-04-02');
  assert.equal(b.get(fresh.id).deltaRappen, 18900);
});

test('only posted entries count: a held entry on the account leaves the change alone', () => {
  const b = book();
  b.receive(12, 1500);
  const run = b.draft();
  const held = b.manual(5000).entryId;
  assert.equal(b.get(run.id).deltaRappen, 13000);
  // The same entry, not posted: a direct write, because no verb takes a posted entry back to a draft.
  b.db.exec('PRAGMA ignore_check_constraints = ON');
  for (const { name } of b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_entry'").all()) b.db.exec(`DROP TRIGGER "${name}"`);
  assert.equal(b.db.prepare("UPDATE journal_entry SET status = 'draft' WHERE workspace_id = ? AND id = ?").run(b.fx.workspaceId, held).changes, 1);
  assert.equal(b.get(run.id).deltaRappen, 18000);
});

test('§H-TENANT: a run posted in another company moves no draft here, before and after the first run of this one', () => {
  const b = book();
  const other = mintWorkspace(b.fx.deps, 'Andere AG', 'ws-andere').workspaceId;
  const T = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
    /** @type {Body} */ (getAction(verb).run({ ...b.fx.deps, actor: 'studio' }, { workspaceId: other, ...input }));
  const item = b.ok(T('create_item', { name: 'Mutter M8', defaultUnitPriceMinor: 10, trackStock: true, idempotencyKey: b.key() })).item.id;
  const loc = b.ok(T('inventory_ensure_default_location')).location.id;
  const theirRun = (/** @type {number} */ qty, /** @type {number} */ expected) => {
    b.ok(T('inventory_move', { itemId: item, locationId: loc, qty, movementType: 'receipt', unitCostMinor: 100, effectiveDate: '2026-03-02', idempotencyKey: b.key() }));
    const run = b.ok(T('inventory_valuation_create', { asOf: CUT, idempotencyKey: b.key() })).run;
    assert.equal(run.deltaRappen, expected);
    b.ok(T('inventory_valuation_post', { runId: run.id, idempotencyKey: b.key() }));
  };
  b.receive(12, 1500);
  const first = b.draft();
  theirRun(7, 700);
  assert.equal(b.get(first.id).deltaRappen, 18000);

  // This company's own last run is the baseline, and theirs, posted after it, is not (critic S2).
  b.ok(b.post(first.id));
  b.receive(2, 1500);
  const next = b.draft();
  const actionId = b.propose(next.id);
  theirRun(3, 300);
  assert.equal(b.get(next.id).deltaRappen, 3000);
  assert.equal(b.card(actionId).changedSinceProposal, false);
  assert.equal(b.booked(b.ok(b.approve(actionId)).result.run.journalEntryId), 3000);
});

test('S1: the approval books what the card showed, or nothing: a manual entry or another run changes the card', () => {
  /** @type {[string, (b: ReturnType<typeof book>) => void, number][]} */
  const causes = [
    ['a manual entry of 50.00 on the account', (b) => b.manual(5000), 13000],
    ['another run posted', (b) => b.ok(b.post(b.draft().id)), 0],
  ];
  for (const [what, cause, now] of causes) {
    const b = book();
    b.receive(12, 1500);
    const run = b.draft();
    const actionId = b.propose(run.id);
    assert.equal(b.card(actionId).figures.amountMinor, 18000);
    assert.equal(b.card(actionId).changedSinceProposal, false);
    cause(b);
    assert.equal(b.card(actionId).changedSinceProposal, true, what);
    assert.equal(b.card(actionId).figures.amountMinor, now, what);
    const before = b.rows();
    assert.equal(b.approve(actionId).error, 'vorschlag_stale', what);
    assert.equal(b.rows(), before, `${what}: nothing booked`);
    assert.equal(b.get(run.id).status, 'draft');
    // Proposed again, the card shows today's amount and the approval books it.
    const again = b.propose(run.id);
    assert.equal(b.card(again).figures.amountMinor, now);
    assert.equal(b.booked(b.ok(b.approve(again)).result.run.journalEntryId), now);
  }
});

test('S1: what is taken back in full, or lies after the cut-off, leaves the proposal as it was', () => {
  const b = book();
  b.receive(12, 1500);
  const actionId = b.propose(b.draft().id);
  const other = b.draft();
  b.ok(b.post(other.id));
  assert.equal(b.card(actionId).changedSinceProposal, true);
  b.ok(b.S('inventory_valuation_reverse', { runId: other.id, idempotencyKey: b.key() }));
  b.manual(700, '2026-04-02');
  assert.equal(b.card(actionId).changedSinceProposal, false);
  assert.equal(b.card(actionId).figures.amountMinor, 18000);
  const done = b.ok(b.approve(actionId), 'approve');
  assert.equal(b.booked(done.result.run.journalEntryId), 18000);
  assert.equal(b.card(actionId, 'executed').figures.amountMinor, 18000, 'and afterwards what it booked');
});

test('S1: after the first run an entry by hand is asked about, so the card names no amount until it is reversed', () => {
  const b = book();
  b.receive(12, 1500);
  b.ok(b.post(b.draft().id));
  b.receive(2, 1500);
  const actionId = b.propose(b.draft().id);
  const { entryId } = b.manual(5000);
  assert.equal(b.card(actionId).changedSinceProposal, true);
  assert.equal(b.card(actionId).figures.amountMinor, null);
  b.ok(b.S('reverse_entry', { entryId, date: '2026-03-01', idempotencyKey: b.key() }));
  assert.equal(b.card(actionId).changedSinceProposal, false);
  assert.equal(b.card(actionId).figures.amountMinor, 3000);
  assert.equal(b.booked(b.ok(b.approve(actionId)).result.run.journalEntryId), 3000);

  b.receive(1, 1500);
  const second = b.propose(b.draft().id);
  b.manual(7000);
  const rows = b.rows();
  assert.equal(b.approve(second).error, 'vorschlag_stale');
  assert.equal(b.rows(), rows, 'nothing booked');
});

test('the card of a draft out of date names no amount, and its approval books nothing', () => {
  const b = book();
  b.receive(12, 1500);
  const actionId = b.propose(b.draft().id);
  b.receive(1, 900, '2026-03-20');
  const card = b.card(actionId);
  assert.equal(card.figures.amountMinor, null);
  assert.equal(card.figures.amountBasis, null);
  const before = b.rows();
  const refused = b.approve(actionId);
  assert.equal(refused.error, 'vorschlag_stale');
  assert.match(refused.message['de-CH'], /haben sich geändert/);
  assert.equal(b.rows(), before);

  // Proposed when it was out of date already: nothing changed since, and the post itself refuses.
  const late = b.draft();
  b.receive(1, 900, '2026-03-21');
  const second = b.propose(late.id);
  assert.equal(b.card(second).figures.amountMinor, null);
  assert.equal(b.approve(second).error, 'stale_draft');
  assert.equal(b.rows(), before + 0);
});

test('a list judges each draft by the movements up to its OWN cut-off: one between two cut-offs makes only the later one out of date', () => {
  const b = book();
  b.receive(12, 1500);
  const march = b.draft();
  const april = b.draft('2026-04-30');
  const marchAgain = b.draft();
  b.receive(1, 900, '2026-04-10');
  for (const [run, stale, delta] of /** @type {[Body, boolean, number | null][]} */ ([[march, false, 18000], [april, true, null], [marchAgain, false, 18000]])) {
    assert.deepEqual([b.listed(run.id).stale, b.listed(run.id).deltaRappen], [stale, delta], run.asOf);
    assert.deepEqual([b.get(run.id).stale, b.get(run.id).deltaRappen], [stale, delta], run.asOf);
  }
});
