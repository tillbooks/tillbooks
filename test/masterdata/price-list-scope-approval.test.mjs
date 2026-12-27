// @ts-nocheck
/**
 * D00 G1 (US-D00.48, row preis-approve), critic 19.12.2026 class B: no path around the second person.
 *
 * 1. The walk: only `priceRowStore.ts` updates a list's scope (`UPDATE price_list`), the list-level twin of the row
 *    chokepoint.
 * 2. Under `items.price.approval` = `by_other`, a list that prices keeps its scope (`price_change_needs_approval`);
 *    a name change passes; a list with only rejected rows may move; with the setting off a move is as before.
 * 3. The contact merge to a survivor with no list: off, the list moves; on, the rows are copied pending into a new
 *    survivor list and price nothing until another person accepts.
 * 4. A refusal is never memoised (SR-B): the same key succeeds once the cause is gone.
 * 5. With the setting turned off, the author still cannot decide a pending row, but may withdraw it.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { mergeContacts } from '../../dist/core/sales/index.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('the walk: only the chokepoint updates a price list scope', () => {
  const offenders = [];
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    if (rel === 'src/core/sales/priceRowStore.ts') continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/\bUPDATE\s+price_list\s+SET\b/gi)) offenders.push(`${rel}: ${m[0]}`);
  }
  assert.deepEqual(offenders, [], 'route every price list scope write through priceRowStore.ts');
});

function world() {
  const w = book({ name: 'Vier Augen Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const other = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids });
  const as2 = (verb, input) => getAction(verb).run(other, { workspaceId: w.workspaceId, ...input });
  const itemId = w.must('create_item', { name: 'Eistee', defaultUnitPriceMinor: 500, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  const b = `ctb_${w.workspaceId}`;
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Zweitkunde AG', 'CHF', 30, ?)")
    .run(b, w.workspaceId, '2026-01-01T00:00:00.000Z');
  const price = (contactId) => w.must('price_resolve', { itemId, contactId, at: '2026-07-01' }).priceMinor;
  return { ...w, set, as2, itemId, b, price };
}

test('approval on: a pricing list keeps its scope, a rename passes, a rejected-only list moves; off it moves', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'Gross', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p' });
  w.set('items.price.approval', 'by_other');
  const moved = w.run('price_lists_upsert', { priceListId: pl, name: 'Gross', contactId: w.b, idempotencyKey: 'mv' });
  assert.equal(moved.error, 'price_change_needs_approval');
  assert.equal(w.price(w.b), 500, 'B still pays the base');
  assert.equal(w.price(w.contactId), 100, 'A keeps the approved price');
  assert.equal(w.must('price_lists_upsert', { priceListId: pl, name: 'Grosskunde', idempotencyKey: 'rn' }).priceList.name, 'Grosskunde', 'a rename passes');
  // A second list whose only row was rejected prices nothing: it may move.
  const ql = w.must('price_lists_upsert', { name: 'Klein', contactId: w.b, idempotencyKey: 'ql' }).priceList.id;
  const row = w.must('price_lists_set_price', { priceListId: ql, itemId: w.itemId, priceMinor: 50, validFrom: '2026-01-01', idempotencyKey: 'q' }).priceListItem;
  w.as2('price_change_decide', { priceRowId: row.id, decision: 'reject', idempotencyKey: 'rj' });
  const third = `ctc_${w.workspaceId}`;
  w.store.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Dritt AG', 'CHF', 30, ?)").run(third, w.workspaceId, '2026-01-01T00:00:00.000Z');
  assert.equal(w.must('price_lists_upsert', { priceListId: ql, name: 'Klein', contactId: third, idempotencyKey: 'mv2' }).priceList.contactId, third);
  // Off: a move is as before (the refusal above was not memoised under its key either).
  w.set('items.price.approval', 'off');
  assert.equal(w.must('price_lists_upsert', { priceListId: pl, name: 'Gross', contactId: w.b, idempotencyKey: 'mv' }).priceList.contactId, w.b);
  assert.equal(w.price(w.b), 100);
});

test('merge to a survivor with no list: off the list moves, on the rows arrive pending in a new survivor list', () => {
  for (const approval of ['off', 'by_other']) {
    const w = world();
    const pl = w.must('price_lists_upsert', { name: 'Doppelt', contactId: w.b, idempotencyKey: 'pl' }).priceList.id;
    w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 100, validFrom: '2026-01-01', idempotencyKey: 'p' });
    w.set('items.price.approval', approval);
    const m = mergeContacts(w.ctx, { sourceId: w.b, targetId: w.contactId, idempotencyKey: 'merge' });
    assert.equal(m.ok, true, JSON.stringify(m));
    const lists = w.store.db.prepare('SELECT id, contact_id FROM price_list WHERE workspace_id = ? ORDER BY created_at, rowid').all(w.workspaceId);
    if (approval === 'off') {
      assert.deepEqual(lists.map((l) => ({ ...l })), [{ id: pl, contact_id: w.contactId }], 'off: the list moved');
      assert.equal(w.price(w.contactId), 100);
      continue;
    }
    assert.equal(lists.find((l) => l.id === pl).contact_id, w.b, 'on: the pricing list stays on the tombstone');
    const survivor = lists.find((l) => l.contact_id === w.contactId);
    assert.ok(survivor !== undefined, 'a survivor list was made');
    const copied = w.store.db.prepare('SELECT id, status FROM price_list_item WHERE workspace_id = ? AND price_list_id = ?').all(w.workspaceId, survivor.id);
    assert.deepEqual(copied.map((r) => r.status), ['pending']);
    assert.equal(w.price(w.contactId), 500, 'the survivor pays the base until a second person accepts');
    assert.equal(w.run('price_change_decide', { priceRowId: copied[0].id, decision: 'accept', idempotencyKey: 'self' }).error, 'approval_by_submitter', 'the person merging may not accept');
    assert.equal(w.as2('price_change_decide', { priceRowId: copied[0].id, decision: 'accept', idempotencyKey: 'other' }).status, 'accepted');
    assert.equal(w.price(w.contactId), 100);
  }
});

test('a refused write is not memoised: the same key succeeds once the cause is gone', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'L', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 100, validFrom: '2026-01-01', validTo: '2026-12-31', idempotencyKey: 'p' });
  const row = { priceListId: pl, itemId: w.itemId, priceMinor: 90, validFrom: '2026-06-01', validTo: '2026-07-31', idempotencyKey: 'k' };
  assert.equal(w.run('price_lists_set_price', row).error, 'price_rows_overlap');
  w.must('price_lists_unset_price', { priceListId: pl, itemId: w.itemId, idempotencyKey: 'un' });
  assert.equal(w.must('price_lists_set_price', row).priceListItem.priceMinor, 90, 'the same key, now accepted');
  assert.equal(w.price(w.contactId), 90);
});

test('approval turned off: the author still may not decide a pending row, but may withdraw it', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'L', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
  w.set('items.price.approval', 'by_other');
  const row = w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 10, validFrom: '2026-01-01', idempotencyKey: 'p' }).priceListItem;
  w.set('items.price.approval', 'off');
  assert.equal(w.run('price_change_decide', { priceRowId: row.id, decision: 'accept', idempotencyKey: 'd' }).error, 'approval_by_submitter');
  assert.equal(w.price(w.contactId), 500, 'the pending row prices nothing');
  assert.equal(w.must('price_lists_unset_price', { priceListId: pl, itemId: w.itemId, idempotencyKey: 'wd' }).removed, 1, 'the author withdraws it');
  assert.equal(w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 10, validFrom: '2026-01-01', idempotencyKey: 'p2' }).priceListItem.priceMinor, 10);
  assert.equal(w.price(w.contactId), 10, 'with the check off, the re-entered price is live');
});
