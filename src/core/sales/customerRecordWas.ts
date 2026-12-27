/**
 * D343 (C00 §2d, Erasure): whose record it was, and when.
 *
 * A reason typed about a customer often stands in a stored answer or a recorded call that names only a document, an
 * order, an agreement, a project, a phase, a Mandat or a Serie. Such a record can be thrown away or given to another customer
 * afterwards, and then nothing in the book said any more whom the sentence was about. `customerLeavesRecord` writes that
 * down in the transaction that does it, with the engine clock: one line per writer, held by
 * `test/sales/customer-record-was.test.mjs`. `customerOfRecord` answers whose it was at an instant.
 */
import type { WorkspaceContext } from '../context.js';

/** How the customer of a record is read today. A phase has none of its own: it is its project's. */
const CUSTOMER_TODAY = {
  document: 'SELECT contact_id AS contact FROM document WHERE workspace_id = ? AND id = ?',
  sales_order: 'SELECT contact_id AS contact FROM sales_order WHERE workspace_id = ? AND id = ?',
  project: 'SELECT contact_id AS contact FROM project WHERE workspace_id = ? AND id = ?',
  project_phase: 'SELECT p.contact_id AS contact FROM project_phase f JOIN project p ON p.workspace_id = f.workspace_id AND p.id = f.project_id WHERE f.workspace_id = ? AND f.id = ?',
  retainer: 'SELECT contact_id AS contact FROM retainer WHERE workspace_id = ? AND id = ?',
  recurring_schedule: 'SELECT contact_id AS contact FROM recurring_schedule WHERE workspace_id = ? AND id = ?',
  sales_agreement: 'SELECT contact_id AS contact FROM sales_agreement WHERE workspace_id = ? AND id = ?',
  // Never deleted and never given to another: it needs no writer.
  contact_limit_change: 'SELECT contact_id AS contact FROM contact_limit_change WHERE workspace_id = ? AND id = ?',
} as const;

export type CustomerRecord = keyof typeof CUSTOMER_TODAY;
/** The records that stand for a customer. Every id a verb takes beside a customer reason is one of these, or known not to be. */
export const CUSTOMER_RECORDS = Object.keys(CUSTOMER_TODAY) as readonly CustomerRecord[];

type Row = { contact: string | null };
const today = (ctx: WorkspaceContext, kind: CustomerRecord, id: string): Row | undefined =>
  ctx.store.db.prepare(CUSTOMER_TODAY[kind]).get(ctx.workspaceId, id) as Row | undefined;

/**
 * Call it BEFORE the write, inside its transaction: the record is about to be deleted (`next` absent) or given to
 * `next`. Nothing is written when the customer stays the same. A project takes its phases along.
 */
export function customerLeavesRecord(ctx: WorkspaceContext, kind: CustomerRecord, recordId: string, next: string | null = null): void {
  const was = today(ctx, kind, recordId);
  if (was === undefined || was.contact === next) return;
  const ids = [recordId];
  if (kind === 'project') {
    const phases = ctx.store.db.prepare('SELECT id FROM project_phase WHERE workspace_id = ? AND project_id = ? ORDER BY id').all(ctx.workspaceId, recordId) as { id: string }[];
    ids.push(...phases.map((p) => p.id));
  }
  const until = ctx.clock.now();
  const insert = ctx.store.db.prepare('INSERT INTO customer_record_was (id, workspace_id, record_id, contact_id, until) VALUES (?, ?, ?, ?, ?)');
  for (const id of ids) insert.run(ctx.ids.next('recordwas'), ctx.workspaceId, id, was.contact, until);
}

/**
 * Whose record it was at `at`: the customer of the first row that ends at or after it (at the same instant the former
 * one counts), else today's, else the last one it had: a call that still names a draft after it was thrown away is about
 * that customer. Null: a record without a customer then. Undefined: no such record.
 */
export function customerOfRecord(ctx: WorkspaceContext, recordId: string, at: string): string | null | undefined {
  const was = ctx.store.db
    .prepare('SELECT contact_id AS contact FROM customer_record_was WHERE workspace_id = ? AND record_id = ? AND until >= ? ORDER BY until, rowid LIMIT 1')
    .get(ctx.workspaceId, recordId, at) as Row | undefined;
  if (was !== undefined) return was.contact;
  for (const kind of CUSTOMER_RECORDS) {
    const row = today(ctx, kind, recordId);
    if (row !== undefined) return row.contact;
  }
  const last = ctx.store.db
    .prepare('SELECT contact_id AS contact FROM customer_record_was WHERE workspace_id = ? AND record_id = ? ORDER BY until DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId, recordId) as Row | undefined;
  return last?.contact;
}

/** Every record of these contacts, today's and former ones: what a copy has to name before it is looked at. */
export function recordsEverOf(ctx: WorkspaceContext, contacts: readonly string[]): Set<string> {
  const marks = contacts.map(() => '?').join(', ');
  const ids = new Set<string>();
  const add = (sql: string): void => {
    for (const row of ctx.store.db.prepare(sql).all(ctx.workspaceId, ...contacts) as { id: string }[]) ids.add(row.id);
  };
  add(`SELECT record_id AS id FROM customer_record_was WHERE workspace_id = ? AND contact_id IN (${marks})`);
  for (const kind of CUSTOMER_RECORDS) {
    add(
      kind === 'project_phase'
        ? `SELECT f.id AS id FROM project_phase f JOIN project p ON p.workspace_id = f.workspace_id AND p.id = f.project_id WHERE f.workspace_id = ? AND p.contact_id IN (${marks})`
        : `SELECT id FROM ${kind} WHERE workspace_id = ? AND contact_id IN (${marks})`,
    );
  }
  return ids;
}
