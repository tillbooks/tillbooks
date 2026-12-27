/**
 * D253 rebuild (D259): A MASKED COPY IS A WORKING BOOK. Every READ verb of the registry runs on the synthetic book
 * and on its masked copy with the same minimal input; a verb that answers on the book (a result or a named refusal)
 * must not answer `unexpected_error` on the copy. A masked value the engine cannot parse (a JSON key it reads that
 * the walk replaced, an enum it reads that was tokenised) shows here as a crash on the copy alone. The differential
 * keeps a verb that already fails on the book out of the count. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

import { ACTIONS } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { fixedClock } from '../../dist/core/clock.js';
import { envCopy } from '../../dist/core/landscape/index.js';
import { AT, landscape, must } from './d253-book.mjs';

/** Every read verb's answer code on the book at `dbPath`: `ok`, a refusal code, or `threw`. */
function readAnswers(dbPath) {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location: dbPath, clock });
  try {
    const ws = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
    const deps = { store, clock, ids: systemIdGen, actor: 'studio' };
    const out = {};
    for (const a of ACTIONS) {
      if (a.kind !== 'read') continue;
      let res;
      try {
        res = a.run(deps, { workspaceId: ws });
      } catch (e) {
        out[a.name] = `threw: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160);
        continue;
      }
      if (res !== null && typeof res === 'object' && typeof res.then === 'function') continue; // async reads: not here
      out[a.name] = res?.ok === true ? 'ok' : res?.error === 'unexpected_error' ? `unexpected_error: ${String(res.message ?? '').slice(0, 140)}` : String(res?.error);
    }
    return out;
  } finally {
    store.close();
  }
}

/** The return of the quarter that holds the reversal of a sale of the old rate (it reads `journal_entry.reversed_day`). */
function returnOf(dbPath) {
  const clock = fixedClock(AT);
  const store = new SqliteStore({ location: dbPath, clock });
  try {
    const workspaceId = store.db.prepare('SELECT id FROM workspace ORDER BY rowid DESC LIMIT 1').get().id;
    const r = ACTIONS.find((a) => a.name === 'vat_return').run({ store, clock, ids: systemIdGen, actor: 'studio' }, { workspaceId, periodStart: '2024-01-01', periodEnd: '2024-03-31' });
    return r.ok ? r.lines.filter((l) => l.rateBp !== null && l.baseMinor !== 0).map((l) => [l.code, l.rateBp]) : r.error;
  } finally {
    store.close();
  }
}

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`${level}: every read verb that answers on the book answers on its masked copy`, () => {
    const l = landscape();
    try {
      const book = readAnswers(l.srcPath);
      must(envCopy(l.deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: level, confirmed: true }), 'env_copy');
      const copy = readAnswers(l.dstPath);
      assert.deepEqual([returnOf(l.srcPath), returnOf(l.dstPath)], [[['302', 770]], [['302', 770]]], 'the return of a reversed old sale');
      const broken = Object.keys(copy).filter((verb) => /^(unexpected_error|threw)/.test(copy[verb]) && !/^(unexpected_error|threw)/.test(book[verb] ?? ''));
      assert.ok(Object.keys(book).length > 100, `the sweep ran ${Object.keys(book).length} read verbs`);
      assert.deepEqual(
        broken.map((v) => `${v}: ${copy[v]}`),
        [],
        'a read verb crashes on the masked copy only',
      );
    } finally {
      rmSync(l.dir, { recursive: true, force: true });
    }
  });
}
