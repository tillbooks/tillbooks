/**
 * I2 (benchmark of 23.12.2026): the list of receipts ended at 500 without a word, said `total: 500`, and «until today»
 * left today out, because a day was compared with a day and time.
 *
 * Every company and receipt here is invented; the clock is the test's own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { listCaptures } from '../../dist/core/purchase/index.js';
import { getAction } from '../../dist/api/registry.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, secondWorkspace } from './support.mjs';

const put = (ctx, id, createdAt, status = 'needs_review') =>
  ctx.store.db
    .prepare('INSERT INTO captures (id, workspace_id, document_id, sha256, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, `file-${id}`, `sha-${id}`, status, 'studio', createdAt, createdAt);
const ids = (r) => r.captures.map((c) => c.id);

test('past 500 receipts the answer says so, counts them all, and the rest can be read', () => {
  const { ctx } = setup();
  const n = 612;
  for (let i = 0; i < n; i += 1) put(ctx, `c${String(i).padStart(4, '0')}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), i % 6 === 5 ? 'committed' : 'needs_review');
  put(ctx, 'gone', '2026-06-01T00:00:00.000Z', 'discarded');

  const first = listCaptures(ctx, {});
  assert.deepEqual([first.captures.length, first.total, first.truncated, first.ceiling, first.nextOffset], [500, n, true, 500, 500]);
  const rest = listCaptures(ctx, { offset: first.nextOffset });
  assert.deepEqual([rest.captures.length, rest.total, rest.truncated, rest.nextOffset], [112, n, false, null]);
  assert.equal(new Set([...ids(first), ...ids(rest)]).size, n, 'each once, the oldest too');
  assert.equal(ids(rest).at(-1), 'c0000');

  const waiting = listCaptures(ctx, { status: 'needs_review' });
  assert.deepEqual([waiting.captures.length, waiting.total, waiting.truncated], [500, 510, true]);
  // 00:00 to 22:59 UTC is Zurich's 1 January: 612 minutes, all of them, counted past the page.
  assert.deepEqual([listCaptures(ctx, { to: '2026-01-01' }).total, listCaptures(ctx, { from: '2026-01-02' }).total], [n, 0]);
});

test('exactly 500 is not cut, and a short list says so too', () => {
  const { ctx } = setup();
  for (let i = 0; i < 500; i += 1) put(ctx, `c${i}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
  const all = listCaptures(ctx, {});
  assert.deepEqual([all.captures.length, all.total, all.truncated, all.nextOffset], [500, 500, false, null]);
  const past = listCaptures(ctx, { offset: 900 });
  assert.deepEqual([past.captures.length, past.total, past.truncated, past.nextOffset], [0, 500, false, null]);
  for (const offset of [-1, 1.5, '3']) assert.deepEqual([listCaptures(ctx, { offset }).error, listCaptures(ctx, { offset }).field], ['invalid_input', 'offset']);
});

test('«from» and «to» are whole days of the book: until today holds today', () => {
  const { ctx } = setup();
  // Zurich is one hour ahead in winter: 23:30 UTC on the 9th is the 10th there.
  put(ctx, 'before', '2026-02-09T22:59:59.000Z');
  put(ctx, 'first', '2026-02-09T23:30:00.000Z');
  put(ctx, 'noon', '2026-02-10T11:00:00.000Z');
  put(ctx, 'last', '2026-02-10T22:59:59.000Z');
  put(ctx, 'after', '2026-02-10T23:00:00.000Z');
  assert.deepEqual(ids(listCaptures(ctx, { to: '2026-02-10' })), ['last', 'noon', 'first', 'before']);
  assert.deepEqual(ids(listCaptures(ctx, { from: '2026-02-10', to: '2026-02-10' })), ['last', 'noon', 'first']);
  assert.deepEqual(ids(listCaptures(ctx, { from: '2026-02-11' })), ['after']);
  // A moment stays a moment.
  assert.deepEqual(ids(listCaptures(ctx, { from: '2026-02-10T11:00:00.000Z', to: '2026-02-10T22:59:59.000Z' })), ['last', 'noon']);
  // A book that counts its days in UTC cuts there.
  const set = settingsSet(ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: 'zone' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(ids(listCaptures(ctx, { from: '2026-02-10', to: '2026-02-10' })), ['after', 'last', 'noon']);
});

test('another company is neither listed nor counted, and the verb takes the offset', () => {
  const a = setup();
  const b = secondWorkspace(a);
  put(a.ctx, 'mine', '2026-02-10T11:00:00.000Z');
  put(b.ctx, 'theirs', '2026-02-10T11:00:00.000Z');
  assert.deepEqual([ids(listCaptures(a.ctx, {})), listCaptures(a.ctx, {}).total], [['mine'], 1]);
  const def = getAction('list_captures');
  assert.deepEqual(def.inputSchema.properties.offset, { type: 'integer', minimum: 0 });
});
