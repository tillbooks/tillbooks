// A46 (§3.3 (a) and the census): the two-workspace INVARIANT harness. Every Konzern slice reuses it.
//
// THE ROW SOURCE IS INTROSPECTED, never listed: every table with a `workspace_id` column or a column that
// references `workspace(id)` (`PRAGMA foreign_key_list`), read when the test runs, so a table added later
// is covered without an edit here. Two additions:
//  - the `workspace` table itself, keyed by `id` (not one column of another company's row may change);
//  - a child table without its own workspace column (`journal_line`) is read through its parent
//    (`journal_entry.workspace_id`), found by its foreign key to a table that has one.
// A table that references `workspace(id)` through a column the census does not partition by turns the
// harness red (`unpartitioned`), so a later table of that shape cannot pass unseen. `ic_outbox` is
// partitioned by `from_workspace`; `ic_outbox.to_workspace` is the one declared address column.
//
// A comparison drains first: `drain` runs every job a verb queued (the scheduler ticks, through their
// real doors) before the second snapshot, and a baseline drain runs before the first, so only work the
// verb itself queued can show up.
import { createHash } from 'node:crypto';
import { getAction } from '../../dist/api/registry.js';

/** Columns that reference `workspace(id)` and are partitioned by (owner of the row). */
// `migration_map_template` is shared across companies; a row belongs to the company that created it.
export const CENSUS_PARTITION = Object.freeze({ ic_outbox: 'from_workspace', migration_map_template: 'created_in_workspace_id' });
/** Columns that reference `workspace(id)` and are ADDRESSES, exempt from the red rule. Adding one is a spec change. */
export const CENSUS_ADDRESS_COLUMNS = Object.freeze(['ic_outbox.to_workspace']);

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

const q = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * The census plan: for each covered table, how its rows map to a company.
 * `{ table, kind: 'column', column }`, `{ table, kind: 'workspace' }` or
 * `{ table, kind: 'child', parents: [{ fk, parent, parentKey }] }`.
 */
export function censusPlan(db) {
  const names = tableNames(db);
  const cols = new Map(names.map((t) => [t, db.prepare(`PRAGMA table_info(${q(t)})`).all().map((c) => c.name)]));
  const fks = new Map(names.map((t) => [t, db.prepare(`PRAGMA foreign_key_list(${q(t)})`).all()]));
  const plan = [];
  const unpartitioned = [];
  for (const t of names) {
    if (t === 'workspace') {
      plan.push({ table: t, kind: 'workspace' });
      continue;
    }
    const hasWs = cols.get(t).includes('workspace_id');
    const refs = fks.get(t).filter((f) => f.table === 'workspace');
    const partition = CENSUS_PARTITION[t];
    for (const f of refs) {
      if (f.from === 'workspace_id' || f.from === partition) continue;
      if (CENSUS_ADDRESS_COLUMNS.includes(`${t}.${f.from}`)) continue;
      unpartitioned.push(`${t}.${f.from}`);
    }
    if (hasWs) plan.push({ table: t, kind: 'column', column: 'workspace_id' });
    else if (partition !== undefined) plan.push({ table: t, kind: 'column', column: partition });
    else {
      // Every parent that carries a company counts: a row is the company's when ANY parent is (journal_line is
      // reached through its entry, its account and its cost centre alike).
      const parents = fks
        .get(t)
        .filter((f) => f.table !== 'workspace' && cols.get(f.table)?.includes('workspace_id'))
        .map((f) => ({ fk: f.from, parent: f.table, parentKey: f.to ?? 'id' }));
      if (parents.length > 0) plan.push({ table: t, kind: 'child', parents });
    }
  }
  return { plan, unpartitioned };
}

function rowsOf(db, entry, company) {
  switch (entry.kind) {
    case 'workspace':
      return db.prepare('SELECT * FROM workspace WHERE id = ?').all(company);
    case 'column':
      return db.prepare(`SELECT * FROM ${q(entry.table)} WHERE ${q(entry.column)} = ? ORDER BY rowid`).all(company);
    case 'child': {
      const any = entry.parents
        .map((p) => `EXISTS (SELECT 1 FROM ${q(p.parent)} p WHERE p.${q(p.parentKey)} = c.${q(p.fk)} AND p.workspace_id = ?)`)
        .join(' OR ');
      return db.prepare(`SELECT c.* FROM ${q(entry.table)} c WHERE ${any} ORDER BY c.rowid`).all(...entry.parents.map(() => company));
    }
    default:
      throw new Error(`unknown census entry ${entry.kind}`);
  }
}

const stable = (row) => JSON.stringify(Object.keys(row).sort().map((k) => [k, row[k] instanceof Uint8Array ? Buffer.from(row[k]).toString('hex') : row[k]]));

/** Every covered row of each company in `companies`, whole rows, keyed `table -> company -> [row json]`. */
export function snapshot(db, companies) {
  const { plan, unpartitioned } = censusPlan(db);
  if (unpartitioned.length > 0) throw new Error(`unpartitioned workspace reference: ${unpartitioned.join(', ')}`);
  const snap = {};
  for (const entry of plan) {
    snap[entry.table] = {};
    for (const c of companies) snap[entry.table][c] = rowsOf(db, entry, c).map(stable);
  }
  return snap;
}

/** The census: per company and table, the row count and a SHA-256 over the rows in order. */
export function census(db, companies) {
  const snap = snapshot(db, companies);
  const out = {};
  for (const [table, byCompany] of Object.entries(snap)) {
    out[table] = {};
    for (const [c, rows] of Object.entries(byCompany)) {
      out[table][c] = { count: rows.length, digest: createHash('sha256').update(rows.join('\n')).digest('hex') };
    }
  }
  return out;
}

/**
 * The changes between two snapshots: `{ table, company, added: [row], removed: [row] }` per table and
 * company where anything differs (a changed row is one removed plus one added).
 */
export function diff(before, after) {
  const changes = [];
  const tables = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const t of tables) {
    const companies = new Set([...Object.keys(before[t] ?? {}), ...Object.keys(after[t] ?? {})]);
    for (const c of companies) {
      const b = before[t]?.[c] ?? [];
      const a = after[t]?.[c] ?? [];
      const bs = new Map();
      for (const r of b) bs.set(r, (bs.get(r) ?? 0) + 1);
      const added = [];
      for (const r of a) {
        const n = bs.get(r) ?? 0;
        if (n > 0) bs.set(r, n - 1);
        else added.push(r);
      }
      const removed = [...bs.entries()].flatMap(([r, n]) => Array(n).fill(r));
      if (added.length > 0 || removed.length > 0) changes.push({ table: t, company: c, added, removed });
    }
  }
  return changes;
}

/**
 * Drain the work verbs queue: the scheduler's due automations and recurring runs, through their real
 * doors, in every company given. K1 queues none; K3 adds the outbox jobs here.
 */
export function drain(deps, companies) {
  for (const workspaceId of companies) {
    for (const verb of ['run_due_automations', 'run_due_recurring']) {
      const a = getAction(verb);
      if (a !== undefined) a.run({ ...deps, actor: 'studio' }, { workspaceId });
    }
  }
}

/**
 * Run `act` and return what it changed in `watched` (whole rows), after draining on both sides.
 * `allow(change)` filters the changes the verb is defined to make; what is left must be empty.
 */
export function changesBy(deps, watched, act) {
  drain(deps, watched);
  const before = snapshot(deps.store.db, watched);
  const result = act();
  drain(deps, watched);
  const after = snapshot(deps.store.db, watched);
  return { result, changes: diff(before, after) };
}
