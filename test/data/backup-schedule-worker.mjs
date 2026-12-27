// One more TILL on the same book, for `backup-schedule.test.mjs`: it looks a few times from the given moment on, as a scheduler does.
import { randomUUID } from 'node:crypto';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { runBackupStep } from '../../dist/core/data/backupSchedule.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { freshDeps } from '../api/support.mjs';

const [, , file, backupDir, start, at] = process.argv;
const deps = { ...freshDeps(), store: new SqliteStore({ location: file }), clock: { now: () => at }, ids: { next: (p) => `${p}_${randomUUID()}` }, backupDir };
const { id } = deps.store.db.prepare('SELECT id FROM workspace').get();
const ctx = makeContext(deps.store, { workspaceId: id, actor: 'system', clock: deps.clock, ids: deps.ids });
const seen = [];
const write = (verb, actor, input, dueOn) => {
  const r = getAction(verb).run({ ...deps, actor, backupDueOn: dueOn }, input);
  seen.push(r.ok ? 'made' : r.error);
  return r;
};
while (Date.now() < Number(start)) await new Promise((r) => setTimeout(r, 1));
for (let i = 0; i < 4; i += 1) {
  try {
    runBackupStep(ctx, write);
  } catch (e) {
    seen.push(`threw ${e.code ?? e.message}`);
  }
  await new Promise((r) => setTimeout(r, 50));
}
process.stdout.write(JSON.stringify(seen));
