// @ts-check
/**
 * D278.7, M01 US-M01.9: THE INSTANCE TABLE HAS ONE DOOR. Only `src/core/instance/` names an instance table by SQL,
 * and no instance key sits in the workspace registry. Each guard is re-proved on a synthetic mutant, so it never
 * concludes from silence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

import { INSTANCE_TABLES, INSTANCE_SETTINGS } from '../../dist/core/instance/index.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const rel = (/** @type {string} */ p) => relative(ROOT, p).split('\\').join('/');

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|mjs|js)$/.test(p) ? [p] : [];
  });
}

const NAMES = new RegExp(`\\b(${INSTANCE_TABLES.join('|')})\\b`);

/** Files outside the instance folder whose source names an instance table. */
export function strayNamers(/** @type {{ rel: string, source: string }[]} */ files) {
  return files.filter((f) => !f.rel.startsWith('src/core/instance/') && NAMES.test(f.source)).map((f) => f.rel);
}

test('only src/core/instance/ names an instance table in src/', () => {
  const files = walk(join(ROOT, 'src')).map((f) => ({ rel: rel(f), source: readFileSync(f, 'utf8') }));
  assert.deepEqual(strayNamers(files), []);
});

test('bite: a company file that reads instance_setting is named', () => {
  const forged = [{ rel: 'src/core/settings/settings.ts', source: "db.prepare('SELECT value_json FROM instance_setting WHERE key = ?')" }];
  assert.deepEqual(strayNamers(forged), ['src/core/settings/settings.ts']);
});

test('every instance table exists on a fresh file, without workspace_id and without a reference to a workspace', () => {
  const store = new SqliteStore();
  for (const t of INSTANCE_TABLES) {
    const cols = store.db.prepare(`PRAGMA table_info(${t})`).all();
    assert.ok(cols.length > 0, `${t} exists`);
    assert.equal(cols.some((/** @type {any} */ c) => c.name === 'workspace_id'), false);
    assert.equal(store.db.prepare(`PRAGMA foreign_key_list(${t})`).all().length, 0);
  }
  const named = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'instance\\_%' ESCAPE '\\'").all().map((/** @type {any} */ r) => r.name);
  for (const t of named) assert.ok(INSTANCE_TABLES.includes(t), `${t} is listed in INSTANCE_TABLES`);
  store.close();
});

test('no instance key is in the workspace registry, and every instance key is instance.<name>', () => {
  const workspaceKeys = new Set(SETTINGS.map((/** @type {any} */ s) => s.key));
  for (const def of INSTANCE_SETTINGS) {
    assert.match(def.key, /^instance\./);
    assert.equal(workspaceKeys.has(def.key), false, `${def.key} must not be a workspace setting`);
  }
  assert.equal(SETTINGS.some((/** @type {any} */ s) => s.key.startsWith('instance.')), false);
});
