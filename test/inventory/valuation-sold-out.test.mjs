/**
 * A valuation run at a cut-off where NOTHING is on stock takes off the inventory account what the runs left there.
 *
 * MEASURED before the fix, by this file (reproduced on develop, 23.12.2026): 10 pieces at 100.00 valued on 31.03. put
 * 1'000.00 on account 1200. All sold, the run of 30.06. had no line, so it named no account and booked nothing: 1200
 * stayed at 1'000.00 for a value of 0.00, and the run of 30.09. (goods worth 500.00) added its 500.00 on top.
 *
 * Written for another repair of the same fault (c3efb5c63) and taken over by the run baseline (J06 §12), whose rule covers
 * it: a run books the value of the goods less what TILL's own entries left on the one stock account. Four cases say what §12
 * decided instead: an entry by hand is asked about, a second stock account is refused, and an old surplus goes
 * with the next run. Every figure and name is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { postEventInternalChecked } from '../../dist/core/ledger/postingRules/door.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { oldStockAccount } from './run-baseline-helpers.mjs';

/** @typedef {any} Body */

const MARCH = '2026-03-31';
const JUNE = '2026-06-30';
const SEPT = '2026-09-30';

function book() {
  const fx = fixture();
  const db = fx.deps.store.db;
  let n = 0;
  const key = () => `vso-${(n += 1)}`;
  const ok = (/** @type {Body} */ r, what = 'call') => {
    assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  /** One company in the store: the person at the host, so nothing waits for approval. */
  const company = (/** @type {string} */ workspaceId) => {
    const S = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
      /** @type {Body} */ (getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId, ...input }));
    const itemId = ok(S('create_item', { name: 'Schraube M8', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: key() })).item.id;
    const locationId = ok(S('inventory_ensure_default_location')).location.id;
    const accId = (/** @type {string} */ number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
    const move = (/** @type {number} */ qty, /** @type {string} */ day, /** @type {number | undefined} */ unitCostMinor = undefined) =>
      ok(S('inventory_move', { itemId, locationId, qty, movementType: qty > 0 ? 'receipt' : 'issue', ...(unitCostMinor === undefined ? {} : { unitCostMinor }), effectiveDate: day, idempotencyKey: key() }), 'move');
    const draft = (/** @type {string} */ asOf, extra = {}) => ok(S('inventory_valuation_create', { asOf, idempotencyKey: key(), ...extra }), 'create').run;
    const post = (/** @type {string} */ runId) => S('inventory_valuation_post', { runId, idempotencyKey: key() });
    /** Draft and post; the draft must have named exactly what the post books. */
    const run = (/** @type {string} */ asOf, extra = {}) => {
      const d = draft(asOf, extra);
      const p = ok(post(d.id), 'post').run;
      assert.equal(d.deltaRappen, p.deltaRappen, `the draft of ${asOf} named the change its post booked`);
      return p;
    };
    const reverse = (/** @type {string} */ runId) => ok(S('inventory_valuation_reverse', { runId, idempotencyKey: key() }), 'reverse').run;
    /** The posted balance of an account at a day, straight from the rows, debit-positive. */
    const ledger = (/** @type {string} */ number, /** @type {string} */ asOf) =>
      db
        .prepare(
          `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
            WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
        )
        .get(workspaceId, accId(number), asOf).net;
    /** The lines of one entry as `number: signed Rappen`. */
    const entry = (/** @type {string} */ entryId) =>
      Object.fromEntries(
        db
          .prepare('SELECT a.number AS n, l.base_debit_minor - l.base_credit_minor AS v FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND l.entry_id = ?')
          .all(workspaceId, entryId)
          .map((/** @type {Body} */ r) => [r.n, r.v]),
      );
    const entries = () => db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;
    const recon = (/** @type {string} */ asOf) => ok(S('inventory_reconciliation_report', { asOf }), 'reconciliation');
    const manual = (/** @type {string} */ debit, /** @type {string} */ credit, /** @type {number} */ amount, /** @type {string} */ date) =>
      ok(S('post_entry', { date, source: 'manual', description: 'Korrektur Lager', lines: [{ account: accId(debit), debit: amount }, { account: accId(credit), credit: amount }], idempotencyKey: key() }), 'manual entry');
    /** An entry of the valuation as an older run booked it, through the posting door. */
    const olderEntry = (/** @type {number} */ amount, /** @type {string} */ date) => {
      const ctx = makeContext(fx.deps.store, { workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids, periods: makePeriodPort({ store: fx.deps.store, workspaceId }) });
      const lines = [{ account: accId('1200'), debit: amount }, { account: accId('4200'), credit: amount }];
      return ok(postEventInternalChecked(ctx, 'inventory valuation posted', { date, source: 'inventory_valuation', lines, idempotencyKey: key() }, 'inventory_valuation_post_internal'), 'older entry').entryId;
    };
    const useAccount = (/** @type {string} */ number) => {
      if (db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number) === undefined)
        ok(S('create_account', { number, name: 'Vorräte Rohmaterial', type: 'asset', idempotencyKey: key() }), 'create_account');
      const r = S('settings_set', { key: 'inventory.control_account', value: number, reason: 'Probe', idempotencyKey: key() });
      // Refused since 24.12.2026 while a run stands on the account: then as an older version moved it.
      if (r.error === 'stock_account_in_use') oldStockAccount({ db, ws: workspaceId, shared: fx.deps }, number);
      else ok(r, 'settings_set');
    };
    /** Out of order is refused by default (J06 §12.1); here the arithmetic is tried with `name`. */
    const outOfOrder = () => ok(S('settings_set', { key: 'inventory.earlier_day_run', value: 'name', idempotencyKey: key() }), 'settings_set');
    return { S, itemId, locationId, accId, move, draft, post, run, reverse, ledger, entry, entries, recon, manual, olderEntry, useAccount, outOfOrder };
  };
  return { fx, db, ok, key, company, ...company(fx.workspaceId) };
}

/** 10 pieces at 100.00 valued on 31.03., then all of them issued. */
function soldOut() {
  const b = book();
  b.move(10, '2026-03-02', 10000);
  const first = b.run(MARCH);
  b.move(-10, '2026-05-04');
  return { ...b, first };
}

test('sold out at the cut-off: 1200 ends at 0.00, and the next goods at their own value, balanced both times', () => {
  const b = soldOut();
  assert.equal(b.ledger('1200', MARCH), 100000);

  const empty = b.run(JUNE);
  assert.equal(empty.totalValueRappen, 0);
  assert.equal(empty.lineCount, 0);
  assert.equal(empty.deltaRappen, -100000);
  assert.deepEqual(b.entry(empty.journalEntryId), { 1200: -100000, 4200: 100000 });
  assert.equal(b.ledger('1200', JUNE), 0);
  assert.equal(b.ledger('1200', MARCH), 100000, 'the earlier cut-off is as it was');
  assert.equal(b.recon(JUNE).status, 'balanced');
  assert.equal(b.ok(b.S('inventory_reconciliation_check', { period: '2026-06' })).status, 'balanced');

  b.move(5, '2026-08-03', 10000);
  const next = b.run(SEPT);
  // The average cost is 100.00 before and after, so five pieces are worth 500.00.
  assert.equal(next.totalValueRappen, 50000);
  assert.equal(next.deltaRappen, 50000);
  assert.equal(b.ledger('1200', SEPT), 50000);
  assert.equal(b.recon(SEPT).status, 'balanced');
});

test('§H-IDEMPOTENT: the value comes off once: a replayed post and a second empty run book nothing', () => {
  const b = soldOut();
  const d = b.draft(JUNE);
  const idempotencyKey = b.key();
  const once = b.ok(b.S('inventory_valuation_post', { runId: d.id, idempotencyKey }));
  const entries = b.entries();
  assert.deepEqual(b.ok(b.S('inventory_valuation_post', { runId: d.id, idempotencyKey })), once);
  assert.equal(b.run(JUNE).journalEntryId, null);
  assert.equal(b.run('2026-07-31').journalEntryId, null);
  assert.equal(b.entries(), entries);
  assert.equal(b.ledger('1200', '2026-07-31'), 0);
  b.move(5, '2026-08-03', 10000);
  b.run(SEPT);
  assert.equal(b.ledger('1200', SEPT), 50000);
});

test('US-J06.7: a manual entry on the account is asked about, and beside the stock it stays, to the Rappen, as the difference the report shows', () => {
  const b = soldOut();
  const { entryId } = b.manual('1200', '2800', 7000, '2026-05-10');
  const asked = b.S('inventory_valuation_create', { asOf: JUNE, idempotencyKey: b.key() });
  assert.deepEqual([asked.error, asked.entries.map((/** @type {Body} */ e) => e.entryId)], ['stock_entries_open', [entryId]]);
  const empty = b.run(JUNE, { stockEntries: [{ entryId, counts: false }] });
  assert.equal(empty.deltaRappen, -100000, 'only what the runs carried comes off');
  assert.equal(b.ledger('1200', JUNE), 7000);
  const r = b.recon(JUNE);
  assert.equal(r.status, 'drift');
  assert.equal(r.accounts[0].deltaRappen, -7000);
  assert.equal(b.S('inventory_reconciliation_check', { period: '2026-06' }).error, 'reconciliation_drift');
  // Neither another empty run nor one with goods absorbs it, and nobody is asked twice.
  b.run(JUNE);
  b.move(5, '2026-08-03', 10000);
  b.run(SEPT);
  assert.equal(b.ledger('1200', SEPT), 57000);
  assert.equal(b.recon(SEPT).accounts[0].deltaRappen, -7000);
});

test('the first run of a company with no stock books nothing, whatever the account holds (owner, 23.12.2026)', () => {
  const b = book();
  const entries = b.entries();
  const bare = b.run(MARCH);
  assert.deepEqual([bare.deltaRappen, bare.journalEntryId], [0, null]);
  assert.equal(b.entries(), entries);

  // An opening balance no movement explains is somebody's own figure: shown as a difference, never taken off.
  const o = book();
  const { entryId } = o.manual('1200', '2800', 30000, '2026-01-01');
  const said = o.S('inventory_valuation_create', { asOf: MARCH, stockEntries: [{ entryId, counts: false }], idempotencyKey: o.key() });
  assert.deepEqual([said.error, said.reason], ['invalid_input', 'nothing_in_stock'], 'a word would be lost');
  for (const day of [MARCH, '2026-04-30']) {
    const held = o.run(day);
    assert.deepEqual([held.deltaRappen, held.journalEntryId, held.changeParts], [0, null, []]);
    assert.equal(o.ledger('1200', day), 30000);
    const r = o.recon(day);
    assert.deepEqual([r.status, r.accounts[0].deltaRappen, r.accounts[0].byHandRappen], ['drift', -30000, 30000]);
  }
  // It carried nothing, so the first run with goods still starts from what the account holds, a later entry by hand included.
  o.manual('1200', '2800', 1000, '2026-05-02');
  o.move(5, '2026-05-04', 10000);
  const first = o.run(JUNE);
  assert.deepEqual([first.deltaRappen, first.changeParts.map((/** @type {Body} */ p) => [p.kind, p.amountRappen])], [19000, [['before_first_run', -30000], ['before_first_run', -1000]]]);
  assert.equal(o.ledger('1200', JUNE), 50000);
  assert.equal(o.recon(JUNE).status, 'balanced');
  // From here on the opening balance is the run's: all sold, it comes off with the goods.
  o.move(-5, '2026-07-01');
  assert.equal(o.run(SEPT).deltaRappen, -50000);
  assert.equal(o.ledger('1200', SEPT), 0);
});

test('a first run taken back leaves the book where it began: with nothing in stock the next one books nothing', () => {
  const b = book();
  b.manual('1200', '2800', 30000, '2026-01-01');
  b.move(5, '2026-02-02', 10000);
  const first = b.run('2026-02-28');
  assert.equal(b.ledger('1200', '2026-02-28'), 50000);
  b.move(-5, '2026-03-02');
  const draft = b.draft(MARCH);
  assert.equal(draft.deltaRappen, -50000, 'while it stands, what it left comes off');
  b.reverse(first.id);
  assert.equal(b.ledger('1200', MARCH), 30000);
  const posted = b.ok(b.post(draft.id)).run;
  assert.deepEqual([posted.deltaRappen, posted.journalEntryId, b.ledger('1200', MARCH)], [0, null, 30000]);
  b.move(5, '2026-04-02', 10000);
  assert.equal(b.run(JUNE).deltaRappen, 20000);
  assert.deepEqual([b.ledger('1200', JUNE), b.recon(JUNE).status], [50000, 'balanced']);
});

test('the run that took the value off stands alone after the one before it was taken back: the next one puts the account right', () => {
  const b = soldOut();
  b.run(JUNE);
  b.outOfOrder();
  b.reverse(b.first.id);
  assert.equal(b.ledger('1200', JUNE), -100000);
  assert.notEqual(b.recon(JUNE).status, 'balanced');
  assert.equal(b.run('2026-07-31').deltaRappen, 100000, 'that run booked, so the book has begun');
  assert.equal(b.ledger('1200', '2026-07-31'), 0);
  assert.equal(b.recon('2026-07-31').status, 'balanced');
});

test('a word given with a later run that books nothing holds: nobody is asked twice', () => {
  const b = soldOut();
  b.run(JUNE);
  const { entryId } = b.manual('1200', '2800', 7000, '2026-07-10');
  const quiet = b.run('2026-07-31', { stockEntries: [{ entryId, counts: false }] });
  assert.deepEqual([quiet.lineCount, quiet.deltaRappen, quiet.journalEntryId], [0, 0, null]);
  assert.equal(b.run('2026-08-31').deltaRappen, 0);
  assert.equal(b.ledger('1200', '2026-08-31'), 7000);
});

test('an older first run with nothing in stock changes nothing: still no entry, and the first goods take the balance over', () => {
  const b = book();
  b.manual('1200', '2800', 30000, '2026-01-01');
  const old = b.draft(MARCH);
  b.db.prepare("UPDATE inventory_valuation_run SET status = 'posted', control_account_id = NULL, posted_at = created_at || 'z' WHERE workspace_id = ? AND id = ?").run(b.fx.workspaceId, old.id);
  const again = b.run(JUNE);
  assert.deepEqual([again.deltaRappen, again.journalEntryId, b.ledger('1200', JUNE)], [0, null, 30000]);
  b.move(5, '2026-08-03', 10000);
  b.run(SEPT);
  assert.deepEqual([b.ledger('1200', SEPT), b.recon(SEPT).status], [50000, 'balanced']);
});

test('reversing the empty run gives the value back, and a fresh one takes it off again', () => {
  const b = soldOut();
  const empty = b.run(JUNE);
  b.reverse(empty.id);
  assert.equal(b.ledger('1200', JUNE), 100000);
  assert.equal(b.run(JUNE).deltaRappen, -100000);
  assert.equal(b.ledger('1200', JUNE), 0);
});

test('a changed control account: refused with both accounts named, with goods on stock and without, and nothing moves', () => {
  const b = book();
  b.move(10, '2026-03-02', 10000);
  b.run(MARCH);
  const s = soldOut();
  for (const x of [b, s]) {
    x.useAccount('1210');
    const entries = x.entries();
    const r = x.S('inventory_valuation_create', { asOf: JUNE, idempotencyKey: x.key() });
    assert.deepEqual([r.error, r.accounts.map((/** @type {Body} */ a) => a.accountNumber)], ['several_stock_accounts', ['1200', '1210']]);
    assert.equal(x.S('inventory_reconciliation_report', { asOf: JUNE }).error, 'several_stock_accounts', 'never balanced');
    assert.equal(x.entries(), entries);
    assert.deepEqual([x.ledger('1200', JUNE), x.ledger('1210', JUNE)], [100000, 0]);
    x.useAccount('1200');
    assert.equal(x.run(JUNE).totalValueRappen, x === s ? 0 : 100000, 'back on the account the runs stand on, it goes on');
    assert.equal(x.recon(JUNE).status, 'balanced');
  }
});

test('an account named for one run: the next run on the usual one is refused, and told which account to name', () => {
  const b = book();
  b.useAccount('1210');
  b.useAccount('1200');
  b.move(10, '2026-03-02', 10000);
  b.run(MARCH, { inventoryAccountId: b.accId('1210') });
  assert.equal(b.ledger('1210', MARCH), 100000);
  const r = b.S('inventory_valuation_create', { asOf: JUNE, idempotencyKey: b.key() });
  assert.deepEqual([r.error, r.settingShouldName.accountNumber], ['several_stock_accounts', '1210']);
  b.useAccount('1210');
  b.run(JUNE);
  assert.deepEqual([b.ledger('1200', JUNE), b.ledger('1210', JUNE)], [0, 100000]);
});

test('a book that posted an empty run before this fix is put right by its next run', () => {
  for (const goods of [false, true]) {
    const b = soldOut();
    // What the old post left: the run posted, no journal, 1200 as it was.
    const old = b.draft(JUNE);
    b.db.prepare("UPDATE inventory_valuation_run SET status = 'posted', posted_at = created_at || 'z' WHERE workspace_id = ? AND id = ?").run(b.fx.workspaceId, old.id);
    assert.equal(b.ledger('1200', JUNE), 100000);
    assert.equal(b.ok(b.S('stock_valuation_report', { asOf: JUNE })).postedValueMinor, 100000, 'the report names what the books hold');
    if (goods) b.move(5, '2026-08-03', 10000);
    b.run(SEPT);
    assert.equal(b.ledger('1200', SEPT), goods ? 50000 : 0);
    assert.equal(b.recon(SEPT).status, 'balanced');
  }
});

test('a book that valued new goods on top of the old value is put right by its next run', () => {
  const b = soldOut();
  const old = b.draft(JUNE);
  // The books the old post left: the empty run booked nothing, and the next goods went on top.
  b.db.prepare("UPDATE inventory_valuation_run SET status = 'posted', control_account_id = NULL, posted_at = created_at || 'z' WHERE workspace_id = ? AND id = ?").run(b.fx.workspaceId, old.id);
  b.move(5, '2026-08-03', 10000);
  const next = b.draft(SEPT);
  assert.equal(next.deltaRappen, -50000);
  const onTop = b.db.prepare("UPDATE inventory_valuation_run SET status = 'posted', delta_rappen = 50000, control_account_id = NULL, journal_entry_id = ?, posted_at = created_at || 'z' WHERE workspace_id = ? AND id = ?");
  onTop.run(b.olderEntry(50000, SEPT), b.fx.workspaceId, next.id);
  assert.equal(b.ledger('1200', SEPT), 150000);
  assert.deepEqual([b.recon(SEPT).status, b.recon(SEPT).accounts[0].deltaRappen], ['drift', -100000]);
  assert.equal(b.run(SEPT).deltaRappen, -100000);
  assert.equal(b.ledger('1200', SEPT), 50000);
  assert.equal(b.recon(SEPT).status, 'balanced');
});

test('an opening valuation is taken off too once its goods are gone', () => {
  const b = book();
  b.ok(b.S('inventory_valuation_opening', { asOf: '2026-01-01', lines: [{ itemId: b.itemId, qty: 10, valueRappen: 25000 }], idempotencyKey: b.key() }));
  assert.equal(b.ledger('1200', '2026-01-01'), 25000);
  assert.equal(b.run(MARCH).deltaRappen, -25000);
  assert.equal(b.ledger('1200', MARCH), 0);
});

test('an agent proposal for an empty run names the amount, and the approval books it', () => {
  const b = soldOut();
  const d = b.draft(JUNE);
  assert.equal(b.ok(b.S('inventory_valuation_get', { runId: d.id })).run.deltaRappen, -100000);
  assert.equal(b.ok(b.S('inventory_valuation_list')).items.find((/** @type {Body} */ r) => r.id === d.id).deltaRappen, -100000);
  const propose = () => {
    const r = /** @type {Body} */ (handleRest('inventory_valuation_post', { workspaceId: b.fx.workspaceId, runId: d.id, idempotencyKey: b.key() }, { ...b.fx.deps, actor: 'agent' }).body);
    assert.equal(r.drafted, true, JSON.stringify(r).slice(0, 500));
    return r.actionId;
  };
  const card = (/** @type {string} */ id) => b.ok(b.S('list_drafted_actions', { status: 'pending' })).actions.find((/** @type {Body} */ a) => a.actionId === id);
  const stale = propose();
  assert.equal(card(stale).figures.amountMinor, -100000);
  // Another empty run took it off first: the card says it moved, and the approval books nothing.
  const other = b.run(JUNE);
  assert.equal(card(stale).changedSinceProposal, true);
  assert.equal(b.S('approve_drafted_action', { actionId: stale }).error, 'vorschlag_stale');
  assert.equal(b.ledger('1200', JUNE), 0);
  b.reverse(other.id);
  const again = propose();
  assert.equal(card(again).figures.amountMinor, -100000);
  b.ok(b.S('approve_drafted_action', { actionId: again }));
  assert.equal(b.ledger('1200', JUNE), 0);
});

test('§H-TENANT: the value another company carries is never taken off here, nor ours by its runs', () => {
  const b = soldOut();
  const other = b.company(mintWorkspace(b.fx.deps, 'Andere AG', 'ws-andere-sold-out').workspaceId);
  const entries = other.entries();
  assert.equal(other.run(JUNE).journalEntryId, null, 'their first run, with no stock');
  assert.equal(other.entries(), entries);
  other.move(3, '2026-06-01', 700);
  other.run(JUNE);
  assert.equal(b.run(JUNE).deltaRappen, -100000);
  assert.deepEqual([b.ledger('1200', JUNE), other.ledger('1200', JUNE)], [0, 2100]);
});
