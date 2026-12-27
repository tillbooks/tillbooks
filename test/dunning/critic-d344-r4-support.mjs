// Independent critic of D344 part 2, round 4: two stores (and two processes) on one file. SYNTHETIC BY CONSTRUCTION.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

export function twoSeats(t, w) {
  const dir = mkdtempSync(join(tmpdir(), 'critic-r4-'));
  const location = join(dir, 'book.db');
  writeFileSync(location, w.store.db.serialize());
  let id = 0;
  const clock = { now: () => w.clock.now() };
  const seat = (tag) => {
    const store = new SqliteStore({ clock, location, busyTimeoutMs: 20 });
    const deps = { store, clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` } };
    const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: w.workspaceId, idempotencyKey: `${tag}-${(id += 1)}`, ...input });
    return { store, deps, run };
  };
  const [a, b] = [seat('a'), seat('b')];
  t.after(() => {
    a.store.close();
    b.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /**
   * `meanwhile` runs in the other seat at the LAST moment before `a` begins a write transaction: after every read that
   * comes before the lock, the replay read of `rememberIdempotent` included. `nth` picks the transaction.
   */
  const beforeLock = (act, meanwhile, nth = 1) => {
    const real = a.store.tx.bind(a.store);
    let seen = 0;
    let did = false;
    a.store.tx = (fn) => {
      if (!a.store.db.inTransaction && (seen += 1) === nth && !did) {
        did = true;
        meanwhile(b.run);
      }
      return real(fn);
    };
    try {
      return { answer: act(a.run), did };
    } finally {
      a.store.tx = real;
    }
  };
  return { a, b, db: a.store.db, location, beforeLock };
}

/** A call that throws answers its code, as the registry's callers see it. */
export const tried = (act) => {
  try {
    return act();
  } catch (e) {
    return { ok: false, error: `threw ${e.code ?? e.message}` };
  }
};
