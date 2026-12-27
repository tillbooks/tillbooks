/**
 * C00 US-C00.6, THE SECOND QUESTION OF THE DOOR: does this call name a RECORD of an erased contact? A copy, a next
 * version, a bill from an order or a reminder names the paper and not the person, so the first question
 * (`erasedContacts.ts`) cannot see them. Three rounds of guards placed by hand each missed one of those acts, so the
 * answer is turned round (docs/planning/lane-rulings/erased-contact-recut.md): a write that names such a record is
 * refused, unless `ERASED_RECORD_MAY` says why this verb goes on. What nobody thought of is refused, not let through.
 *
 * `RECORDS_OF_A_CONTACT` says of every table that names a contact, or hangs on one that does, whether new things grow
 * from it. `test/sales/erased-contact-records.test.mjs` reads the tables and the verbs of the program: a new table and a
 * new verb turn it red until somebody has judged them.
 */

import type { WorkspaceContext } from '../context.js';
import { ANONYMISED_NAME } from './erasure.js';

type Input = Record<string, unknown>;

/** The kinds of record from which something new could grow. */
export type ClosedKind =
  | 'document'
  | 'sales_order'
  | 'sales_agreement'
  | 'purchase_order'
  | 'purchase_delivery'
  | 'deal'
  | 'retainer'
  | 'recurring_schedule'
  | 'bill_series'
  | 'sign_request'
  | 'price_list'
  | 'portal_grant'
  | 'project'
  | 'contact_limit_change'
  | 'pos_sale'
  | 'task';

/** A record of an erased contact that a call names. `owner` is the contact it belongs to. */
export interface ErasedRecord {
  kind: ClosedKind;
  id: string;
  owner: string;
  /** `document.type`, or null. */
  type: string | null;
  status: string | null;
}

/** Where the contact a record BELONGS to stands. A contact person or a participant is not that. */
export interface Owner {
  closed: ClosedKind;
  owner: string;
}
/** One table: whose its rows are, or why it is open. `also` is a second contact the same rows belong to, `key` the column calls name when it is not `id`. */
export type RecordTable = (Owner & { also?: Owner; key?: string; from?: string; type?: string; status?: string }) | { open: string };

const via = (table: string, key: string): string => `JOIN ${table} p ON p.id = r.${key} AND p.workspace_id = @ws`;
/** An order belongs to its supplier, and also to the recipient it names, whatever the kind of delivery says today. */
const orderOf = (row: 'r' | 'p'): Owner & { also: Owner; status: string } => ({
  closed: 'purchase_order',
  owner: `${row}.supplier_contact_id`,
  also: { closed: 'purchase_delivery', owner: `${row}.deliver_to_contact_id` },
  status: `${row}.status`,
});
const LOG = 'a log or a detail of its record: no verb takes its id';
const OWN_LIST = 'a list of the company\'s own; the order it leads to is asked by itself';
const MONEY = 'a paper or money that exists: paid, corrected and kept (OR 957a, 958f)';
const GOODS = 'follows goods that are here';
const ASKED = 'the contact itself, asked by the first question';

export const RECORDS_OF_A_CONTACT: Readonly<Record<string, RecordTable>> = {
  // Closed: something new grows from it.
  document: { closed: 'document', owner: 'r.contact_id', type: 'r.type', status: 'r.status' },
  document_line: { closed: 'document', owner: 'p.contact_id', from: via('document', 'document_id'), type: 'p.type', status: 'p.status' },
  ebill_deliveries: { closed: 'document', owner: 'p.contact_id', from: via('document', 'document_id'), type: 'p.type', status: 'p.status' },
  invoice_held_back: { closed: 'document', key: 'held_back_id', owner: 'p.contact_id', from: via('document', 'document_id'), type: 'p.type', status: 'p.status' },
  sales_agreement: { closed: 'sales_agreement', owner: 'r.contact_id' },
  sales_agreement_line: { closed: 'sales_agreement', owner: 'p.contact_id', from: via('sales_agreement', 'agreement_id') },
  sales_order: { closed: 'sales_order', owner: 'r.contact_id', status: 'r.status' },
  so_line: { closed: 'sales_order', owner: 'p.contact_id', from: via('sales_order', 'sales_order_id'), status: 'p.status' },
  delivery_note: { closed: 'sales_order', owner: 'p.contact_id', from: via('sales_order', 'sales_order_id'), status: 'p.status' },
  dn_line: {
    closed: 'sales_order',
    owner: 'p.contact_id',
    from: 'JOIN delivery_note n ON n.id = r.delivery_note_id JOIN sales_order p ON p.id = n.sales_order_id AND p.workspace_id = @ws',
    status: 'p.status',
  },
  purchase_order: orderOf('r'),
  po_line: { ...orderOf('p'), from: via('purchase_order', 'po_id') },
  po_amendment: { ...orderOf('p'), from: via('purchase_order', 'po_id') },
  po_version: { ...orderOf('p'), from: via('purchase_order', 'po_id') },
  po_revision: { ...orderOf('p'), from: via('purchase_order', 'po_id') },
  po_amendment_line: {
    ...orderOf('p'),
    from: 'JOIN po_amendment a ON a.id = r.amendment_id JOIN purchase_order p ON p.id = a.po_id AND p.workspace_id = @ws',
  },
  deal: { closed: 'deal', owner: 'r.contact_id', status: 'r.status' },
  retainer: { closed: 'retainer', owner: 'r.contact_id', status: 'r.status' },
  recurring_schedule: { closed: 'recurring_schedule', owner: 'r.contact_id', status: 'r.status' },
  bill_series: { closed: 'bill_series', owner: 'r.contact_id', status: 'r.status' },
  sign_request: { closed: 'sign_request', owner: 'r.signer_contact_id', status: 'r.status' },
  price_list: { closed: 'price_list', owner: 'r.contact_id' },
  portal_grant: { closed: 'portal_grant', owner: 'r.contact_id' },
  project: { closed: 'project', owner: 'r.contact_id', status: 'r.status' },
  project_phase: { closed: 'project', owner: 'p.contact_id', from: via('project', 'project_id'), status: 'p.status' },
  project_addition: { closed: 'project', owner: 'p.contact_id', from: via('project', 'project_id'), status: 'p.status' },
  project_estimate: { closed: 'project', owner: 'p.contact_id', from: via('project', 'project_id'), status: 'p.status' },
  contact_limit_change: { closed: 'contact_limit_change', owner: 'r.contact_id', status: 'r.status' },
  pos_sale: { closed: 'pos_sale', owner: 'r.contact_id' },
  // Open: the contact, its history and its state.
  contact: { open: ASKED },
  contact_activity: { open: ASKED },
  contact_standing: { open: ASKED },
  contact_head_office: { open: ASKED },
  customer_days_left: { open: ASKED },
  customer_override: { open: LOG },
  customer_record_was: { open: LOG },
  mail_thread: { open: 'the erasure deletes it' },
  mail_message: { open: 'the erasure deletes it' },
  dispatches: { open: LOG },
  line_set: { open: 'the erasure deletes the sets of the contact' },
  document_issued_change: { open: 'a log of its document: the erasure takes the words out, and no verb takes its id' },
  // Open: money and papers from others.
  lot: { open: 'goods that exist: which supplier they came from, read live; the lot itself is ours' },
  payment: { open: MONEY },
  dunning_item: { open: 'a reminder that exists; the next run asks per contact' },
  dunning_credit: { open: MONEY },
  vendor_bill: { open: MONEY },
  vendor_credit: { open: MONEY },
  vendor_paper: { open: 'a paper a supplier was asked for: only dropped by its id; asking again names the contact' },
  supplier_prepayment: { open: MONEY },
  payment_batch_item: { open: MONEY },
  payment_plan_line: { open: MONEY },
  bank_line_decision: { open: MONEY },
  reconciliation_match: { open: MONEY },
  creditor_bank_profile: { open: 'the erasure deletes it, and with it the way to pay' },
  creditor_bank_profile_change: { open: LOG },
  remittance_advice: { open: MONEY },
  employee: { open: 'a person who works or worked here' },
  expense_claim: { open: 'an amount owed to a person who works or worked here' },
  expense_line: { open: 'a line of an expense claim' },
  payroll_settlements: { open: 'an amount owed from a released payroll' },
  settlement_sale_answer: { open: LOG },
  // Open: goods and things of the company.
  goods_receipt: { open: GOODS },
  goods_receipt_doc: { open: GOODS },
  goods_receipt_doc_line: { open: GOODS },
  goods_receipt_doc_po: { open: GOODS },
  supplier_return: { open: GOODS },
  landed_cost_line: { open: GOODS },
  supplier_bonus_agreement: { open: GOODS },
  po_price_statement: { open: LOG },
  po_match: { open: MONEY },
  po_bill_link: { open: MONEY },
  three_way_match: { open: MONEY },
  three_way_match_po: { open: MONEY },
  asset: { open: 'a thing of the company' },
  supplier_item_price: { open: OWN_LIST },
  supplier_item_preference: { open: OWN_LIST },
  supplier_order_minimum: { open: OWN_LIST },
  item_site: { open: OWN_LIST },
  requisition: { open: OWN_LIST },
  requisition_line: { open: OWN_LIST },
  ic_partner: { open: 'the link of two books of one group' },
  time_entry: { open: 'hours of the company\'s own people' },
  stock_movement: { open: GOODS },
  stock_movement_billing: { open: LOG },
  container_deposit: { open: 'a deposit that is owed: paid back or kept by the contact, never by its id' },
  // Open: the inside of a closed record.
  document_status_history: { open: LOG },
  document_snapshot: { open: LOG },
  invoice_due_extension: { open: LOG },
  dunning_run_edit: { open: LOG },
  document_part: { open: LOG },
  ebill_delivery_events: { open: LOG },
  so_line_invoice: { open: LOG },
  container_follow: { open: 'which container lines of a draft follow its goods: a draft stops the erasure, an issued invoice keeps ids and numbers only' },
  lot_reservation_change: { open: LOG },
  pos_sale_line: { open: LOG },
  pos_sale_tender: { open: LOG },
  goods_receipt_line: { open: GOODS },
  supplier_return_line: { open: GOODS },
  three_way_match_line: { open: MONEY },
  price_list_item: { open: LOG },
  price_list_group_price: { open: LOG },
  recurring_run_log: { open: LOG },
  recurring_draft_period: { open: LOG },
  recurring_send: { open: LOG },
  bill_series_period: { open: LOG },
  project_member: { open: LOG },
  project_activity: { open: LOG },
  project_budget_change: { open: LOG },
  project_reopen_log: { open: LOG },
  time_project_rate_basis: { open: LOG },
  deal_line: { open: LOG },
  deal_history: { open: LOG },
  retainer_draws: { open: LOG },
  retainer_time_settlement: { open: LOG },
  retainer_run: { open: LOG },
  wage_journal_line_project: { open: LOG },
  journal_line: { open: LOG },
  journal_line_project: { open: LOG },
};

/** Whether the call may go on: always (`true`), or by its input, the record and whether a field names somebody who lives. */
export type RecordMay = true | ((input: Input, record: ErasedRecord, lives: (contactId: unknown) => boolean) => boolean);

const patchOf = (i: Input): Input => (typeof i.patch === 'object' && i.patch !== null ? (i.patch as Input) : {});
/** Handing the record to another contact: the field in which THIS verb names the owner names somebody who lives. */
const handsOver: RecordMay = (i, _r, lives) => lives(i.contactId);
const handsOverInPatch: RecordMay = (i, _r, lives) => lives(patchOf(i).contactId);
const otherSupplier: RecordMay = (i, _r, lives) => lives(i.supplierContactId);
const takenOut: RecordMay = (i) => i.putBack !== true && (typeof i.reason !== 'string' || i.reason.trim() === '');
const ofCreditNote: RecordMay = (_i, r) => r.type === 'credit_note';
const without = (field: string): Exclude<RecordMay, true> => (i) => typeof i[field] !== 'string' || (i[field] as string).trim() === '';
const isCreditNoteCall: RecordMay = (i) => i.type === 'credit_note';

/** No new words about the person, and a task that is done stays done. */
const movesTask: RecordMay = (i, r) => {
  const { title, notes, status } = patchOf(i);
  return title === undefined && (notes ?? '') === '' && (status === undefined || r.status === 'open' || r.status === 'doing');
};

/** Filing a slip with a record is keeping it (OR 958f); a notice about a record goes to a user of the company. */
const EVERY_KIND: Readonly<Record<string, RecordMay>> = { files_link: true, notifications_deliver: true };

const all = (...verbs: string[]): Record<string, RecordMay> => Object.fromEntries(verbs.map((v) => [v, true as const]));

/** The verbs that may name a record of an erased contact, per kind. Everything else is refused. */
const END_OR_BOOK_ORDER = all(
  ...['po_cancel', 'po_close_short', 'po_delete', 'po_hold', 'po_release', 'po_amendment_cancel', 'po_amendment_reject', 'po_confirm_record'],
  // What arrived is booked, and the bill for it is matched.
  ...['receipt_record', 'goods_receipt_create', 'goods_receipt_upsert_lines', 'match_bill', 'link_bill_line', 'match_three_way_create', 'match_three_way_override'],
);

export const ERASED_RECORD_MAY: Readonly<Record<ClosedKind, Readonly<Record<string, RecordMay>>>> = {
  document: {
    // Money that moved is booked (OR 957a).
    ...all('record_payment', 'allocate_payment', 'book_bank_line', 'confirm_match', 'apply_qr_match', 'override_qr_match', 'answer_settlement_sale'),
    // A paper is corrected or ended. A credit note is the way to correct, so it may be written, changed and issued.
    ...all('create_credit_note', 'issue_credit_note', 'quotes_decline', 'billing_release_time', 'billing_release_credited_time'),
    create_document: isCreditNoteCall,
    update_document: ofCreditNote,
    document_edit: ofCreditNote,
    document_undo: ofCreditNote,
    document_restore: ofCreditNote,
    // The partner company that got the invoice hears of its correction, also when the one who issued it could not send it.
    ic_document_send: ofCreditNote,
    transition_document: (i, r) =>
      i.to === 'cancelled' ||
      i.to === 'declined' ||
      i.to === 'expired' ||
      (i.to === 'sent' && (r.type === 'invoice' || r.type === 'credit_note')) ||
      (i.to === 'issued' && r.type === 'credit_note'),
    // An invoice that is open is handed out and followed up.
    ...all('send_invoice', 'ebill_prepare', 'ebill_transmit'),
    // More time and the end of a held back amount, but no new words about the person. Out of a reminder run, never back in.
    extend_invoice_due_date: without('reason'),
    settle_held_back: without('note'),
    dunning_run_exclude: takenOut,
    tasks_create: (_i, r) => r.type === 'invoice' && (r.status === 'issued' || r.status === 'sent' || r.status === 'partially_paid'),
    // Only mentioned: the thing that was sold or moved is the company's.
    ...all('asset_acquire', 'asset_add_capitalisation', 'asset_dispose', 'inventory_move', 'inventory_transfer'),
    sales_order_create: handsOver,
  },
  sales_order: {
    ...all('sales_order_cancel', 'sales_order_close_remainder', 'sales_order_hold', 'delivery_note_reverse'),
    ...all('sales_order_render', 'delivery_note_render'),
    ...all('create_credit_note'),
    create_document: isCreditNoteCall,
    update_document: true, // the document is asked by itself, and passes only as a credit note
    // The goods are the company's; the supplier is asked by himself. Not `po_draft_from_sales_order`: it is always a direct delivery.
    ...all('po_upsert', 'requisition_upsert'),
    sales_order_update: handsOver,
    sales_order_duplicate: handsOver,
  },
  sales_agreement: { sales_agreement_close: (i, r, lives) => i.reopen !== true && without('reason')(i, r, lives), sales_agreement_save: handsOver },
  purchase_order: {
    ...END_OR_BOOK_ORDER,
    // Not `po_upsert`: an order that exists keeps its supplier whatever the call says, so it would only be changed.
    po_duplicate: otherSupplier,
    po_alternative_create: otherSupplier,
  },
  // The supplier lives, but the order names the erased contact as its recipient: naming nobody or somebody else frees the draft.
  purchase_delivery: {
    ...END_OR_BOOK_ORDER,
    // The supplier who lives is owed for what he delivered or was promised.
    ...all('po_bill_draft', 'create_supplier_prepayment'),
    po_upsert: (i, _r, lives) => i.deliverToContactId === null || lives(i.deliverToContactId),
  },
  deal: {
    ...all('deals_archive', 'deals_delete'),
    deals_mark: (i) => i.status === 'lost',
    deals_update: handsOverInPatch,
    deals_duplicate: handsOver,
  },
  retainer: { retainer_close: true, retainer_update: handsOverInPatch },
  recurring_schedule: {
    ...all('end_recurring_schedule', 'delete_recurring_schedule'),
    pause_recurring_schedule: (i) => (i.resumeOn ?? null) === null,
    // The run refuses this one by itself, shows it in Pendenzen and goes on with the others.
    run_due_recurring: true,
    update_recurring_schedule: handsOverInPatch,
    duplicate_recurring_schedule: handsOver,
  },
  bill_series: { pause_bill_series: (i) => i.pause === true, resolve_bill_series_missed: (i) => i.decision === 'skip' },
  sign_request: all('sign_requests_record_event', 'sign_requests_complete', 'sign_requests_withdraw', 'sign_requests_delete_draft'),
  price_list: { ...all('price_lists_delete', 'price_lists_unset_price'), price_lists_upsert: handsOver },
  portal_grant: all('portal_grant_revoke', 'vendor_portal_revoke'),
  project: {
    // The company's own costs and hours.
    ...all('create_vendor_bill', 'record_expense', 'update_vendor_bill_draft', 'capture_commit', 'expense_line_upsert', 'requisition_upsert', 'po_upsert'),
    ...all('post_entry', 'save_draft', 'wage_journal_post', 'hr_employee_upsert', 'payroll_wagetype_set', 'payroll_person_pay_set'),
    ...all('time_start', 'time_log', 'time_update', 'time_submit', 'time_lock', 'inventory_move', 'stock_move'),
    // End and tidy up.
    ...all('project_delete', 'project_phase_done', 'project_phase_delete', 'project_phase_reorder', 'project_member_set'),
    project_set_status: (i) => i.status === 'on_hold' || i.status === 'closed',
    project_update: (i, r, lives) => r.id === i.projectId && lives(patchOf(i).contactId),
    project_duplicate: handsOver,
  },
  // A new limit would be a change of the contact, and its note a text about the person.
  contact_limit_change: { contacts_decide_credit_limit: (i) => i.decision === 'reject' && (typeof i.note !== 'string' || i.note.trim() === '') },
  // A receipt that exists is taken back, printed and signed. Mailing it to a typed address names somebody again.
  pos_sale: all('pos_refund_post', 'pos_sale_void', 'pos_receipt_reprint', 'pos_fiscal_sign'),
  // A task is moved, handed on and closed, but nobody writes about the person again.
  task: { ...all('tasks_complete', 'tasks_cancel', 'tasks_snooze'), tasks_update: movesTask },
};

/** One statement for all closed tables: every branch walks the ids of the call by the primary key. */
const LOOKUP = `WITH ids AS MATERIALIZED (SELECT value AS id FROM json_each(@ids)) ${Object.entries(RECORDS_OF_A_CONTACT)
  .flatMap(([table, t]) =>
    'open' in t
      ? []
      : [t, ...(t.also === undefined ? [] : [t.also])].map(
          ({ closed, owner }) =>
            `SELECT '${closed}' AS kind, r.${t.key ?? 'id'} AS id, ${owner} AS owner, ${t.type ?? 'NULL'} AS type, ${t.status ?? 'NULL'} AS status FROM ids CROSS JOIN ${table} r ON r.${t.key ?? 'id'} = ids.id ${t.from ?? ''} WHERE r.workspace_id = @ws AND ${owner} IS NOT NULL`,
        ),
  )
  .join(' UNION ALL ')}`;

const TASKS =
  'SELECT t.id AS id, t.status AS status, t.entity_kind AS k, t.entity_id AS e FROM json_each(?) i CROSS JOIN task t ON t.id = i.value WHERE t.workspace_id = ? AND t.entity_id IS NOT NULL';
/** The contacts among the ids of a call: the first question. */
export const CONTACTS_NAMED = 'SELECT id FROM contact WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))';
/** Id and name of the contact at the end of a merge chain, as `survivorOf` finds it. */
export const SURVIVOR = `WITH RECURSIVE chain (id, name, next, hop) AS (
  SELECT id, name, merged_into_id, 1 FROM contact WHERE workspace_id = @ws AND id = @id
  UNION ALL
  SELECT c.id, c.name, c.merged_into_id, chain.hop + 1 FROM chain JOIN contact c ON c.id = chain.next AND c.workspace_id = @ws WHERE chain.hop < 16
) SELECT id, name FROM chain WHERE next IS NULL`;
/**
 * What the door reads before EVERY write. It can only refuse, and an approval passes the door again on the day it runs, so
 * these reads are no part of what a person approved and need no pin (`test/agent/vorschlag-pin.test.mjs`).
 */
export const DOOR_READS: readonly string[] = [CONTACTS_NAMED, SURVIVOR, LOOKUP, TASKS];

/** Read before every write, so it is compiled once per open book. */
const compiled = new WeakMap<object, { all: (args: object) => unknown[] }>();

function owned(ctx: WorkspaceContext, ids: readonly string[]): ErasedRecord[] {
  const { db } = ctx.store;
  const lookup = compiled.get(db) ?? db.prepare(LOOKUP);
  compiled.set(db, lookup);
  return lookup.all({ ws: ctx.workspaceId, ids: JSON.stringify(ids) }) as unknown as ErasedRecord[];
}

/** A call with this many ids is an import: it first asks whether the book has erased anybody at all. */
const MANY = 100;

/** The records of erased contacts among these ids. `erased` answers for one contact; a task belongs to what it is about. */
export function recordsOfErased(ctx: WorkspaceContext, ids: readonly string[], erased: (contactId: string) => boolean): ErasedRecord[] {
  if (ids.length === 0) return [];
  if (ids.length > MANY && ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND name = ? LIMIT 1').get(ctx.workspaceId, ANONYMISED_NAME) === undefined) return [];
  const records = owned(ctx, ids);
  const tasks = ctx.store.db
    .prepare(TASKS)
    .all(JSON.stringify(ids), ctx.workspaceId) as { id: string; status: string; k: string; e: string }[];
  if (tasks.length > 0) {
    const about = new Map(owned(ctx, [...new Set(tasks.map((t) => t.e))]).map((r) => [r.id, r.owner]));
    for (const t of tasks) {
      const owner = t.k === 'contact' ? t.e : about.get(t.e);
      if (owner !== undefined) records.push({ kind: 'task', id: t.id, owner, type: null, status: t.status });
    }
  }
  return records.filter((r) => erased(r.owner));
}

/** The first record of an erased contact that this verb may not name, or undefined. Each record is judged by itself. */
export function refusedRecord(verb: string, input: Input, records: readonly ErasedRecord[], lives: (contactId: unknown) => boolean): ErasedRecord | undefined {
  return records.find((r) => {
    const may = EVERY_KIND[verb] ?? ERASED_RECORD_MAY[r.kind][verb];
    return may === undefined || (may !== true && !may(input, r, lives));
  });
}
