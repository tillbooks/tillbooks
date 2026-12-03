// @ts-nocheck
// D243 R01 ka-book-stale: the quiet-Kasse Pendenz under cash.stale_days. SYNTHETIC DATA ONLY ("Beispiel Hofladen",
// invented amounts). The test clock is pinned at 2026-07-16.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { cashBookStaleProvider } from '../../dist/core/cash/book/attention.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/providers.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(key = 'hof') {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Beispiel Hofladen', key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const set = (value) => assert.equal(call('settings_set', { key: 'cash.stale_days', value, idempotencyKey: `stale-${value}` }).ok, true);
  const book = (date, key) => {
    const r = call('book_cash_entry', { direction: 'in', amountMinor: 20_000, date, reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { deps, call, ctx, set, book, workspaceId };
}

test('the provider is registered once, in the accounting area, read under cash.read', () => {
  const found = ATTENTION_PROVIDERS.filter((p) => p.queueId === 'cash_book_stale');
  assert.equal(found.length, 1);
  assert.equal(found[0].area, 'accounting');
  assert.equal(found[0].readCapability, 'cash.read');
});

test('cash.stale_days=0 (default): no reminder, however long the Kasse rests', () => {
  const t = world();
  t.book('2026-05-01', 'e1');
  assert.equal(cashBookStaleProvider.count(t.ctx), 0);
});

test('with N days: a Kasse quiet for N or more days is listed, one with a fresh entry is not', () => {
  const t = world();
  t.book('2026-07-01', 'e1');
  t.set(14);
  const items = cashBookStaleProvider.list(t.ctx, { limit: 10 });
  assert.equal(items.length, 1);
  assert.equal(items[0].titleParams.days, 15);
  assert.equal(items[0].titleParams.since, '2026-07-01');
  assert.deepEqual(items[0].deepLink, { route: '/kasse', params: { tab: 'kassenbuch', registerId: items[0].deepLink.params.registerId } });

  t.book('2026-07-10', 'e2');
  assert.equal(cashBookStaleProvider.count(t.ctx), 0, 'the next entry clears it by itself');
});

test('a book that never moved its Kasse sees nothing; another workspace in the same store is never read (§H-TENANT)', () => {
  const t = world('q');
  t.set(1);
  const other = mintWorkspace(t.deps, 'Beispiel Nachbarladen', 'o');
  const r = getAction('book_cash_entry').run(t.deps, {
    workspaceId: other.workspaceId,
    direction: 'in',
    amountMinor: 20_000,
    date: '2026-06-01',
    reasonId: 'bankbezug',
    party: 'Beispielbank AG',
    idempotencyKey: 'o1',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(cashBookStaleProvider.count(t.ctx), 0, 'the other book is not this one');
});
