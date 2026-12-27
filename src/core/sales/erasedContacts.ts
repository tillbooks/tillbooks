/**
 * C00 US-C00.6: AFTER THE ERASURE. An erased contact stays in the book as a name without a person, because the law keeps
 * the papers (OR 958f). Nothing new may hang on it: no paper, no task, no changed field, or the erased person would be
 * filled in again by hand, or billed under a name nobody knows.
 *
 * TWO PLACES ASK (`standsErased`):
 *  - `erasedContactInInput`, at the one door every write passes (`ctxAction`, and `agent-gate.ts` before it drafts). It
 *    asks two things: does the call name an erased contact, and does it name a record of one (`erasedRecords.ts`)? It
 *    looks at the VALUES of the call, not at the names of its fields, so a verb registered next year is held as well,
 *    whatever it calls them.
 *  - `erasedContactRefusal`, inside the engine only where no call stands behind the act (the clock, a run over many
 *    contacts, an import whose text carries the contact).
 *
 * What stays possible is written down below with its reason: money that moves, credit notes, and what ends or tidies up.
 * No reason and no setting opens the rest. The erasure is a right of the person, not a choice of the company.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { ANONYMISED_NAME } from './erasure.js';
import { CONTACTS_NAMED, SURVIVOR, recordsOfErased, refusedRecord } from './erasedRecords.js';

type Input = Record<string, unknown>;

/** The verbs that may name an erased contact, each with the reason. A function: only this kind of call may. */
export const ERASED_CONTACT_MAY: Readonly<Record<string, { why: string; when?: (input: Input) => boolean }>> = {
  contacts_anonymise: { why: 'the erasure itself, asked again' },
  archive_contact: { why: 'puts the contact away, writes nothing about the person' },
  create_document: { why: 'a credit note gives the person money back', when: (i) => i.type === 'credit_note' },
  create_vendor_credit: { why: 'the supplier corrects a bill that exists' },
  record_payment: { why: 'money that moved has to be booked (OR 957a)' },
  allocate_payment: { why: 'money that moved has to be booked (OR 957a)' },
  book_bank_line: { why: 'a line on the bank statement has to be booked (OR 957a)' },
  confirm_match: { why: 'a line on the bank statement has to be booked (OR 957a)' },
  container_return: { why: 'a credit note gives the person a deposit back' },
  container_keep: {
    why: 'a deposit nobody comes for ends as income, or is owed again; a reason would be a text about the person',
    when: (i) => typeof i.reason !== 'string' || i.reason.trim() === '',
  },
  payroll_settlement_post: { why: 'an amount owed from a released payroll' },
  open_items_followup: {
    why: 'a day to ask again about a paper that is still open, or the end of a note; a new note would be a text about the person',
    when: (i) => typeof i.note !== 'string' || i.note.trim() === '',
  },
  landed_cost_voucher_create: { why: 'a cost of goods that are here' },
  dunning_run_exclude: {
    why: 'no reminder goes out: taken out of a run, never put back',
    when: (i) => i.putBack !== true && (typeof i.reason !== 'string' || i.reason.trim() === ''),
  },
  mark_dunning_letter_posted: { why: 'says of a letter that exists that it was posted' },
  set_invoice_account: { why: 'takes away the account chosen for the contact, writes nothing about the person', when: (i) => i.bankAccountId === null && (typeof i.reason !== 'string' || i.reason.trim() === '') },
  supplier_price_rank_set: { why: 'orders the suppliers an item already has' },
  // What only looks at the papers that stay.
  create_saved_view: { why: 'a view filters a list' },
  update_saved_view: { why: 'a view filters a list' },
  prefs_set: { why: 'a person\'s own page settings' },
  reports_save: { why: 'a report reads the book' },
  reports_update: { why: 'a report reads the book' },
  reports_run: { why: 'a report reads the book' },
  reports_schedule: { why: 'a report reads the book' },
  insights_chart_add: { why: 'a chart reads the book' },
  insights_chart_update: { why: 'a chart reads the book' },
};

/**
 * Does this contact stand erased today? The name the erasure left, and the erasure on the audit trail. Both, because a
 * living contact may carry that name (another program's export), and because before 25.12.2026 a person could be filled
 * in again after an erasure: such a contact is a customer like any other. In this order, so a living contact costs one row.
 */
export function standsErased(ctx: WorkspaceContext, contactId: string): boolean {
  const survivor = ctx.store.db.prepare(SURVIVOR).get({ ws: ctx.workspaceId, id: contactId }) as { id: string; name: string } | undefined;
  if (survivor === undefined || survivor.name !== ANONYMISED_NAME) return false;
  return (
    ctx.store.db
      .prepare("SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'contact' AND action = 'contact_anonymise' AND entity_id IN (?, ?) LIMIT 1")
      .get(ctx.workspaceId, contactId, survivor.id) !== undefined
  );
}

/**
 * A form sends along what its record already names: an employer, a contact person, a delivery address, a participant. That
 * changes nothing about the erased person, and the record of somebody who lives can still be saved. Each query answers
 * the contacts, and the project of an erased contact, that record names today. Whether the record itself is one of an
 * erased contact is the second question.
 */
export const NAMED_ALREADY: Readonly<Record<string, { id: (input: Input) => unknown; sql: string }>> = {
  // The employer of a living person. The contact the call is about is not in this answer, so an erased one stays refused.
  update_contact: { id: (i) => i.contactId, sql: 'SELECT company_contact_id AS c FROM contact WHERE workspace_id = ? AND id = ?' },
  update_document: { id: (i) => i.documentId, sql: 'SELECT contact_id AS c FROM document WHERE workspace_id = ? AND id = ?' },
  document_edit: { id: (i) => i.documentId, sql: 'SELECT contact_id AS c FROM document WHERE workspace_id = ? AND id = ?' },
  deals_update: {
    id: (i) => i.dealId,
    sql: 'SELECT j.value AS c FROM deal d, json_each(d.participant_ids) j WHERE d.workspace_id = ? AND d.id = ?',
  },
  project_update: {
    id: (i) => i.projectId,
    sql: 'SELECT j.value AS c FROM project p, json_each(json_array(p.contact_person_id, p.parent_id)) j WHERE p.workspace_id = ? AND p.id = ?',
  },
  retainer_update: { id: (i) => i.retainerId, sql: 'SELECT project_id AS c FROM retainer WHERE workspace_id = ? AND id = ?' },
  time_update: { id: (i) => i.entryId, sql: 'SELECT contact_person_id AS c FROM time_entry WHERE workspace_id = ? AND id = ?' },
  update_vendor_bill_draft: { id: (i) => i.vendorBillId, sql: 'SELECT contact_id AS c FROM vendor_bill WHERE workspace_id = ? AND id = ?' },
  po_upsert: {
    id: (i) => i.poId,
    sql: 'SELECT deliver_to_contact_id AS c FROM purchase_order WHERE workspace_id = ? AND id = ?',
  },
  requisition_upsert: {
    id: (i) => i.id,
    sql: 'SELECT l.preferred_supplier_id AS c FROM requisition_line l WHERE l.workspace_id = ? AND l.requisition_id = ?',
  },
  asset_update: { id: (i) => i.assetId, sql: 'SELECT supplier_contact_id AS c FROM asset WHERE workspace_id = ? AND id = ?' },
  hr_employee_upsert: {
    id: (i) => (i.employee as Input | undefined)?.id,
    sql: 'SELECT contact_id AS c FROM employee WHERE workspace_id = ? AND id = ?',
  },
  item_site_set: { id: (i) => i.itemId, sql: 'SELECT preferred_supplier_id AS c FROM item_site WHERE workspace_id = ? AND item_id = ?' },
};

/** Fields that never name the contact a call is about: keys, and what the caller says it saw before (`expected`). */
const NOT_A_CONTACT = new Set(['idempotencyKey', 'expected', 'workspaceId']);

/** Every text of a call short enough to be an id, with the field it stands in. */
function idsIn(value: unknown, field: string, out: Map<string, string>): void {
  if (typeof value === 'string') {
    if (value.length > 0 && value.length <= 128 && !/\s/.test(value) && !out.has(value)) out.set(value, field);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => idsIn(v, `${field}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) if (!NOT_A_CONTACT.has(k)) idsIn(v, field === '' ? k : `${field}.${k}`, out);
  }
}

function refusal(contactId: string, field: string): Err {
  return err('contact_erased', { field, contactId });
}

/** What the record of this call names today (`NAMED_ALREADY`). */
function namedAlready(ctx: WorkspaceContext, verb: string, input: Input): ReadonlySet<unknown> {
  const known = NAMED_ALREADY[verb];
  const record = known?.id(input);
  if (known === undefined || typeof record !== 'string') return new Set();
  return new Set((ctx.store.db.prepare(known.sql).all(ctx.workspaceId, record) as { c: string | null }[]).map((row) => row.c));
}

/** The erased contact a write names, with the field it stands in, or null when this verb may name it. */
function contactNamed(ctx: WorkspaceContext, verb: string, input: Input, ids: ReadonlyMap<string, string>, erased: (id: string) => boolean): Err | null {
  const may = ERASED_CONTACT_MAY[verb];
  if (may !== undefined && (may.when === undefined || may.when(input))) return null;
  const named = ctx.store.db
    .prepare(CONTACTS_NAMED)
    .all(ctx.workspaceId, JSON.stringify([...ids.keys()])) as { id: string }[];
  const gone = named.filter((c) => erased(c.id));
  if (gone.length === 0) return null;
  const already = namedAlready(ctx, verb, input);
  const fresh = gone.find((c) => !already.has(c.id));
  return fresh === undefined ? null : refusal(fresh.id, ids.get(fresh.id) as string);
}

/** The refusal of a write that names an erased contact or a record of one, or null when the call may go on. Reads only. */
export function erasedContactInInput(ctx: WorkspaceContext, verb: string, input: Input): Err | null {
  const ids = new Map<string, string>();
  idsIn(input, '', ids);
  if (ids.size === 0) return null;
  const seen = new Map<string, boolean>();
  const erased = (id: string): boolean => {
    if (!seen.has(id)) seen.set(id, standsErased(ctx, id));
    return seen.get(id) as boolean;
  };
  let refused = contactNamed(ctx, verb, input, ids, erased);
  if (refused === null) {
    const lives = (id: unknown): boolean =>
      typeof id === 'string' && !erased(id) && ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined;
    const records = recordsOfErased(ctx, [...ids.keys()], erased);
    const already = records.length === 0 ? new Set() : namedAlready(ctx, verb, input);
    const record = refusedRecord(verb, input, records.filter((r) => !already.has(r.id)), lives);
    if (record === undefined) return null;
    refused = refusal(record.owner, ids.get(record.id) as string);
  }
  // The same call again, made before the erasure: the verb hands its stored answer back and does nothing. Only where an
  // answer IS stored; a verb that keeps none (`update_contact`) would run a second time.
  if (typeof input.idempotencyKey === 'string' && ctx.store.recallIdempotent(ctx.workspaceId, input.idempotencyKey, verb) !== undefined) return null;
  return refused;
}

/** Whether this record (a paper, an order, a deal, a contact) is one of an erased contact. */
export function belongsToErased(ctx: WorkspaceContext, id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false;
  return standsErased(ctx, id) || recordsOfErased(ctx, [id], (c) => standsErased(ctx, c)).length > 0;
}

/** The same refusal inside the engine, for a contact that comes from another record or from a series. */
export function erasedContactRefusal(ctx: WorkspaceContext, contactId: string | null | undefined, field = 'contactId'): Err | null {
  if (typeof contactId !== 'string' || contactId.length === 0) return null;
  return standsErased(ctx, contactId) ? refusal(contactId, field) : null;
}
