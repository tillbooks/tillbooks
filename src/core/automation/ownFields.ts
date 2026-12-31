/**
 * AN OWN FIELD A CONDITION ASKS, READ FROM THE RECORD THAT HAS IT, OR NOT ANSWERED AT ALL.
 *
 * «Customer group is not Stammkunde» on a new invoice asks the CUSTOMER: the field stands on the contact, not on the invoice. The
 * condition used to look on the invoice alone, found nothing, and "nothing" is not «Stammkunde», so the rule acted for the very
 * customer it was meant to leave out, and its run said ok.
 *
 * TWO RULES HOLD HERE:
 *  - A field is read on the event's own record where that kind has it, else on the contact behind the record. A key the record's own
 *    kind has stays its own, even when it is archived: archiving a field never moves the question to another record.
 *  - "Not there" and "is not" are two facts. A field nobody filled in is EMPTY, which is an answer. A field that is gone, a choice
 *    that does not exist, a record without a contact is no answer: the comparison is UNKNOWN, with its reason, and the run that needed
 *    it fails by that name. It never counts as true.
 */
import { capabilityFor } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { entityKindDef, tenantColumnOf } from '../customization/entities.js';
import { listFieldValues } from '../customization/fields.js';
import { isContactErased } from '../sales/erasure.js';

interface ContactRoute {
  readonly table: string;
  /** The column naming the contact, or, with `via`, the record of that kind the contact is read from. */
  readonly column: string;
  readonly via?: string;
  /** The column naming the KIND of the record in `column` (a task hangs on any kind). */
  readonly kindColumn?: string;
}

/** Where the contact of a record stands, one row per kind. A kind without a row has none, and a condition cannot ask for it there. */
export const CONTACT_ROUTES: Readonly<Record<string, ContactRoute>> = {
  contact: { table: 'contact', column: 'id' },
  document: { table: 'document', column: 'contact_id' },
  quote: { table: 'document', column: 'contact_id' },
  payment: { table: 'payment', column: 'counterparty_id' },
  vendor_bill: { table: 'vendor_bill', column: 'contact_id' },
  payable_item: { table: 'vendor_bill', column: 'contact_id' },
  vendor_credit: { table: 'vendor_credit', column: 'contact_id' },
  supplier_prepayment: { table: 'supplier_prepayment', column: 'contact_id' },
  bill_series: { table: 'bill_series', column: 'contact_id' },
  recurring_schedule: { table: 'recurring_schedule', column: 'contact_id' },
  project: { table: 'project', column: 'contact_id' },
  deal: { table: 'deal', column: 'contact_id' },
  sales_order: { table: 'sales_order', column: 'contact_id' },
  retainer: { table: 'retainer', column: 'contact_id' },
  portal_grant: { table: 'portal_grant', column: 'contact_id' },
  po: { table: 'purchase_order', column: 'supplier_contact_id' },
  goods_receipt: { table: 'goods_receipt_doc', column: 'supplier_contact_id' },
  remittance_advice: { table: 'remittance_advice', column: 'supplier_contact_id' },
  asset: { table: 'asset', column: 'supplier_contact_id' },
  expense_claim: { table: 'expense_claim', column: 'payee_contact_id' },
  sign_request: { table: 'sign_request', column: 'signer_contact_id' },
  delivery_note: { table: 'delivery_note', column: 'sales_order_id', via: 'sales_order' },
  ebill_delivery: { table: 'ebill_deliveries', column: 'document_id', via: 'document' },
  reconciliation_match: { table: 'reconciliation_match', column: 'invoice_id', via: 'document' },
  project_phase: { table: 'project_phase', column: 'project_id', via: 'project' },
  time_entry: { table: 'time_entry', column: 'project_id', via: 'project' },
  task: { table: 'task', column: 'entity_id', kindColumn: 'entity_kind' },
};

type Scope = Pick<WorkspaceContext, 'store' | 'workspaceId'>;

/** Can a record of this kind lead to a contact at all? */
export const hasContact = (kind: string | undefined): boolean => kind !== undefined && Object.hasOwn(CONTACT_ROUTES, kind);

/** The contact of one record, or why there is none to read. A record of another company is absent (§H-TENANT). */
export function contactOf(ctx: Scope, kind: string, id: string, hops = 2): { readonly contactId: string } | { readonly unknown: 'record_missing' | 'no_contact' } {
  const route = hasContact(kind) ? CONTACT_ROUTES[kind] : undefined;
  if (route === undefined || hops < 0) return { unknown: 'no_contact' };
  const row = ctx.store.db
    .prepare(`SELECT ${route.column} AS target${route.kindColumn === undefined ? '' : `, ${route.kindColumn} AS kind`} FROM ${route.table} WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, id) as { target: string | null; kind?: string | null } | undefined;
  if (row === undefined) return { unknown: 'record_missing' };
  if (row.target === null || row.target === '') return { unknown: 'no_contact' };
  if (route.kindColumn !== undefined) return row.kind == null ? { unknown: 'no_contact' } : contactOf(ctx, row.kind, row.target, hops - 1);
  if (route.via !== undefined) return contactOf(ctx, route.via, row.target, hops - 1);
  return livingContact(ctx, row.target);
}

/** An issued document keeps the contact it was issued to; a contact merged since lives on in the one it became. */
function livingContact(ctx: Scope, contactId: string): { readonly contactId: string } | { readonly unknown: 'record_missing' } {
  const next = ctx.store.db.prepare('SELECT merged_into_id FROM contact WHERE workspace_id = ? AND id = ?').pluck();
  const seen = new Set<string>();
  let id = contactId;
  while (!seen.has(id)) {
    seen.add(id);
    const into = next.get(ctx.workspaceId, id) as string | null | undefined;
    if (into === undefined) return { unknown: 'record_missing' };
    if (into === null) break;
    id = into;
  }
  return { contactId: id };
}

/** Why a clause on an own field has no answer. Each names a fact about the field or the record, never its content. */
export const UNKNOWN_CAUSES = ['field_missing', 'field_off', 'option_missing', 'wrong_type', 'record_missing', 'no_contact', 'not_readable'] as const;
export type UnknownCause = (typeof UNKNOWN_CAUSES)[number];

/** The error code of a run such a clause stopped. */
export const conditionCode = (cause: UnknownCause): string => `condition_${cause}`;

const CUSTOM = 'custom.';
/** The key of an own field, or undefined for a place of the event. */
export const ownKeyOf = (field: string): string | undefined => (field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : undefined);

interface OwnField {
  readonly id: string;
  readonly type: string;
  readonly options: string | null;
  readonly archived: number;
  readonly draft: number;
}
export interface FieldOwner {
  readonly field: OwnField;
  /** `record`: the event's own; `contact`: the contact behind it. */
  readonly on: 'record' | 'contact';
}

/** Which record of an event about `kind` has the field, or undefined where neither has it. */
export function ownerOf(ctx: Scope, kind: string | undefined, key: string): FieldOwner | undefined {
  if (kind === undefined) return undefined;
  const read = ctx.store.db.prepare('SELECT id, type, options, archived, draft FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ? AND key = ?');
  const own = read.get(ctx.workspaceId, kind, key) as OwnField | undefined;
  if (own !== undefined) return { field: own, on: 'record' };
  const ofContact = hasContact(kind) ? (read.get(ctx.workspaceId, 'contact', key) as OwnField | undefined) : undefined;
  return ofContact === undefined ? undefined : { field: ofContact, on: 'contact' };
}

interface Clause {
  readonly field: string;
  readonly op: string;
  readonly value?: unknown;
}

/** An option taken off the field while records still hold it can still be asked for; one nobody ever had is a slip. */
function isOption(ctx: Scope, field: OwnField, value: string): boolean {
  if (((JSON.parse(field.options ?? '[]') ?? []) as unknown[]).includes(value)) return true;
  return ctx.store.db
    .prepare('SELECT 1 FROM custom_field_value v, json_each(CASE WHEN json_valid(v.value) THEN v.value ELSE \'null\' END) held WHERE v.workspace_id = ? AND v.field_def_id = ? AND held.value = ? LIMIT 1')
    .get(ctx.workspaceId, field.id, value) !== undefined;
}

/** What makes a clause unanswerable whatever the record holds: the state of its field, its choices, its type. */
export function clauseMisfit(ctx: Scope, { field }: FieldOwner, clause: Clause): UnknownCause | undefined {
  if (field.archived === 1 || field.draft === 1) return 'field_off';
  const { op, value } = clause;
  if (op === 'exists' || op === 'empty') return undefined;
  const isNumber = field.type === 'number' || field.type === 'money';
  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') return isNumber ? undefined : 'wrong_type';
  // A field of several choices holds a list: only `contains` compares with it.
  if (op === 'contains' ? isNumber || field.type === 'bool' : field.type === 'multiselect') return 'wrong_type';
  const wanted = isNumber ? 'number' : field.type === 'bool' ? 'boolean' : 'string';
  const isChoice = field.type === 'multiselect' || (field.type === 'select' && op !== 'contains');
  for (const asked of op === 'in' ? (value as unknown[]) : [value]) {
    if (asked === null) continue;
    if (typeof asked !== wanted) return 'wrong_type';
    if (isChoice && !isOption(ctx, field, asked as string)) return 'option_missing';
  }
  return undefined;
}

/** What a clause compares with: a value (undefined is EMPTY, an answer), or why there is none. */
export type OwnValue = { readonly value: unknown } | { readonly unknown: UnknownCause };

/** The record a condition is asked about. */
export interface AskedRecord {
  readonly kind?: string | undefined;
  readonly id: string;
  /** Whose rule asks: the contact is read with their right, never with that of whoever caused the event. */
  readonly author: string;
}

const isThere = (ctx: Scope, kind: string, id: string): boolean => {
  const def = entityKindDef(kind);
  return def !== undefined && ctx.store.db.prepare(`SELECT 1 FROM ${def.table} WHERE ${def.idColumn} = ? AND ${tenantColumnOf(def)} = ?`).get(id, ctx.workspaceId) !== undefined;
};

/** Read the own field a clause names, on the record that has it. */
export function readOwnField(ctx: WorkspaceContext, record: AskedRecord, clause: Clause): OwnValue {
  const owner = ownerOf(ctx, record.kind, ownKeyOf(clause.field) ?? '');
  if (owner === undefined || record.kind === undefined) return { unknown: 'field_missing' };
  const misfit = clauseMisfit(ctx, owner, clause);
  // One choice of a list that is gone does not matter to a record that holds another one of it.
  const oneOf = misfit === 'option_missing' && clause.op === 'in';
  if (misfit !== undefined && !oneOf) return { unknown: misfit };

  let { kind, id } = record as { kind: string; id: string };
  if (owner.on === 'contact') {
    if (!capabilityFor(ctx.store, ctx.workspaceId, record.author, 'read_master_data')) return { unknown: 'not_readable' };
    const found = contactOf(ctx, kind, id);
    if ('unknown' in found) return found;
    kind = 'contact';
    id = found.contactId;
  } else if (!isThere(ctx, kind, id)) return { unknown: 'record_missing' };

  const read = listFieldValues(ctx, { entityKind: kind, entityId: id });
  const held = ((read.ok ? read['values'] : []) as { fieldDefId: string; value: unknown }[]).find((v) => v.fieldDefId === owner.field.id);
  const value = held?.value ?? undefined;
  // Anonymising a contact deletes what its fields held: that is no longer known, which is not the same as empty.
  if (value === undefined && kind === 'contact' && isContactErased(ctx, id)) return { unknown: 'record_missing' };
  if (oneOf && !(clause.value as unknown[]).includes(value)) return { unknown: 'option_missing' };
  return { value };
}

/**
 * Is a clause false for certain, though its field cannot be read? What asks the contact to BE something is, where there is no contact:
 * nobody is a Stammkunde there. «is not» and «is empty» have no answer then, and never count as true.
 */
export const falseAnyway = (clause: Clause, cause: UnknownCause): boolean => cause === 'no_contact' && clause.op !== 'ne' && clause.op !== 'empty';
