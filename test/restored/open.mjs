// BOOKS THAT A PUBLISHED RELEASE WROTE AND RESTORED, opened by this build.
//
// Up to 1.0.0-beta.11 a restore copied every table without an order of its own, so the new company holds its rows in
// the order of some index: the lines of a journal entry sorted by account, the overrides of a settlement by event id,
// the links of an order line by a random id. Those releases never read the place of a row. This build does not either,
// and the suites beside this file hold that: the company and its restored copy answer the same.
//
// The books in `books/` were written by the published release itself (the npm package), through its verbs, then backed
// up and restored by it. Every name and amount is invented and the books play in 2031 and later, so no date in them can
// stand in anybody's real books. They are stored as SQL text, like the release books of `test/upgrade/books/`.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { restoreBook } from '../upgrade/lib/book-sql.mjs';

const BOOKS = new URL('./books/', import.meta.url);

/** The note beside a book: which release wrote it, the company and its restored copy. */
export function noteOf(name) {
  return JSON.parse(readFileSync(new URL(`${name}.json`, BOOKS), 'utf8'));
}

/**
 * The book as the release left it, in a file of its own, opened by this build (which takes it to its generation).
 * `run(workspaceId, verb, input)` calls a verb as the Studio does; `both(verb, input)` asks the company and its copy.
 */
export function openBook(name, t, now = '2032-06-01T08:00:00.000Z') {
  const note = noteOf(name);
  const dir = mkdtempSync(join(tmpdir(), 'till-restored-'));
  const file = join(dir, 'book.sqlite');
  const raw = new Database(file);
  restoreBook(raw, gunzipSync(readFileSync(new URL(`${name}.sql.gz`, BOOKS))).toString('utf8'));
  raw.close();
  let at = Date.parse(now);
  const clock = { now: () => new Date((at += 1000)).toISOString() };
  const store = new SqliteStore({ clock, location: file });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock, ids: systemIdGen, actor: 'studio' };
  const run = (workspaceId, verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const companies = [note.original, note.restored];
  return { note, store, db: store.db, deps, run, companies, both: (verb, input) => companies.map((ws) => run(ws, verb, input)) };
}

const ID = /[a-z][a-z0-9_]*_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** An answer without what differs in any copy: the ids a restore gives anew, under the named keys and inside any text. */
export function withoutIds(answer, keys = ['entryId', 'reversesEntryId', 'id']) {
  return JSON.parse(JSON.stringify(answer, (k, v) => (v === null ? v : keys.includes(k) ? '#' : typeof v === 'string' ? v.replace(ID, '#') : v)));
}
