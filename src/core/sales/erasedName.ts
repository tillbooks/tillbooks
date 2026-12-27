/**
 * C00 US-C00.9: the name of an erased person in what people typed. In the person's own records it goes; wherever else it
 * stands it stays, and the answer names the place. The places are read from the schema of the open book and looked at, not
 * listed, so a table added tomorrow is searched from its first day.
 */
import type { WorkspaceContext } from '../context.js';
import { IC_OUTBOX_TABLE } from '../intercompany/outbox.js';
import { redactPersonalJson, redactPersonalTokens } from '../agent/trace.js';
import { tillTables } from '../store/schemaShape.js';
import { likeOf } from './typedWords.js';
import { companyIs, isOfTheBooks } from './typedWordsColumns.js';

/**
 * Titles, names, references and remarks of records that are the customer's and no paper of the books. A purchase order is not
 * here: its versions freeze its texts. Of a sales order, which is kept as agreed, only the remarks.
 */
export const OWN_WORDS: Readonly<Record<string, readonly string[]>> = {
  sales_agreement: ['title', 'customer_reference', 'notes', 'closed_reason'],
  project: ['name', 'description', 'customer_reference'],
  deal: ['title', 'lost_reason'],
  retainer: ['name', 'fee_text'],
  recurring_schedule: ['name', 'notes', 'end_reason', 'customer_reference', 'pending_change'],
  price_list: ['name'],
  sales_order: ['notes', 'closed_reason', 'cancel_reason', 'hold_reason', 'release_reason'],
};

/**
 * A planned change of a Serie applies later: only what a person typed in it is cleaned. A key, a tax code or a unit that reads
 * like the name (a customer called «Lines») stays, or the change would lose its lines without a word.
 */
function redactPlannedChange(text: string, needles: readonly string[]): string {
  let planned: unknown;
  try {
    planned = JSON.parse(text);
  } catch {
    return redactPersonalJson(text, needles);
  }
  if (planned === null || typeof planned !== 'object') return redactPersonalJson(text, needles);
  const typed = (of: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(Object.entries(of).map(([k, v]) => [k, keys.includes(k) && typeof v === 'string' ? redactPersonalTokens(v, needles) : v]));
  const next = typed(planned as Record<string, unknown>, ['name', 'notes', 'customerReference']);
  if (Array.isArray(next['lines'])) next['lines'] = next['lines'].map((l: unknown) => (l !== null && typeof l === 'object' ? typed(l as Record<string, unknown>, ['description']) : l));
  const out = JSON.stringify(next);
  return out === JSON.stringify(planned) ? text : out;
}
/** What a company cannot read of a row it shares: who at the partner company sent it. An actor's id, never a name (`access/actors.ts`). */
const NOT_SAID: ReadonlySet<string> = new Set([`${IC_OUTBOX_TABLE}.sent_by`]);

const marksOf = (list: readonly unknown[]): string => list.map(() => '?').join(', ');

/** Take `needles` out of the person's own records; the number of records changed. */
export function eraseNameInOwnRecords(ctx: WorkspaceContext, identity: readonly string[], needles: readonly string[]): number {
  const db = ctx.store.db;
  let changed = 0;
  if (needles.length === 0) return changed;
  for (const [table, columns] of Object.entries(OWN_WORDS)) {
    const rows = db.prepare(`SELECT id, ${columns.join(', ')} FROM ${table} WHERE workspace_id = ? AND contact_id IN (${marksOf(identity)})`).all(ctx.workspaceId, ...identity) as Record<string, string | null>[];
    const write = db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`);
    for (const row of rows) {
      const next = columns.map((c) => (typeof row[c] !== 'string' ? row[c] : c === 'pending_change' ? redactPlannedChange(row[c], needles) : redactPersonalJson(row[c], needles)));
      if (next.every((v, i) => v === row[columns[i] as string])) continue;
      write.run(...next, ctx.workspaceId, row['id']);
      changed += 1;
    }
  }
  return changed;
}

/**
 * Why the name still stands. `append_only_history`: the table refuses every change. `text_left_as_typed`: a text about
 * something or somebody else, a setting or a caller's key; TILL cannot tell what else it says, so a person changes it.
 */
export type NameLeftReason = 'OR958f' | 'append_only_history' | 'text_left_as_typed';
export interface NameLeft {
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: number;
  readonly reason: NameLeftReason;
}

export interface NameSearch {
  readonly identity: readonly string[];
  /** What means the person wherever it stands: a full name, an e-mail, an IBAN, an address typed for them. */
  readonly anywhere: readonly string[];
  /** What means them only beside their id: a short name. */
  readonly besideTheirId: readonly string[];
  /** Purchase order id to what was typed for the person on it: where one still stands it is named, whatever it says. */
  readonly onOrders: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * How the statements of the look begin. They run after everything the erasure writes and only count what stands, so an edit
 * between a proposal and its approval changes nothing but that count: the pin of a proposal does not ask about them.
 */
export const NAME_LOOK = '/* where the name still stands */ SELECT';

/** Is somebody else in the book called the very same? Then the name alone does not mean the erased person. */
export function isSharedName(ctx: WorkspaceContext, identity: readonly string[], name: string): boolean {
  return ctx.store.db.prepare(`SELECT 1 FROM contact WHERE workspace_id = ? AND id NOT IN (${marksOf(identity)}) AND name = ? COLLATE NOCASE LIMIT 1`).get(ctx.workspaceId, ...identity, name) !== undefined;
}

const deliverToOf = (snapshot: unknown): string => (JSON.parse(String(snapshot)) as { deliverToText?: string | null }).deliverToText?.trim() ?? '';

/** A wage record: that it names somebody is itself for `hr.payroll` only. */
export const inPayroll = ({ table }: { readonly table: string }): boolean => /^(payroll|wage)_/.test(table);
export const outsidePayroll = <T extends { readonly table: string }>(left: readonly T[]): T[] => left.filter((l) => !inPayroll(l));

/** Every place of the book that still names the person: table, column and count, never the words. The last act of the erasure. */
export function whereTheNameStands(ctx: WorkspaceContext, { identity, anywhere, besideTheirId, onOrders }: NameSearch): NameLeft[] {
  const db = ctx.store.db;
  const meansThem = anywhere.filter((n) => !isSharedName(ctx, identity, n));
  const beside = [...new Set([...anywhere, ...besideTheirId])];
  if (beside.length === 0 && onOrders.size === 0) return [];
  const likes = [...new Set(beside.map(likeOf))];
  const refusesChange = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql LIKE '%BEFORE UPDATE ON%' AND sql NOT LIKE '%BEFORE UPDATE OF%' AND sql NOT LIKE '%WHEN%' LIMIT 1");
  const says = (text: string, needles: readonly string[]): boolean => needles.length > 0 && redactPersonalJson(text, needles) !== text;
  const ids = new Set(identity);
  const out: NameLeft[] = [];
  for (const table of tillTables(db)) {
    const all = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[];
    const ofCompany = companyIs(table, all);
    if (ofCompany === null) continue;
    const columns = all.filter((c) => !/INT|REAL|BLOB|NUM/i.test(c.type) && !NOT_SAID.has(`${table}.${c.name}`) && c.name !== 'workspace_id').map((c) => c.name);
    if (columns.length === 0) continue;
    const hits = new Map<string, number>();
    const add = (column: string): void => void hits.set(column, (hits.get(column) ?? 0) + 1);
    const any = columns.flatMap((c) => likes.map(() => `"${c}" LIKE ?`));
    // SQLite takes at most 1000 terms in one OR.
    const rows = new Set<number>();
    const values = columns.flatMap(() => likes);
    for (let i = 0; i < any.length; i += 400) {
      const found = db.prepare(`${NAME_LOOK} rowid AS row FROM "${table}" WHERE ${ofCompany} AND (${any.slice(i, i + 400).join(' OR ')})`).all(ctx.workspaceId, ...values.slice(i, i + 400)) as { row: number }[];
      for (const { row } of found) rows.add(row);
    }
    const orderColumn = { purchase_order: 'id', po_version: 'po_id' }[table];
    if (orderColumn !== undefined && onOrders.size > 0) {
      const kept = db.prepare(`${NAME_LOOK} rowid AS row FROM "${table}" WHERE workspace_id = ? AND ${orderColumn} IN (SELECT value FROM json_each(?))`).all(ctx.workspaceId, JSON.stringify([...onOrders.keys()])) as { row: number }[];
      for (const { row } of kept) rows.add(row);
    }
    if (rows.size === 0) continue;
    const one = db.prepare(`${NAME_LOOK} ${columns.map((c) => `"${c}"`).join(', ')} FROM "${table}" WHERE ${ofCompany} AND rowid = ?`);
    for (const row of rows) {
      const record = one.get(ctx.workspaceId, row) as Record<string, unknown>;
      const needles = Object.values(record).some((v) => typeof v === 'string' && ids.has(v)) ? beside : meansThem;
      const typed = orderColumn === undefined ? undefined : onOrders.get(String(record[orderColumn]));
      const isTyped = (c: string): boolean => typed !== undefined && ((c === 'deliver_to_text' && typed.has(String(record[c]).trim())) || (c === 'header_snapshot' && typed.has(deliverToOf(record[c]))));
      for (const c of columns) if (typeof record[c] === 'string' && (isTyped(c) || says(record[c], needles))) add(c);
    }
    const reason: NameLeftReason = isOfTheBooks(table) ? 'OR958f' : refusesChange.get(table) !== undefined ? 'append_only_history' : 'text_left_as_typed';
    for (const [column, count] of hits) out.push({ table, columns: [column], rows: count, reason });
  }
  return out;
}
