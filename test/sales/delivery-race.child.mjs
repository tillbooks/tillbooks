// @ts-nocheck
/**
 * One of two processes on the same book file. It runs one verb and stops at the moment that verb takes its first write
 * transaction, says `ready`, and goes on when the parent says so: whatever it read before the lock is stale by then.
 */
import { readSync } from 'node:fs';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';

const { location, workspaceId, now, verb, input } = JSON.parse(process.argv[2]);
const clock = { now: () => now };
const store = new SqliteStore({ location, clock });
let armed = true;
for (const name of ['rememberIdempotent', 'tx']) {
  const original = store[name].bind(store);
  store[name] = (...args) => {
    if (armed) {
      armed = false;
      process.stdout.write('ready\n');
      readSync(0, Buffer.alloc(1));
    }
    return original(...args);
  };
}
const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId, ids: systemIdGen }) });
const answer = getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId, ...input });
if (armed) process.stdout.write('ready\n');
process.stdout.write(`${JSON.stringify(answer)}\n`);
store.close();
