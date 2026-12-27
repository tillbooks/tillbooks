/**
 * The one instance module that opens a second SQLite file: an environment rebuild carries the target's own instance
 * tables across (critic L1). It lives apart from `./store.ts` on purpose: `./store.ts` is reached by the access write
 * path (`isNamedInstanceAdmin`), whose runtime closure the Studio's payload types must keep free of `better-sqlite3`
 * (`test/style/studio-sees-payloads.test.mjs`). Only `src/core/landscape/copy.ts` imports this file.
 */
import Database from 'better-sqlite3';
import type { SqliteStore } from '../store/sqlite-store.js';
import { INSTANCE_TABLES } from './schema.js';

/**
 * Critic L1: carry the instance tables of the book at `fromPath` into `into`, rows in their original order, and
 * answer how many rows moved. The instance table belongs to the ENVIRONMENT, not to the books a copy brings: an
 * instance-scope `env_copy` rebuilds the target file from the source's workspaces, and without this the target's own
 * `instance.admins` and its append-only instance log would vanish with nobody told. `into` is the fresh build file,
 * whose instance tables are empty. A file that is not a readable ledger holds no instance rows to keep (the rebuild
 * replaces it), so it carries nothing; any failure past that point is thrown, and the copy then swaps nothing in.
 */
export function carryInstanceTables(fromPath: string, into: SqliteStore): number {
  let from: Database.Database;
  try {
    from = new Database(fromPath, { readonly: true, fileMustExist: true });
  } catch {
    return 0;
  }
  try {
    // A one-table probe per instance table (the table chokepoint, `test/data/table-enumeration-guard.test.mjs`):
    // this names the known tables, it never enumerates the book.
    const present = new Set<string>();
    try {
      const probe = from.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?");
      for (const table of INSTANCE_TABLES) if (probe.get(table) !== undefined) present.add(table);
    } catch {
      return 0;
    }
    let moved = 0;
    for (const table of INSTANCE_TABLES) {
      if (!present.has(table)) continue;
      const fromCols = new Set((from.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
      const cols = (into.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name).filter((c) => fromCols.has(c));
      const list = cols.map((c) => `"${c}"`).join(', ');
      const rows = from.prepare(`SELECT ${list} FROM "${table}" ORDER BY rowid`).all() as Record<string, unknown>[];
      const insert = into.db.prepare(`INSERT INTO "${table}" (${list}) VALUES (${cols.map(() => '?').join(', ')})`);
      into.tx(() => {
        for (const row of rows) insert.run(...cols.map((c) => row[c]));
      });
      moved += rows.length;
    }
    return moved;
  } finally {
    from.close();
  }
}
