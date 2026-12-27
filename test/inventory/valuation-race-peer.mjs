/**
 * The other process of the forced race in `valuation-post-race.test.mjs`: a second TILL process on the same file (D12).
 * It runs the calls it is given, one after the other, as the person at the host, prints their answers and ends.
 */
import { randomUUID } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixture } from '../api/conformance-contract.mjs';

const [location, workspaceId, calls] = process.argv.slice(2);
const fx = fixture();
const store = new SqliteStore({ location, clock: fx.deps.clock, holdFile: null });
// Random ids: two processes that both count from 1 would collide, which no real pair does.
const deps = { ...fx.deps, ids: { next: (kind) => `${kind}_${randomUUID()}` }, store, actor: 'studio' };
const answers = JSON.parse(calls).map(([verb, input]) => getAction(verb).run(deps, { workspaceId, ...input }));
store.close();
process.stdout.write(JSON.stringify(answers));
