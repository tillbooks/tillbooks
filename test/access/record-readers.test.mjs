/**
 * A24: who reads every record of a kind (`RECORD_LISTS`, `src/core/access/recordReaders.ts`).
 *
 * A count of records is told only to who may read them all, and that depends on what the kind's own list leaves out. So
 * every kind says which verb lists it and whether that list narrows itself, and this file reads the source of the lists: a
 * list that starts to look at who is asking, without saying so there, is red here the day it does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ACTIONS } from '../../dist/api/registry.js';
import { RECORD_LISTS, assertEveryEntityKindHasARecordList } from '../../dist/core/access/recordReaders.js';
import { ENTITY_KINDS, ENTITY_KIND_IDS } from '../../dist/core/customization/index.js';
import { freshDeps } from '../api/support.mjs';

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'core');

/**
 * Lists that look at the caller and still show every row. The reason is what a reviewer checked; a list that is not here and
 * not marked `narrowed` fails.
 */
const SHOWS_EVERY_ROW = {
  employee: 'the right only adds what a person is still owed; no row is left out',
  payroll_handoff: 'the rights mask the amounts of a handoff; no row is left out',
  goods_receipt: 'asks for the read right of the whole list and refuses without it',
  po: 'asks for the read right of the whole list and refuses without it',
  global_search: 'the search leaves out kinds a caller may not read, and has no records of its own to count',
};

const ASKS_WHO = /ctx\.(actor|subject|capabilities)\b|\bholds\(|\bownEmployeeId\(|\b\w+Scope\(|\bwidensList\(|\brequireSelf\(/;

/** Every function of the core that applies a saved view of a kind: the kind's list. */
function lists() {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));
  const found = [];
  const all = files(CORE);
  const everything = all.map((file) => readFileSync(file, 'utf8')).join('\n');
  for (const file of all) {
    const source = readFileSync(file, 'utf8').split('\n');
    source.forEach((line, at) => {
      const named = /applySavedView\(\s*ctx, (?:'([a-z_]+)'|([A-Z_]+))/.exec(line);
      if (named === null) return;
      const kind = named[1] ?? (everything.match(new RegExp(`\\b${named[2]} = '([a-z_]+)'`))?.[1] ?? named[2]);
      // A saved view over something that is no registered kind (the cash book) has no own fields to count.
      if (named[1] === undefined && !ENTITY_KIND_IDS.includes(kind)) return;
      let from = at;
      while (from > 0 && !/^(export )?(async )?function /.test(source[from])) from -= 1;
      let to = at;
      while (to < source.length && !/^}/.test(source[to])) to += 1;
      const body = source.slice(from + 1, to).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
      found.push({ kind, where: `${path.relative(CORE, file)}:${from + 1}`, asksWho: body.some((l) => ASKS_WHO.test(l)) });
    });
  }
  return found;
}

test('every kind of record says which verb lists it, a read that exists, and no other kind is named', () => {
  assert.deepEqual(Object.keys(RECORD_LISTS).sort(), [...ENTITY_KIND_IDS].sort());
  const reads = new Set(ACTIONS.filter((a) => a.kind === 'read').map((a) => a.name));
  assert.deepEqual(Object.entries(RECORD_LISTS).filter(([, l]) => !reads.has(l.verb)).map(([k, l]) => `${k}: ${l.verb}`), []);
});

test('BITES: a kind registered without its list stops the load', () => {
  assert.throws(() => assertEveryEntityKindHasARecordList([...ENTITY_KINDS, { kind: 'a_kind_of_tomorrow' }]), /a_kind_of_tomorrow/);
});

test('a list that looks at who is asking is marked as narrowed, or shows every row for a written reason', () => {
  const all = lists();
  assert.ok(all.length >= 30, `the scan found ${all.length} lists`);
  for (const kind of ['absence', 'expense_claim', 'inbox_item', 'migration_map_template']) assert.ok(all.some((l) => l.kind === kind && l.asksWho), `the scan sees that the list of ${kind} asks who`);
  const silent = all.filter((l) => l.asksWho && RECORD_LISTS[l.kind]?.narrowed === undefined && SHOWS_EVERY_ROW[l.kind] === undefined).map((l) => `${l.kind} (${l.where})`);
  assert.deepEqual(silent, [], 'mark it `narrowed` in RECORD_LISTS, or say here why it shows every row');
  assert.deepEqual(Object.keys(SHOWS_EVERY_ROW).filter((k) => RECORD_LISTS[k] === undefined || RECORD_LISTS[k].narrowed !== undefined || !all.some((l) => l.kind === k && l.asksWho)), [], 'a reason nothing needs any more');
});

test('the column that says whose a row is exists on the table of its kind', () => {
  const { store } = freshDeps();
  for (const [kind, list] of Object.entries(RECORD_LISTS)) {
    if (list.narrowed === undefined) continue;
    const def = ENTITY_KINDS.find((k) => k.kind === kind);
    const columns = store.db.prepare(`PRAGMA table_info(${def.table})`).all().map((c) => c.name);
    assert.ok(columns.includes(list.narrowed.own.column), `${kind}: ${list.narrowed.own.column}`);
  }
});
