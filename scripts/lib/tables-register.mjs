// The reviewed register of the Studio's tables (D311), one file per surface folder in `test/style/tables-register/`,
// so that people who move different modules never edit the same file. Read by the census and by the guard test.
//
//   "<id from scripts/lib/tables-scan.mjs>": {
//     "what":  what the table shows,
//     "role":  main | report | detail | editor | preview | statement | state,
//     "todo":  move   still to move onto the shared list (sort, filter, widths, columns)
//              widths still to move onto DataTable for its widths alone: its order has a meaning
//              keep   a reviewed exception, `why` says the reason
//              done   moved,
//     "loads": all | paged ... | cut ... : whether every row reaches the browser,
//     "why":   the reason, or how to move it
//   }
//
// An id ending in `:seen` names a list the scanner cannot see (its row lives in another file, or has few parts): the text
// before it must still stand in the file.
//
// WHO MOVES WHAT: `_lanes.json` gives every surface folder its lane (docs/ux/design-kit/BRIEF-87.md), and
// `_open/<lane>.json` lists what that lane still has to move, one line per table. A lane only takes out its own lines;
// `node scripts/tables-census.mjs --tidy` does it and sets the entries to `done`.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const REGISTER_DIR = 'test/style/tables-register';
export const ROLES = ['main', 'report', 'detail', 'editor', 'preview', 'statement', 'state'];
export const TODOS = ['move', 'widths', 'keep', 'done'];

/** Every entry, with the surface folder whose file holds it. */
export function readRegister(repo) {
  const out = new Map();
  for (const name of readdirSync(join(repo, REGISTER_DIR)).sort()) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    for (const [id, entry] of Object.entries(JSON.parse(readFileSync(join(repo, REGISTER_DIR, name), 'utf8')))) {
      out.set(id, { id, surface: name.slice(0, -'.json'.length), ...entry });
    }
  }
  return out;
}

const json = (repo, name) => JSON.parse(readFileSync(join(repo, REGISTER_DIR, name), 'utf8'));
const openFile = (lane) => `_open/${lane.replaceAll(' ', '-')}.json`;

/** Every lane with its surface folders. */
export const readLanes = (repo) => json(repo, '_lanes.json');

/** Which lane a surface folder belongs to; a folder nobody listed is the audit session's. */
export const laneOf = (lanes, surface) => Object.keys(lanes).find((lane) => lanes[lane].includes(surface)) ?? 'audit session';

/** The ids each lane still has to move. */
export function readOpen(repo) {
  return new Map(Object.keys(readLanes(repo)).map((lane) => [lane, json(repo, openFile(lane))]));
}

/** Whether a list named by hand still stands in its file. */
export function seenByHand(repo, id) {
  const at = id.slice(0, -':seen'.length);
  const hash = at.indexOf('#');
  const file = join(repo, 'app/src', at.slice(0, hash));
  return existsSync(file) && readFileSync(file, 'utf8').includes(at.slice(hash + 1));
}

/**
 * What is wrong between the source and the register, as sentences a builder can act on; empty when every table is either on
 * the shared list, on its lane's list of tables still to move, or a reviewed exception.
 *
 * @param {{ scanned: readonly any[], register: Map<string, any>, open: Map<string, readonly string[]>, lanes: Record<string, string[]>, seen: (id: string) => boolean }} input
 */
export function tableFindings({ scanned, register, open, lanes, seen }) {
  const found = [];
  const byId = new Map(scanned.map((t) => [t.id, t]));
  const tidy = 'run `node scripts/tables-census.mjs --tidy`';
  for (const t of scanned) {
    if (register.has(t.id) || isShared(t)) continue;
    found.push(`${t.id} (line ${t.line}): a table without head sorting and filtering. Build it with useTableList (docs/ux/tables-howto.md), or enter it as "keep" with its reason in ${REGISTER_DIR}/.`);
  }
  for (const [lane, ids] of open) {
    for (const id of ids) {
      const entry = register.get(id);
      if (entry === undefined || (entry.todo !== 'move' && entry.todo !== 'widths')) found.push(`${id}: still in ${REGISTER_DIR}/${openFile(lane)}, take the line out (${tidy}).`);
    }
  }
  for (const entry of register.values()) {
    const { id, todo, why } = entry;
    const table = byId.get(id);
    if (!(id.endsWith(':seen') ? seen(id) : table !== undefined)) {
      found.push(`${id}: no such table any more, take it out of the register (${tidy}).`);
      continue;
    }
    if (!TODOS.includes(todo) || !ROLES.includes(entry.role)) found.push(`${id}: "todo" is one of ${TODOS.join(', ')}, "role" one of ${ROLES.join(', ')}.`);
    if (typeof entry.what !== 'string' || entry.what.trim() === '') found.push(`${id}: say what it shows ("what").`);
    if (todo === 'keep' && (typeof why !== 'string' || why.trim().length < 12)) found.push(`${id}: an exception needs its reason ("why").`);
    const lane = laneOf(lanes, entry.surface);
    if ((todo === 'move' || todo === 'widths') && !(open.get(lane) ?? []).includes(id)) found.push(`${id}: the tables still to move only get fewer, a new one cannot join ${openFile(lane)}.`);
    if (todo === 'move' && table?.list === true) found.push(`${id}: it is on the shared list now (${tidy}).`);
    if (todo === 'widths' && table?.kind === 'datatable') found.push(`${id}: it is a DataTable now and has its widths, set "todo" to "keep" with the reason why its order stays, and take its line out of ${openFile(lane)}.`);
    if (todo === 'done' && table !== undefined && !isShared(table)) found.push(`${id}: entered as moved, but it neither sorts nor filters in its heads.`);
  }
  return found;
}

/**
 * Brings the register in line with the source after a move: a table now on the shared list becomes `done`, one that is gone
 * leaves the register, and both leave their lane's open list. Only files with a change are written. Answers what it did.
 */
export function tidyRegister(repo, scanned) {
  const byId = new Map(scanned.map((t) => [t.id, t]));
  const did = [];
  const closed = new Set();
  const write = (name, value) => writeFileSync(join(repo, REGISTER_DIR, name), `${JSON.stringify(value, null, 2)}\n`);
  for (const surface of new Set([...readRegister(repo).values()].map((e) => e.surface))) {
    const own = json(repo, `${surface}.json`);
    let changed = false;
    for (const [id, entry] of Object.entries(own)) {
      const table = byId.get(id);
      const gone = id.endsWith(':seen') ? !seenByHand(repo, id) : table === undefined;
      if (gone) {
        delete own[id];
        did.push(`gone   ${id}`);
        changed = true;
      } else if (entry.todo === 'move' && table?.list === true) {
        entry.todo = 'done';
        did.push(`moved  ${id}`);
        changed = true;
      }
      if (gone || entry.todo === 'done' || entry.todo === 'keep') closed.add(id);
    }
    if (changed) write(`${surface}.json`, own);
  }
  for (const [lane, ids] of readOpen(repo)) {
    const left = ids.filter((id) => !closed.has(id));
    if (left.length !== ids.length) write(openFile(lane), left);
  }
  return did;
}

/** The shared list, or an own list behind the shared head (Bank's lines, Artikel). */
function isShared(table) {
  return table.list === true || table.head === true;
}
