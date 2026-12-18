/**
 * D222: `attention_summary.routes[]`, the count of what waits per owning page, so the menu shows a
 * figure beside each page without the Studio ever summing (D211 point 3). The engine sums the queues
 * that open the same route; a denied or failed queue adds nothing; a route with nothing waiting has no
 * entry; the routes add up to `total`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { attentionSummary } from '../../dist/core/attention/compose.js';

const NOW = '2026-11-22T10:00:00.000Z';

function fakeCtx(allowed) {
  const set = new Set(allowed);
  return {
    workspaceId: 'w1',
    actor: 'a',
    clock: { now: () => NOW },
    capabilities: { assert: (cap) => (set.has(cap) ? { ok: true } : { ok: false, error: 'permission_denied', capability: cap }) },
    store: {},
  };
}

function provider(id, route, count, opts = {}) {
  return {
    queueId: id,
    labelKey: `attention.queue.${id}`,
    area: opts.area ?? 'bank',
    readCapability: opts.cap ?? 'read_sales',
    rank: 10,
    freshness: 'live',
    dismissal: 'act_only',
    deepLinkRoute: route,
    count() {
      if (opts.throws) throw new Error('boom');
      return count;
    },
    list() {
      if (opts.throws) throw new Error('boom');
      return [];
    },
  };
}

test('routes: queues that open the same page are summed by the engine, one entry per route', () => {
  const res = attentionSummary(fakeCtx(['read_sales', 'read_books']), {}, [
    provider('bank_a', '/bank', 120),
    provider('bank_b', '/bank', 14),
    provider('dun', '/dunning', 4, { area: 'sales' }),
  ]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.routes, [
    { route: '/bank', count: 134 },
    { route: '/dunning', count: 4 },
  ]);
  assert.equal(res.routes.reduce((s, r) => s + r.count, 0), res.total, 'the routes add up to the total');
});

test('routes: a denied queue, a failed queue and an empty queue add nothing', () => {
  const res = attentionSummary(fakeCtx(['read_sales']), {}, [
    provider('bank_a', '/bank', 3),
    provider('books', '/journal', 9, { cap: 'read_books' }),
    provider('boom', '/umsatz', 5, { throws: true }),
    provider('empty', '/checklisten', 0),
  ]);
  assert.deepEqual(res.routes, [{ route: '/bank', count: 3 }]);
  assert.equal(res.incomplete, true);
});

test('routes: with no readable queue the answer carries an empty list beside the null total', () => {
  const res = attentionSummary(fakeCtx([]), {}, [provider('bank_a', '/bank', 3)]);
  assert.equal(res.total, null);
  assert.deepEqual(res.routes, []);
});

test('D276: each queue names the page it opens, so a menu figure can name its parts and add up to its route', () => {
  const res = attentionSummary(fakeCtx(['read_sales']), {}, [
    provider('bank_a', '/bank', 4),
    provider('gap', '/bank-accounts', 2),
    provider('fetch', '/bank-accounts', 1),
  ]);
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.queues.map((q) => [q.queueId, q.route, q.count]),
    [
      ['bank_a', '/bank', 4],
      ['gap', '/bank-accounts', 2],
      ['fetch', '/bank-accounts', 1],
    ],
  );
  for (const r of res.routes) {
    const parts = res.queues.filter((q) => q.route === r.route).reduce((s, q) => s + q.count, 0);
    assert.equal(parts, r.count, `${r.route}: its queues add up to the route's count`);
  }
});
