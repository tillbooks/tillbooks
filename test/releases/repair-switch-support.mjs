/**
 * O01 §2e: a pretend computer with REAL PROCESSES for the switch of a repair. The old TILL is this checkout's own build
 * under the real guard; the new one is a package folder of its own: either this build again under the next version number
 * (`realPackage`, hard links, no copy), or a script of a few lines that misbehaves on purpose (`pretendPackage`). No npm,
 * no network, no person's folder: everything lies in one temporary folder. Books, names and figures are invented.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { readRepairState } from '../../dist/core/releases/repairState.js';
import { systemClock } from '../../dist/core/clock.js';
import { refuseUpgrade } from '../../dist/core/store/generation.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { mintWorkspace } from '../api/support.mjs';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const OLD = TILL_PACKAGE_VERSION;
export const FIX = `${TILL_PACKAGE_VERSION}.1`;
const P_SCRIPT = fileURLToPath(new URL('./repair-switch-p.mjs', import.meta.url));

export const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const alive = (/** @type {number | undefined} */ pid) => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A process nobody has waited for yet still answers a signal; it runs no more.
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return process.platform !== 'linux';
  }
};

/** Wait until `probe` gives something; fail loudly after `ms`. @template T @param {string} what @param {() => T | Promise<T>} probe */
export async function until(what, probe, ms = 12_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > end) assert.fail(`not in time: ${what}`);
    await sleep(20);
  }
}

/** The files of this build by hard link (a copy where the temporary folder is another disk), without maps and types. */
function linkTree(/** @type {string} */ from, /** @type {string} */ to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const a = join(from, entry.name);
    const b = join(to, entry.name);
    if (entry.isDirectory()) linkTree(a, b);
    else if (!/\.(?:map|d\.ts)$/.test(entry.name)) {
      try {
        linkSync(a, b);
      } catch {
        copyFileSync(a, b);
      }
    }
  }
}

/** This build as a package folder of its own, under `version`. */
export function realPackage(/** @type {string} */ dir, /** @type {string} */ version) {
  linkTree(join(ROOT, 'dist'), join(dir, 'dist'));
  linkTree(join(ROOT, 'bin'), join(dir, 'bin'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')), version }));
  return dir;
}

/**
 * A package folder whose `till up` is `body` (it has `say(message)`, `on(kind, fn)`, `note(line)`, `book`). Its `prove` command is an
 * honest one: it opens the copy read-only, counts, and answers as `version`.
 */
export function pretendPackage(/** @type {string} */ dir, /** @type {string} */ version, /** @type {string} */ body) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'dist', 'api'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tillbooks', type: 'module', version, till: { bookGeneration: SCHEMA_GENERATION } }));
  writeFileSync(
    join(dir, 'dist', 'api', 'repair-install-host.js'),
    `import { createRequire } from 'node:module';
const Database = createRequire(${JSON.stringify(join(ROOT, 'package.json'))})('better-sqlite3');
const db = new Database(process.argv[3], { readonly: true });
const entries = db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
db.close();
console.log(JSON.stringify({ version: ${JSON.stringify(version)}, entries }));
`,
  );
  writeFileSync(
    join(dir, 'bin', 'till.mjs'),
    `import { appendFileSync } from 'node:fs';
const note = (line) => appendFileSync(${JSON.stringify(join(dir, 'seen.txt'))}, line + '\\n');
const say = (m) => process.send(m, undefined, undefined, () => undefined);
const on = (kind, fn) => process.on('message', (m) => m.till === kind && fn(m));
const book = process.env.TILL_DB_PATH;
const version = ${JSON.stringify(version)};
note('pid ' + process.pid);
note('held by ' + process.env.TILL_HELD_BY);
process.on('disconnect', () => { note('channel closed'); });
setInterval(() => undefined, 1000);
${body}
`,
  );
  return dir;
}
export const seenOf = (/** @type {string} */ dir) => (existsSync(join(dir, 'seen.txt')) ? readFileSync(join(dir, 'seen.txt'), 'utf8').trim().split('\n') : []);
export const pidOf = (/** @type {string} */ dir) => Number(seenOf(dir).find((l) => l.startsWith('pid '))?.slice(4) ?? NaN);

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (s.address());
      s.close(() => resolve(port));
    });
  });
}

/** One book of this build with one invented company and three entries, built once; every computer gets a copy. */
const TEMPLATE_DIR = mkdtempSync(join(tmpdir(), 'till-switch-template-'));
const TEMPLATE = join(TEMPLATE_DIR, 'till.db');
/** The next id of this suite: a book already holds ids of the template's counter, so these are made anew. */
let made = 0;
const ids = { next: (/** @type {string} */ prefix) => `${prefix}_sw${(made += 1)}` };
const openBook = (/** @type {string} */ location) => new SqliteStore({ location, clock: systemClock, beforeUpgrade: refuseUpgrade('test') });
const depsOn = (/** @type {SqliteStore} */ store) => /** @type {any} */ ({ store, clock: systemClock, ids, actor: 'studio', embedder: true });
/** @param {any} deps @param {string} workspaceId @param {string} text */
function postOn(deps, workspaceId, text) {
  const accId = (/** @type {string} */ number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const said = /** @type {any} */ (getAction('post_entry'))?.run(deps, { workspaceId, date: '2026-11-05', source: 'manual', description: text, idempotencyKey: text, lines: [{ account: accId('1020'), debit: 4200 }, { account: accId('3200'), credit: 4200 }] });
  assert.equal(said.ok, true, JSON.stringify(said));
}
export const WS = (() => {
  const store = openBook(TEMPLATE);
  const deps = depsOn(store);
  const { workspaceId } = mintWorkspace(deps, 'Beispiel AG');
  for (const n of [1, 2, 3]) postOn(deps, workspaceId, `Beispiel ${n}`);
  store.close();
  return workspaceId;
})();
export const doneWithTemplate = () => rmSync(TEMPLATE_DIR, { recursive: true, force: true });

/** @param {{ limits?: Record<string, number>, drainMs?: number, execPath?: string, bin?: string, env?: Record<string, string> }} [o] */
export async function computer(o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-switch-'));
  const support = join(dir, 'support');
  mkdirSync(support);
  const book = join(dir, 'till.db');
  copyFileSync(TEMPLATE, book);
  const port = await freePort();
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: dir, TILL_SUPPORT_DIR: support, TILL_DB_PATH: book, TILL_BACKUP_DIR: join(dir, 'backups'), TILL_PORT: String(port), TILL_NO_OPEN: '1', TILL_STUDIO_DIR: join(dir, 'no-studio'), ...o.env };
  delete env.TILL_SUPERVISED;
  delete env.TILL_HOLD_FILE;
  delete env.TILL_HELD_BY;
  const config = { limits: { endMs: 400, passOnMs: 200, lockForMs: 500, lockEveryMs: 100, ...o.limits }, up: { drainMs: o.drainMs ?? 1500, studioDir: null }, ...(o.execPath === undefined ? {} : { execPath: o.execPath }) };
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  const c = {
    dir, support, book, port, env,
    url: `http://127.0.0.1:${port}`,
    err: '',
    /** @type {any[]} */
    said: [],
    p: /** @type {import('node:child_process').ChildProcess} */ (/** @type {unknown} */ (null)),
    /** How P ended, once it did. */
    end: /** @type {null | { code: number | null, signal: string | null }} */ (null),
    /** Start a process of TILL in a process group of its own (as a terminal's job), with a channel to this suite. */
    launch(/** @type {string[]} */ args, /** @type {Record<string, string>} */ extra = {}) {
      const child = spawn(process.execPath, args, { cwd: dir, env: { ...env, ...extra }, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      children.push(child);
      const grab = (/** @type {Buffer} */ d) => void (c.err += d.toString());
      child.stderr?.on('data', grab);
      child.stdout?.on('data', grab);
      child.on('message', (m) => void c.said.push(m));
      return child;
    },
    async start() {
      c.p = o.bin === undefined ? c.launch([P_SCRIPT, 'up'], { SWITCH_TEST: JSON.stringify(config) }) : c.launch([o.bin, 'up']);
      c.end = null;
      c.p.on('exit', (code, signal) => void (c.end = { code, signal }));
      await until(`the old TILL runs\n${c.err}`, () => (o.bin === undefined ? c.said.some((m) => m.up === true) : /REST at/.test(c.err)));
      return c;
    },
    /** @param {string} newDir @param {{ version?: string, id?: string, answerSeconds?: number, finalize?: any }} [r] */
    switch(newDir, r = {}) {
      /** @type {any} */
      const run = { id: r.id ?? 'run1', version: r.version ?? FIX, from: OLD, kind: r.finalize === undefined ? 'npx' : 'global', phase: 'switching', reason: null, startedAt: new Date().toISOString(), trigger: 'person', plannedAt: null, actor: 'studio', workspaceId: WS, newDir, answerSeconds: r.answerSeconds ?? 8, backup: null, finalBackup: null, finalize: r.finalize ?? null, steps: [{ at: new Date().toISOString(), step: 'handed_over' }], audited: 0 };
      c.p.send({ do: 'switch', run, book: { path: book, backupDir: join(dir, 'backups'), supportDir: support } });
    },
    ask: async (/** @type {string} */ what, /** @type {string} */ field) => {
      c.said = c.said.filter((m) => !(field in m));
      c.p.send({ do: what });
      return until(what, () => c.said.find((m) => field in m));
    },
    run: () => readRepairState(support).run,
    steps: () => (readRepairState(support).run?.steps ?? []).map((s) => s.step),
    reached: (/** @type {string} */ step) => until(`step ${step}, so far ${c.steps().join(' ')}\n${c.err}`, () => c.steps().includes(step)),
    /** /healthz of whoever answers on the port, or null. */
    health: async () => {
      try {
        return /** @type {any} */ (await (await fetch(`${c.url}/healthz`, { signal: AbortSignal.timeout(1000) })).json());
      } catch {
        return null;
      }
    },
    /** @param {string} verb @param {Record<string, unknown>} [input] */
    api: async (verb, input = {}) => {
      const key = readFileSync(join(support, 'studio.key'), 'utf8').trim();
      const res = await fetch(`${c.url}/api/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-till-studio-key': key }, body: JSON.stringify({ workspaceId: WS, ...input }) });
      return { status: res.status, body: /** @type {any} */ (await res.json()) };
    },
    lockPid: () => {
      try {
        return /** @type {number} */ (JSON.parse(readFileSync(join(support, 'up.lock'), 'utf8')).pid);
      } catch {
        return null;
      }
    },
    /** Another process posts an entry into the book, as an agent's own `till mcp` may at any moment. */
    post(/** @type {string} */ text) {
      const store = openBook(book);
      try {
        postOn(depsOn(store), WS, text);
      } finally {
        store.close();
      }
    },
    /** @param {string} sql @param {unknown[]} args */
    rows(sql, ...args) {
      const store = openBook(book);
      try {
        return /** @type {any[]} */ (store.db.prepare(sql).all(...args));
      } finally {
        store.close();
      }
    },
    /** Write into the book past TILL, for a state that only a crash leaves. @param {(db: any) => void} body */
    sql(body) {
      const store = openBook(book);
      try {
        body(store.db);
      } finally {
        store.close();
      }
    },
    entries: () => c.rows('SELECT description FROM journal_entry ORDER BY rowid').map((r) => r.description),
    audit: () => c.rows("SELECT action FROM audit_log WHERE entity_kind = 'install' ORDER BY rowid").map((r) => r.action.replace('repair_install_', '')),
    /** Ctrl-C in the terminal, or a service manager: the whole group hears it. */
    group: (/** @type {NodeJS.Signals} */ signal) => void process.kill(-(/** @type {number} */ (c.p.pid)), signal),
    ended: () => until(`the old process ends\n${c.err}`, () => c.end),
    /** The old TILL is what runs: it answers, its process holds the lock, and it takes writes. */
    async oldRuns() {
      await until(`the old TILL is back\n${c.err}`, async () => /opens again/.test(c.err) && (await c.health())?.ok === true && c.lockPid() === c.p.pid);
      assert.equal(c.end, null);
      assert.deepEqual(await c.health(), { ok: true });
    },
    async done() {
      // Only what this computer started: its process groups, and what they left.
      for (const child of children) {
        try {
          process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL');
        } catch {
          // Gone.
        }
      }
      await until('no process is left', () => children.every((child) => !alive(child.pid) && groupGone(/** @type {number} */ (child.pid))));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return c;
}

const groupGone = (/** @type {number} */ pid) => {
  try {
    process.kill(-pid, 0);
  } catch {
    return true;
  }
  if (process.platform !== 'linux') return false;
  // Only processes nobody has waited for yet may be left of the group.
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const [state, , group] = readFileSync(`/proc/${name}/stat`, 'utf8').split(') ')[1]?.split(' ') ?? [];
      if (Number(group) === pid && state !== 'Z') return false;
    } catch {
      // It ended in the meantime.
    }
  }
  return true;
};
