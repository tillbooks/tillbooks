/**
 * A context for ONE LONG READ. `db.prepare` compiles a statement each time and SQLite keeps it until the garbage
 * collector runs, which it cannot in the middle of a synchronous loop: comparing 16'000 prices held about 1 GB of
 * compiled statements. The context this answers compiles each SQL text once and reuses it, and is dropped after the
 * read. It caches statements, never rows, so it sees every write made meanwhile. For reads only.
 */
import type { WorkspaceContext } from '../context.js';

export function readerOf(ctx: WorkspaceContext): WorkspaceContext {
  const db = ctx.store.db;
  const compiled = new Map<string, ReturnType<typeof db.prepare>>();
  const prepare = (sql: string): ReturnType<typeof db.prepare> => {
    let statement = compiled.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      compiled.set(sql, statement);
    }
    return statement;
  };
  const reader = Object.create(ctx.store, { db: { value: Object.create(db, { prepare: { value: prepare } }) } }) as WorkspaceContext['store'];
  return { ...ctx, store: reader };
}
