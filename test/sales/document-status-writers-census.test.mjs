// @ts-check
/**
 * THE CENSUS OF `document.status` WRITERS (K0 fix-transition-race, configuration benchmark finding F1 and D1).
 *
 * `document.status` had eight writers, two of them without a prior-status predicate, so two processes on one book
 * (D12) could both move one document. Every write of the status now goes through ONE guarded helper,
 * `src/core/sales/documentStatusWrite.ts` (`... AND status = ?`, refusal `status_changed`). This suite reads every
 * statement in `src/` that writes the `document` table and holds it to a written list: a new statement that writes
 * `status` anywhere but the helper fails here, by file, with the statement quoted.
 *
 * The list, and why each entry may stand:
 *  - the helper: the one guarded UPDATE (status plus the issue's stamps) and the one guarded draft DELETE;
 *  - `document.ts`: three INSERTs, the births (a draft from `createDocument`, a draft target of a conversion, and a
 *    migrated open item born `issued` or `settled`, G21). A birth has no prior status to race;
 *  - `migrations.ts`: the one data migration that closed quotes with sales orders (accepted to converted), run
 *    on the raw handle at open, before any verb, already guarded on `AND status = 'accepted'`;
 *  - every other UPDATE of `document` sets columns that are not `status`; two build their SET list at run time, and
 *    their pushed columns are read here and must not name `status`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HELPER = 'src/core/sales/documentStatusWrite.ts';
const DOOR = 'src/core/customization/process/statusDoor.ts';

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * Every statement in `src/` that writes the `document` table (not `document_line`, `document_status_history`, ...).
 * @returns {{ file: string; kind: 'insert' | 'delete' | 'update'; text: string; setsStatus: boolean | 'dynamic' }[]}
 */
function writers() {
  const found = [];
  const WRITE = /\b(UPDATE(?:\s+OR\s+\w+)?|INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM)\s+document\b(?![_\w])/gi;
  for (const abs of walk(join(ROOT, 'src'))) {
    const file = relative(ROOT, abs).split('\\').join('/');
    const src = readFileSync(abs, 'utf8');
    for (const m of src.matchAll(WRITE)) {
      const verb = (m[1] ?? '').toUpperCase();
      /** @type {'update' | 'delete' | 'insert'} */
      const kind = verb.startsWith('UPDATE') ? 'update' : verb.startsWith('DELETE') ? 'delete' : 'insert';
      const rest = src.slice(m.index ?? 0, (m.index ?? 0) + 600);
      const end = rest.search(/\bWHERE\b|[`'"]\s*\)/);
      const text = rest.slice(0, end === -1 ? 200 : end).replace(/\s+/g, ' ').trim();
      /** @type {boolean | 'dynamic'} */
      let setsStatus = false;
      if (kind === 'update') setsStatus = /\$\{/.test(text) ? 'dynamic' : /\bstatus\s*=/.test(text);
      found.push({ file, kind, text, setsStatus });
    }
  }
  return found;
}

test('every statement that writes document.status is the guarded helper, a birth, or the one guarded data migration', () => {
  const all = writers();
  const statusWriters = all.filter((w) => w.kind === 'update' && w.setsStatus === true);
  const outsideHelper = statusWriters.filter((w) => w.file !== HELPER && w.file !== 'src/core/store/migrations.ts');
  assert.deepEqual(
    outsideHelper.map((w) => `${w.file}: ${w.text}`),
    [],
    `document.status is written outside ${HELPER}: route the write through moveDocumentStatus / tryMoveDocumentStatus`,
  );
  const migration = statusWriters.filter((w) => w.file === 'src/core/store/migrations.ts');
  assert.equal(migration.length, 1, 'the one data migration that writes document.status');
  // The migration statement is read in full (its WHERE included) to prove it is guarded on the prior status.
  const migrationSrc = readFileSync(join(ROOT, 'src/core/store/migrations.ts'), 'utf8');
  assert.match(migrationSrc, /UPDATE document SET status = 'converted' WHERE workspace_id = \? AND id = \? AND status = 'accepted'/);
});

test('the helper hands every move to the status door, which writes one guarded statement and deletes only drafts', () => {
  // K6 (G24 US-G24.18): the helper is an adapter over the ONE status door; the door's statements are generic over
  // the family table and are held by `test/customization/status-door-census.test.mjs` as well.
  const src = readFileSync(join(ROOT, HELPER), 'utf8');
  assert.match(src, /tryMoveStatus\(ctx, \{/, 'the helper moves through the door');
  assert.match(src, /deleteDraftRow\(ctx, 'document', /, 'the helper deletes drafts through the door');
  assert.doesNotMatch(src.replace(/^\s*(\*|\/\/|\/\*).*$/gm, ''), /prepare\(/, 'the helper prepares no statement of its own');
  const door = readFileSync(join(ROOT, DOOR), 'utf8');
  const updates = [...door.matchAll(/prepare\(`UPDATE \$\{def\.table\} SET[^`]*`/g)].map((m) => m[0]);
  assert.equal(updates.length, 1, 'one UPDATE in the door');
  assert.match(updates[0] ?? '', /WHERE workspace_id = \? AND id = \? AND status = \?`$/, 'guarded on the from-status, tenant-scoped');
  const deletes = [...door.matchAll(/DELETE FROM \$\{def\.table\}[^`]*`/g)].map((m) => m[0]);
  assert.deepEqual(deletes, ["DELETE FROM ${def.table} WHERE workspace_id = ? AND id = ? AND status = 'draft'`"]);
});

test('no DELETE of a document row outside the helper, and the births are the three known INSERTs', () => {
  const all = writers();
  assert.deepEqual(
    all.filter((w) => w.kind === 'delete' && w.file !== HELPER).map((w) => `${w.file}: ${w.text}`),
    [],
    'a document row is deleted only by deleteDraftDocument',
  );
  const births = all.filter((w) => w.kind === 'insert').map((w) => w.file);
  assert.deepEqual(births, ['src/core/sales/document.ts', 'src/core/sales/document.ts', 'src/core/sales/document.ts'], 'the three births: createDocument, a conversion target, a migrated open item');
});

test('an UPDATE with a SET list built at run time never pushes status', () => {
  const dynamic = writers().filter((w) => w.setsStatus === 'dynamic' && w.file !== HELPER);
  assert.deepEqual(
    dynamic.map((w) => w.file).sort(),
    ['src/core/sales/document.ts', 'src/core/sales/quotes.ts'],
    'the known dynamic-SET writers (updateDocument, the quote column patch); a new one is reviewed here',
  );
  for (const file of new Set(dynamic.map((w) => w.file))) {
    const src = readFileSync(join(ROOT, file), 'utf8');
    assert.doesNotMatch(src, /sets\.push\([^)]*['"`]status\s*=/, `${file} pushes status into a dynamic SET`);
  }
});

test('every status write in the engine calls the helper: the census of call sites', () => {
  /** @type {Record<string, number>} */
  const calls = {};
  for (const abs of walk(join(ROOT, 'src'))) {
    const file = relative(ROOT, abs).split('\\').join('/');
    if (file === HELPER) continue;
    const n = [...readFileSync(abs, 'utf8').matchAll(/\b(?:moveDocumentStatus|tryMoveDocumentStatus|deleteDraftDocument)\(/g)].length;
    if (n > 0) calls[file] = n;
  }
  assert.deepEqual(calls, {
    // transitionDocument: cancel, issue, the plain move, the draft delete; markConverted.
    'src/core/sales/document.ts': 5,
    // A14's derived payment status (writeDocumentStatus).
    'src/core/payments/payment.ts': 1,
  });
});
