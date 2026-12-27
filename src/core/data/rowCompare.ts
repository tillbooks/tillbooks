/**
 * Two files of the same books, row against row (spec G04 §0d, paper `docs/planning/lane-rulings/backups-comparison.md`).
 *
 * A row is one record of one table, found by its key and compared by its columns as SQLite holds them. Nothing is composed
 * over several rows, so the order in which a file holds them can never read as a change.
 */
import type { Database } from 'better-sqlite3';

/** The snapshot could not be read: the backup's fault, never to be mixed up with one of the open books. */
export class SnapshotUnreadable extends Error {}
export function ofSnapshot<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new SnapshotUnreadable();
  }
}

export interface Column {
  name: string;
  pk: number;
  dflt_value: string | null;
}
export const columnsOf = (db: Database, table: string): Column[] => db.pragma(`table_info("${table}")`) as Column[];

export const tableExists = (db: Database, table: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

/** The rows of one company in one table: `clause` speaks of the table as `r` or by bare column. */
export interface Rows {
  readonly clause: string;
  readonly params: readonly unknown[];
}

/** A cell; bytes, which only a damaged or a file column holds, are said in hex. */
export const value = (column: string): string => `CASE typeof(r."${column}") WHEN 'blob' THEN hex(r."${column}") ELSE r."${column}" END`;
/** A row as one text. */
export const print = (columns: readonly string[]): string => `json_array(${columns.map(value).join(', ')})`;
/** The key as one text; a table without one is keyed by its whole row. */
export const keyText = (key: readonly string[], columns: readonly string[]): string => (key.length === 0 ? print(columns) : key.length === 1 ? `CAST(r."${key[0]}" AS TEXT)` : `json_array(${key.map(value).join(', ')})`);

/** 1 where a column the snapshot does not know holds more than its default: somebody filled it since. */
const filledIn = (onlyNow: readonly Column[]): string => (onlyNow.length === 0 ? '0' : `(${onlyNow.map((c) => `r."${c.name}" IS NOT (${c.dflt_value ?? 'NULL'})`).join(' OR ')})`);

export interface TableShape {
  readonly table: string;
  readonly key: readonly string[];
  /** The columns both files know. */
  readonly both: readonly string[];
  /** The columns only the open books know. */
  readonly onlyNow: readonly Column[];
}

export interface RowChange {
  readonly id: string;
  readonly change: 'new' | 'changed' | 'gone';
}

/** What differs between the two files in one table. `then` null: the snapshot has no such table. */
export function rowChanges(live: Database, now: Rows, snap: Database, then: Rows | null, shape: TableShape): RowChange[] {
  const { table, key, both, onlyNow } = shape;
  const id = keyText(key, both);
  const held = new Map<string, string>();
  if (then !== null) {
    ofSnapshot(() => {
      for (const r of snap.prepare(`SELECT ${id} AS id, ${print(both)} AS row FROM "${table}" r WHERE ${then.clause}`).iterate(...then.params) as Iterable<{ id: string; row: string }>) held.set(r.id, r.row);
    });
  }
  const out: RowChange[] = [];
  for (const r of live.prepare(`SELECT ${id} AS id, ${print(both)} AS row, ${filledIn(onlyNow)} AS filled FROM "${table}" r WHERE ${now.clause}`).iterate(...now.params) as Iterable<{ id: string; row: string; filled: number }>) {
    const old = held.get(r.id);
    if (old === undefined) out.push({ id: r.id, change: 'new' });
    else {
      held.delete(r.id);
      if (old !== r.row || r.filled === 1) out.push({ id: r.id, change: 'changed' });
    }
  }
  for (const gone of held.keys()) out.push({ id: gone, change: 'gone' });
  return out;
}

/**
 * Of these records, the ones whose parts are the same in both files once the ids of the parts are left aside. Several verbs
 * delete the lines of an unposted record and write them again, so a record saved again unchanged has new line ids.
 * `saidAs` gives, for a column that only names another part, what it says instead (SQL over `r`), or null for nothing.
 */
export function sameParts(live: Database, snap: Database, shape: TableShape, owner: string, owners: readonly string[], saidAs: Readonly<Record<string, string | null>>): Set<string> {
  const said = shape.both.flatMap((c) => (c in saidAs ? (saidAs[c] === null ? [] : [saidAs[c] as string]) : [value(c)]));
  const read = (db: Database, filled: string): Map<string, string[]> => {
    const out = new Map<string, string[]>();
    for (const r of db.prepare(`SELECT ${owner} AS owner, json_array(${said.join(', ')}) AS row, ${filled} AS filled FROM "${shape.table}" r WHERE ${owner} IN (SELECT value FROM json_each(?))`).iterate(JSON.stringify(owners)) as Iterable<{ owner: string; row: string; filled: number }>) {
      const row = r.filled === 1 ? `${r.row}+` : r.row;
      const list = out.get(r.owner);
      if (list === undefined) out.set(r.owner, [row]);
      else list.push(row);
    }
    return out;
  };
  const now = read(live, filledIn(shape.onlyNow));
  const then = ofSnapshot(() => read(snap, '0'));
  const text = (rows: string[] | undefined): string => JSON.stringify((rows ?? []).sort());
  return new Set(owners.filter((o) => text(now.get(o)) === text(then.get(o))));
}
