// The host of `open-book-locks.test.mjs`: one TILL program that has a book open, runs ONE act that copies or reads
// that book, lets a SECOND program open and close the same book, books once more, and is killed. Invented data only.
// Usage: node open-book-host.mjs <empty folder> <act>. It prints one JSON line and then kills itself.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , dir, act] = process.argv;
Object.assign(process.env, { TILL_SUPPORT_DIR: dir, TILL_DB_PATH: join(dir, 'till.db'), HOME: dir });

const dist = new URL('../../dist/', import.meta.url);
const load = (path) => import(new URL(path, dist));
const { SqliteStore } = await load('core/store/sqlite-store.js');
const { systemClock } = await load('core/clock.js');
const { systemIdGen } = await load('core/ids.js');
const { getAction } = await load('api/registry.js');

const book = join(dir, 'till.db');
const store = new SqliteStore({ location: book });
const deps = {
  store,
  clock: systemClock,
  ids: systemIdGen,
  actor: 'studio',
  embedder: true,
  supportDir: dir,
  backupDir: join(dir, 'backups'),
  identitySource: 'local_client',
  localFiles: { home: dir },
};

let keys = 0;
const call = (verb, input) => getAction(verb).run(deps, input);
const must = (verb, input) => {
  const r = call(verb, input);
  if (!r.ok) throw new Error(`${verb}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
};
const workspaceId = must('create_workspace', { name: 'Nordlicht Probe AG', idempotencyKey: 'ws' }).workspaceId;
const at = (verb, input = {}) => must(verb, { workspaceId, idempotencyKey: `k${(keys += 1)}`, ...input });
/** One balanced booking: cash to the bank. */
const post = () =>
  at('post_entry', {
    date: new Date().toISOString().slice(0, 10),
    source: 'manual',
    description: 'Einzahlung',
    lines: [
      { account: '1020', debit: 10000, credit: 0 },
      { account: '1000', debit: 0, credit: 10000 },
    ],
  });

const envCreate = (name) => ({ name, policy: 'copy', source: 'main', sanitize: 'raw', retainSecrets: false, confirmed: true });
const envDir = () => join(dir, 'environments');
const backup = () => at('create_backup');

/** Every act that copies, exports or reads the book that this very program has open. */
const ACTS = {
  nothing: () => {},
  env_create_copy: () => at('env_create', envCreate('probe')),
  env_copy_instance: () => {
    emptyTarget();
    at('env_copy', { source: 'main', target: 'probe', scope: 'instance', sanitize: 'raw', confirmed: true, force: true });
  },
  env_copy_mandate: () => {
    emptyTarget();
    at('env_copy', { source: 'main', target: 'probe', scope: `mandate:${workspaceId}`, sanitize: 'raw', confirmed: true, force: true });
  },
  create_backup: () => backup(),
  verify_backup: () => at('verify_backup', { source: backup().artifactRef }),
  restore_backup: () => at('restore_backup', { source: backup().artifactRef, newWorkspaceName: 'Zweite Probe AG', confirmed: true }),
  export_workspace: () => at('export_workspace'),
  pre_upgrade_copy: async () => {
    const { backupBeforeUpgrade } = await load('core/store/pre-upgrade-backup.js');
    // The book is at this build's generation, so the copy is taken, looked at and dropped again.
    backupBeforeUpgrade(book, 1, { backupDir: join(dir, 'backups'), env: {}, log: () => {} });
  },
};

/** A test system that is no copy, so the copy into it is the only act that touches the open book. */
function emptyTarget() {
  at('env_create', { name: 'probe', policy: 'live', confirmed: true });
}

const countElsewhere = () =>
  Number(
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { SqliteStore } from ${JSON.stringify(new URL('core/store/sqlite-store.js', dist).href)};
       const s = new SqliteStore({ location: ${JSON.stringify(book)} });
       process.stdout.write(String(s.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n));
       s.close();`,
    ]).toString(),
  );
const countHere = () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;

if (!(act in ACTS)) throw new Error(`no act ${act} in ${fileURLToPath(import.meta.url)}`);
mkdirSync(join(dir, 'backups'), { recursive: true });
post();
await ACTS[act]();
const before = countHere();
const elsewhere = countElsewhere();
const walKept = existsSync(`${book}-wal`);
post();
const line = { before, elsewhere, walKept, here: countHere(), copies: existsSync(envDir()) ? readdirSync(envDir()).length : 0 };
process.stdout.write(`${JSON.stringify(line)}\n`, () => process.kill(process.pid, 'SIGKILL'));
