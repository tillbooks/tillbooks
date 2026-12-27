// @ts-nocheck
// D00 US-D00.71: one process of `test/masterdata/item-numbers.test.mjs`, on a shared book file. Synthetic data only.
//   setup                          creates the book, prints { workspaceId }
//   make <workspaceId> <tag> <n>   creates n items without a number, prints their numbers
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { systemClock } from '../../dist/core/clock.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createItem } from '../../dist/core/sales/index.js';

const [path, act, workspaceId, tag, count] = process.argv.slice(2);
const clock = systemClock;
const must = (r) => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};
let seq = 0;
const ids = { next: (kind) => `${kind}_${tag ?? 'setup'}_${(seq += 1)}` };
const store = new SqliteStore({ location: path });
if (act === 'setup') {
  const made = createWorkspace({ store, clock, ids }, { name: 'Beispiel Werkstatt GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId: made, actor: 'user_1', clock, ids });
  must(settingsSet(ctx, { key: 'items.number.auto', value: 'on', idempotencyKey: 'a' }));
  must(settingsSet(ctx, { key: 'items.number.ranges', value: '*=A-####', idempotencyKey: 'r' }));
  process.stdout.write(JSON.stringify({ workspaceId: made }));
} else {
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  const out = [];
  // Without a key on every other one: the plain path must hold the lock too.
  for (let i = 0; i < Number(count); i += 1) out.push(must(createItem(ctx, { name: `Artikel ${tag} ${i}`, defaultUnitPriceMinor: 100, ...(i % 2 === 0 ? { idempotencyKey: `${tag}-${i}` } : {}) })).item.sku);
  process.stdout.write(JSON.stringify(out));
}
