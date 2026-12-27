/**
 * D343 (C00 §2d, Erasure): in which columns a sentence typed about an erased customer is taken out, in which it is only looked
 * for and said, and which hold no sentence at all. Read from the schema of the open book, so a new table is in from its
 * first day. A column is chosen by what it HOLDS; whether a table refuses the write is found out by trying.
 */
import type { WorkspaceContext } from '../context.js';
import { IC_OUTBOX_TABLE } from '../intercompany/outbox.js';
import { tillTables } from '../store/schemaShape.js';

/** The records a company shares with another one, by the two columns that name them: the hand-over of an issued paper (A46). */
const BETWEEN_COMPANIES: Readonly<Record<string, readonly string[]>> = { [IC_OUTBOX_TABLE]: ['from_workspace', 'to_workspace'] };

/** The condition (one `?`, the company) that keeps a row of `table` to its company, or null for a table no company owns. */
export function companyIs(table: string, columns: readonly { name: string }[]): string | null {
  if (columns.some((c) => c.name === 'workspace_id')) return 'workspace_id = ?';
  const two = BETWEEN_COMPANIES[table];
  return two === undefined ? null : `? IN (${two.join(', ')})`;
}

export interface TextColumns {
  readonly table: string;
  /** See `companyIs`. */
  readonly ofCompany: string;
  /** Somebody's remark or a copy of one: the sentence goes. */
  readonly swept: readonly string[];
  /** A name, a document, a statement, a booked text, a setting: never written, searched and said. */
  readonly kept: readonly string[];
  /** Every text column, with the ids and times that say whom a row is about. */
  readonly all: readonly string[];
}

/** A remark by its name, in any table. */
const REMARK = /(^|_)(reason|notes?|remark|comment)$/;

/** Copies of a call, its answer or what was said about it, and free text under another name. */
export const COPIES: Readonly<Record<string, readonly string[]>> = {
  agent_action: ['payload_json', 'result_json', 'pin_json', 'history_json', 'needs_json', 'reject_reason'],
  agent_call: ['args_json', 'needs_json'],
  agent_turn: ['text'],
  idempotency: ['result_json'],
  automation_run: ['action_input', 'needs_json'],
  contact_activity: ['body'],
  time_entry_event: ['changes'],
  task: ['title'],
  inbox_item: ['summary_params'],
  hausbuch_note: ['text'],
  checklist_item_note: ['text'],
  checklist_own_step: ['title', 'instruction'],
  checklist_run_own_step: ['title', 'instruction'],
  document_revision: ['changes_json', 'state_json'],
  dispatches: ['subject_resolved', 'body_resolved'],
  recurring_run_log: ['error'],
  recurring_send: ['error'],
  // J01 US-J01.16: the trail of a lot's master data keeps what a note or a receipt remark said before and after.
  lot_field_change: ['old_value', 'new_value'],
};

/** Remarks that belong to the books, the vouchers, the issued documents or the bank's statement (OR Art. 958f). */
const BOOKS = /^(document|document_line|document_part|document_snapshot|bank_txn.*|bank_statement.*|reconciliation_match|payment.*|journal_.*|accrual|provision|period_lock|expense_.*|gl_archive.*|migration_.*|tax_code|vendor_bill.*|vendor_credit.*|dunning_.*|pos_.*|cash_.*|stock_.*|payroll_.*|wage_.*|vat_.*|sales_order|so_line|delivery_note|dn_line)$/;
const BOOKS_REMARKS = /^(document|bank_txn.*|reconciliation_match|payment.*|journal_.*|accrual|provision|period_lock|expense_.*|gl_archive.*|migration_.*|tax_code)$/;

export const isOfTheBooks = (table: string): boolean => BOOKS.test(table) || table === IC_OUTBOX_TABLE;

/** Three tables whose rows ARE the reasons: the person's are blanked, nobody else's is ever touched. */
export const REASON_TABLES: ReadonlySet<string> = new Set(['contact_standing', 'contact_limit_change', 'customer_override']);
/** A chain of hashes over what it says. Most of it is codes and ids, but some acts write their reason into it: searched and said, never written. */
const CHAINED = 'audit_log';
/** Ids, keys, hashes, digests, times and codes: no sentence stands there. A caller's own key is named open in US-C00.9. */
const NO_SENTENCE = /(^|_)(ids?|keys?|hash|hashes|digest|fingerprint|sha256|secret|token|pin|locator|at|date|day|currency|status|kind|type|verb|tool|code|iban)$/;

/** Why a sentence that was found stays. `reason_about_another`: a reason in a row that is another customer's today. `only_the_start`: a copy that was cut short. */
export type LeftReason = 'OR958f' | 'append_only_history' | 'not_a_remark' | 'reason_about_another' | 'only_the_start';
export const leftReasonOf = (table: string, swept: boolean): LeftReason => (isOfTheBooks(table) ? 'OR958f' : swept || table === CHAINED ? 'append_only_history' : 'not_a_remark');

const known = new WeakMap<object, readonly TextColumns[]>();

export function textColumnsOf(ctx: WorkspaceContext): readonly TextColumns[] {
  const db = ctx.store.db;
  const before = known.get(db);
  if (before !== undefined) return before;
  const out: TextColumns[] = [];
  for (const table of tillTables(db)) {
    if (REASON_TABLES.has(table)) continue;
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[];
    const ofCompany = companyIs(table, columns);
    if (ofCompany === null) continue;
    const all = columns.filter((c) => !/INT|REAL|BLOB|NUM/i.test(c.type) && c.name !== 'workspace_id' && BETWEEN_COMPANIES[table]?.includes(c.name) !== true).map((c) => c.name);
    const isSwept = (c: string): boolean => table !== CHAINED && (COPIES[table]?.includes(c) === true || (REMARK.test(c) && !BOOKS_REMARKS.test(table)));
    out.push({ table, ofCompany, all, swept: all.filter(isSwept), kept: all.filter((c) => !isSwept(c) && !NO_SENTENCE.test(c)) });
  }
  known.set(db, out);
  return out;
}
