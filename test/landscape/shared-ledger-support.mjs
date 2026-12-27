/**
 * A small landscape for the "is this the same ledger file?" suites: a main ledger with two invented books, copy
 * environments, sessions opened on any path, and a control file a test can rewrite (an install made by an older TILL).
 * Everything lives in one temporary folder per world. Synthetic by construction.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { readLandscape, writeLandscape } from '../../dist/core/landscape/index.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
export const key = (p) => `sl-${p}-${++keys}`;
export const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
export function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}
export function refused(r, error, what) {
  assert.equal(r.ok, false, `${what}: let through`);
  assert.equal(r.error, error, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

/** The names of the books in a ledger file, or null when there is no file. */
export function books(path) {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT name FROM workspace ORDER BY name').all().map((r) => r.name);
  } finally {
    db.close();
  }
}

/** Does this disk treat two letter cases of a name as one (macOS by default)? */
export function foldsCase(dir) {
  writeFileSync(join(dir, 'Probe'), '');
  const folds = existsSync(join(dir, 'pROBE'));
  rmSync(join(dir, 'Probe'));
  return folds;
}

export function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-same-ledger-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const before = { TILL_DB_PATH: process.env.TILL_DB_PATH, TILL_SUPPORT_DIR: process.env.TILL_SUPPORT_DIR };
  process.env.TILL_DB_PATH = mainDb;
  process.env.TILL_SUPPORT_DIR = join(dir, 'support');
  const stores = [];
  const open = (location) => {
    const store = new SqliteStore({ location, clock: fixedClock(AT) });
    stores.push(store);
    return store;
  };
  let n = 0;
  const deps = {
    store: open(mainDb),
    clock: fixedClock(AT),
    ids: { next: (prefix) => `${prefix}_sl${++n}` },
    actor: 'studio',
    supportDir: join(dir, 'support'),
    backupDir: join(dir, 'backups'),
    embedder: /** @type {true} */ (true),
  };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  const envs = join(deps.supportDir, 'environments');
  const envDb = (name) => join(envs, name, 'till.db');
  const environments = () => readLandscape(deps.supportDir).environments;
  const w = {
    dir,
    deps,
    a,
    b,
    mainDb,
    envs,
    envDb,
    environments,
    /** A raw copy of `source` made by the person. */
    copy: (name, source = 'main', rank = 35) =>
      must(run(deps, 'studio', 'env_create', { workspaceId: a, name, policy: 'copy', source, sanitize: 'raw', tierRank: rank, confirmed: true, idempotencyKey: key('cp') }), `copy ${name}`),
    /** An environment with an empty ledger of its own. */
    empty: (name, rank = 30) =>
      must(run(deps, 'studio', 'env_create', { workspaceId: a, name, policy: 'synthetic', seed: 'minimal', tierRank: rank, confirmed: true, idempotencyKey: key('em') }), `empty ${name}`),
    /** The folder of environment `name` IS the folder of `of`: two records, one file, on every platform. */
    share: (name, of) => symlinkSync(join(envs, of), join(envs, name)),
    /** Rewrite the control file, as an install of an older TILL may stand. */
    rewrite: (change) => {
      const file = readLandscape(deps.supportDir);
      writeLandscape(deps.supportDir, { version: 1, environments: change(file.environments), active: file.active }, { at: AT, actor: 'test', action: 'fixture', target: 'landscape', outcome: 'fixture' }, file.audit_head);
    },
    /** A session on the ledger at `path`; `next` is what a NEW session would open (default: the same path). */
    session: (path, next = path) => {
      process.env.TILL_DB_PATH = next;
      return { ...deps, store: open(path) };
    },
    /** Act with the path a new session would open set to `path`. */
    at: (path, act) => {
      const now = process.env.TILL_DB_PATH;
      process.env.TILL_DB_PATH = path;
      try {
        return act();
      } finally {
        process.env.TILL_DB_PATH = now;
      }
    },
    done: () => {
      for (const s of stores) s.close();
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return w;
}
