/**
 * Two writers on one file (D12: the Studio beside `till mcp`) and a valuation run, its post and its draft
 * (critic finding 1 on 32aebaa3c). MEASURED before the fix, by this file: the post worked out its change, another
 * process booked the same stock, and the first then booked its old figure too: 36'000 Rappen instead of 18'000.
 *
 * The interleaving is FORCED, never left to luck: the first writer's store is stopped at the moment it opens its
 * transaction, the other writer (a second connection, or a second process) does its whole act, and only then does the
 * first go on. Whatever was read before the transaction is out of date by then. Every figure and name is invented.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixture } from '../api/conformance-contract.mjs';

/** @typedef {any} Body */
/** @typedef {[string, Record<string, unknown>]} Call */

const CUT = '2026-03-31';

/** @type {Body} */
const { deps: base } = fixture();
// Random ids: two processes that both count from 1 would collide, which no real pair does.
base.ids = { next: (/** @type {string} */ kind) => `${kind}_${randomUUID()}` };
const open = (/** @type {string} */ location, over = {}) => new SqliteStore({ location, clock: base.clock, holdFile: null, ...over });
const ok = (/** @type {Body} */ r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
};
const as = (/** @type {SqliteStore} */ store, /** @type {string} */ workspaceId, /** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}) =>
  /** @type {Body} */ (getAction(verb).run({ ...base, store, actor: 'studio' }, { workspaceId, ...input }));
let n = 0;
const key = () => `race-${(n += 1)}`;

/** The book every case starts from, made once: 12 pieces at 15.00, 18'000 Rappen. */
const dir = mkdtempSync(join(tmpdir(), 'till-val-race-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const first = join(dir, 'first.db');
const { ws, itemId, locationId } = (() => {
  const store = open(first);
  const ws = ok(getAction('create_workspace').run({ ...base, store, actor: 'studio' }, { name: 'Zwei Prozesse GmbH', idempotencyKey: 'ws' })).workspaceId;
  const itemId = ok(as(store, ws, 'create_item', { name: 'Schraube M8', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: key() })).item.id;
  const locationId = ok(as(store, ws, 'inventory_ensure_default_location')).location.id;
  ok(as(store, ws, 'inventory_move', { itemId, locationId, qty: 12, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: '2026-03-02', idempotencyKey: key() }), 'receipt');
  store.close();
  return { ws, itemId, locationId };
})();

/** A copy of that book, and what a test needs to put a second writer in the gap. */
function onFile(/** @type {(b: Body) => void} */ run) {
  const location = join(dir, `${key()}.db`);
  copyFileSync(first, location);
  const store = open(location);
  const opened = [store];
  try {
    const S = (/** @type {string} */ verb, /** @type {Record<string, unknown>} */ input = {}, on = store) => as(on, ws, verb, input);
    const acc = (/** @type {string} */ number) => /** @type {Body} */ (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number)).id;
    /** @type {(day: string) => Call} */
    const receipt = (day) => ['inventory_move', { itemId, locationId, qty: 12, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: day, idempotencyKey: key() }];
    const b = {
      S,
      store,
      location,
      /** How many valuation runs the book holds. */
      runs: () => /** @type {Body} */ (store.db.prepare('SELECT COUNT(*) AS n FROM inventory_valuation_run WHERE workspace_id = ?').get(ws)).n,
      ok,
      key,
      receipt,
      draft: () => ok(S('inventory_valuation_create', { asOf: CUT, idempotencyKey: key() }), 'create').run.id,
      /** @type {(runId: string) => Call} */
      post: (runId) => ['inventory_valuation_post', { runId, idempotencyKey: key() }],
      /** @type {(runId: string) => Call} */
      reverse: (runId) => ['inventory_valuation_reverse', { runId, idempotencyKey: key() }],
      /** @type {() => Call} 50.00 on the inventory account, outside every run. */
      manual: () => ['post_entry', { date: '2026-03-01', source: 'manual', description: 'Korrektur Lager', lines: [{ account: acc('1200'), debit: 5000 }, { account: acc('2800'), credit: 5000 }], idempotencyKey: key() }],
      propose: (/** @type {string} */ runId) => {
        const d = /** @type {Body} */ (handleRest('inventory_valuation_post', { workspaceId: ws, runId, idempotencyKey: key() }, { ...base, store, actor: 'agent' }).body);
        assert.equal(d.drafted, true, JSON.stringify(d).slice(0, 500));
        return d.actionId;
      },
      status: (/** @type {string} */ runId) => ok(S('inventory_valuation_get', { runId })).run.status,
      /** What the runs and their reversals together put on the inventory account (1200): all but the manual entry. */
      net: () =>
        /** @type {Body} */ (
          store.db
            .prepare(
              `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l
                 JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
                WHERE e.workspace_id = ? AND a.number = '1200' AND e.source <> 'manual'`,
            )
            .get(ws)
        ).n,
      /**
       * Run `act`; when it opens its `nth` transaction (from outside any), the other writer does `calls` first.
       * @param {Call[]} calls
       * @param {() => Body} act
       */
      gap: (calls, act, { by = 'connection', nth = 1 } = {}) => {
        const real = store.tx.bind(store);
        let seen = 0;
        store.tx = (fn) => {
          if (!store.db.inTransaction && (seen += 1) === nth) {
            if (by === 'process') {
              const peer = spawnSync(process.execPath, [fileURLToPath(new URL('./valuation-race-peer.mjs', import.meta.url)), location, ws, JSON.stringify(calls)], { encoding: 'utf8' });
              assert.equal(peer.status, 0, peer.stderr);
              for (const r of JSON.parse(peer.stdout)) ok(r, 'the other process');
            } else {
              const other = open(location);
              opened.push(other);
              for (const [verb, input] of calls) ok(S(verb, input, other), 'the other connection');
            }
          }
          return real(fn);
        };
        try {
          return { answer: act(), slipped: seen >= nth };
        } finally {
          store.tx = real;
        }
      },
    };
    run(b);
  } finally {
    for (const s of opened) s.close();
  }
}

/** @type {[string, (b: Body, runId: string) => Call[], { error?: string, delta?: number, net: number, status: string }][]} */
const SLIPS = [
  ['another run approved from its card', (b) => [['approve_drafted_action', { actionId: b.propose(b.draft()) }]], { delta: 0, net: 18000, status: 'posted' }],
  ['another run posted', (b) => [b.post(b.draft())], { delta: 0, net: 18000, status: 'posted' }],
  ['a receipt before the cut-off', (b) => [b.receipt('2026-03-20')], { error: 'stale_draft', net: 0, status: 'draft' }],
  ['a manual entry on the account before the first run', (b) => [b.manual()], { delta: 13000, net: 13000, status: 'posted' }],
  ['the same run posted and reversed', (b, runId) => [b.post(runId), b.reverse(runId)], { error: 'run_reversed', net: 0, status: 'reversed' }],
];
// A second process proves the first three, the ones the critic measured; a second connection proves all of them.
for (const [by, slips] of /** @type {const} */ ([['connection', SLIPS], ['process', SLIPS.slice(0, 3)]])) {
  test(`a run posted while another ${by} writes in the gap books what the books hold then, or is refused as it is without the race`, () => {
    for (const [what, slip, want] of slips) {
      onFile((b) => {
        const runId = b.draft();
        const { answer, slipped } = b.gap(slip(b, runId), () => b.S(...b.post(runId)), { by });
        assert.equal(slipped, true, `${what}: nothing slipped in, so nothing was proven`);
        assert.deepEqual({ error: answer.error, delta: answer.run?.deltaRappen, net: b.net(), status: b.status(runId) }, { error: undefined, delta: undefined, ...want }, what);
      });
    }
  });
}

test('a period locked in the gap refuses the post, also of a run that has nothing to book', () => {
  onFile((b) => {
    b.ok(b.S(...b.post(b.draft())));
    const runId = b.draft();
    const { answer } = b.gap([['lock_period', { period: '2026-03', kind: 'hard', idempotencyKey: b.key() }]], () => b.S(...b.post(runId)));
    assert.deepEqual([answer.error, b.status(runId), b.net()], ['period_locked', 'draft', 18000]);
  });
});

test('the approval of a run judges its card and books in ONE transaction: whatever slips in, never a figure the card did not show', () => {
  // Every transaction the approval opens is a gap the other writer can use; the card says 18'000.
  let gaps = 0;
  for (let nth = 1, slipped = true; slipped; nth += 1) {
    onFile((b) => {
      const runId = b.draft();
      const actionId = b.propose(runId);
      const r = b.gap([b.manual()], () => b.S('approve_drafted_action', { actionId }), { nth });
      slipped = r.slipped;
      if (slipped) gaps += 1;
      assert.ok([0, 18000].includes(b.net()), `gap ${nth}: booked ${b.net()}`);
      if (r.answer.ok !== true) assert.deepEqual([r.answer.error, b.net(), b.status(runId)], ['vorschlag_stale', 0, 'draft'], `gap ${nth}`);
    });
  }
  assert.ok(gaps >= 1, 'nothing slipped in, so nothing was proven');
});

// The draft itself: its value and the fingerprint its stale check rests on are read from ONE state. MEASURED before the
// fix: a receipt between the two gave a draft of 18'000 for stock worth 36'000 that was not stale, and it posted.
test('a draft made while another connection moves stock carries the value of the state its stale check knows, whichever is read first', () => {
  const landed = [];
  const waited = [];
  for (let nth = 1, reached = true; reached; nth += 1) {
    onFile((b) => {
      // Before the nth read of the movements, whatever it is for, the other writer tries to bring in a second receipt.
      const move = b.receipt('2026-03-20');
      const other = open(b.location, { busyTimeoutMs: 1 });
      const { db } = b.store;
      const real = db.prepare.bind(db);
      let seen = 0;
      /** @type {Body} */
      let slip;
      db.prepare = (/** @type {string} */ sql) => {
        if (/\bstock_movement\b/.test(sql) && (seen += 1) === nth) slip = b.S(...move, other);
        return real(sql);
      };
      let run;
      try {
        run = ok(b.S('inventory_valuation_create', { asOf: CUT, idempotencyKey: key() }), 'create').run;
      } finally {
        db.prepare = real;
      }
      reached = slip !== undefined;
      if (reached && slip.ok !== true) {
        assert.equal(slip.error, 'store_busy');
        waited.push(nth);
        ok(b.S(...move, other), 'the other writer, once the draft is written');
        assert.deepEqual([run.totalValueRappen, run.stale], [18000, false], `read ${nth}: the draft of the state before the receipt`);
        assert.equal(b.S(...b.post(run.id)).error, 'stale_draft', `read ${nth}`);
      } else if (reached) {
        landed.push(nth);
        assert.deepEqual([run.totalValueRappen, run.stale], [36000, false], `read ${nth}: the receipt landed first, so the draft holds it and is good`);
        assert.equal(ok(b.S(...b.post(run.id))).run.deltaRappen, 36000);
      }
      other.close();
    });
  }
  assert.ok(waited.length >= 2, `the value and the fingerprint are both read under the lock (landed ${landed}, waited ${waited})`);
});

test('a stock movement, a period lock or the same key in the gap before the draft is written', () => {
  const create = (/** @type {Body} */ b, k = key()) => () => b.S('inventory_valuation_create', { asOf: CUT, idempotencyKey: k });
  onFile((b) => {
    const { answer } = b.gap([b.receipt('2026-03-20')], create(b));
    assert.deepEqual([answer.run.totalValueRappen, answer.run.stale], [36000, false]);
  });
  onFile((b) => {
    const { answer } = b.gap([['lock_period', { period: '2026-03', kind: 'hard', idempotencyKey: key() }]], create(b));
    assert.deepEqual([answer.error, b.runs()], ['period_locked', 0]);
  });
  onFile((b) => {
    const k = key();
    const { answer } = b.gap([['inventory_valuation_create', { asOf: CUT, idempotencyKey: k }]], create(b, k));
    assert.deepEqual([answer.ok, b.runs()], [true, 1], 'the key names one run');
    ok(b.S(...b.receipt('2026-03-20')));
    const again = ok(create(b, k)()).run;
    assert.deepEqual([again.id, again.totalValueRappen, again.stale, b.runs()], [answer.run.id, 18000, true, 1], 'a replay values nothing again');
  });
});
