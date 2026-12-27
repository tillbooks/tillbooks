/**
 * US-G00.10: the own fields of a record that is being created, and what a record still lacks.
 *
 * Whoever creates a record hands its own fields over with it (`customFields`), so record and values are stored in one
 * transaction. A field with a start value begins with it on every way a record comes to be (a person, an agent, an
 * import, an offer accepted by the customer): a start value nobody sees being set is still set. Only a value of the
 * wrong shape refuses here. What a compulsory field left empty does is the company's setting
 * `customization.required_missing`: `mark` stores the record and names the field, `stop` refuses the act a person or an
 * agent asks for (`ownFieldsProblem`, called at the verb), never what TILL makes by itself: a recurring invoice or a
 * till receipt does not wait for a field, and neither does a credit note, which takes back what is already out.
 *
 * Ruling R27: which fields a kind of record has is said to its readers only. Who may create a record but not read its
 * kind hears that something is missing, never what, and hands no own fields over.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { readCapabilityForKind } from '../access/actionCapabilities.js';
import { entityKindDef, tenantColumnOf } from './entities.js';
import { contactOfTheBook, isValidFieldValue, listFieldDefs, MAX_VALUE_BYTES, REQUIRED_MISSING_SETTING, setFieldValue } from './fields.js';
import type { FieldDefView } from './fields.js';

/** A compulsory field without a value, with its name so the caller can say it. */
export interface MissingField {
  key: string;
  labelI18n: Record<string, string>;
}

const defsOf = (ctx: WorkspaceContext, kind: string): FieldDefView[] => (listFieldDefs(ctx, { entityKind: kind }) as unknown as { fieldDefs: FieldDefView[] }).fieldDefs;

/** Nothing stands in the field. A yes or no never lacks its answer: a box that is not ticked says no. */
const isEmpty = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);

const lacks = (defs: readonly FieldDefView[], values: Readonly<Record<string, unknown>>): MissingField[] =>
  defs.filter((d) => d.required && d.type !== 'bool' && isEmpty(Object.hasOwn(values, d.key) ? values[d.key] : undefined)).map((d) => ({ key: d.key, labelI18n: d.labelI18n }));

/** Does the field take this value for a new record? A contact must be one of this book, as `set_field_value` asks. */
const takes = (ctx: WorkspaceContext, def: FieldDefView, value: unknown): boolean =>
  isValidFieldValue(def.type, value, def.options) && (def.type !== 'contact_ref' || contactOfTheBook(ctx, value as string));

/** The values a new record gets: what was handed over, and the start value where nothing was said about a field. */
function valuesFor(ctx: WorkspaceContext, kind: string, given: unknown): { defs: FieldDefView[]; values: Record<string, unknown> } | Err {
  const defs = defsOf(ctx, kind);
  const values: Record<string, unknown> = {};
  // A start value the field no longer takes (a contact that is gone) is left out: it never holds a record back.
  for (const d of defs) if (!isEmpty(d.defaultValue) && takes(ctx, d, d.defaultValue)) values[d.key] = d.defaultValue;
  if (given === undefined || given === null) return { defs, values };
  if (typeof given !== 'object' || Array.isArray(given)) return err('invalid_input', { field: 'customFields' });
  const entries = Object.entries(given as Record<string, unknown>);
  // The right to write the field is the right to write the record (`set_field_value`'s rule): no way around it here.
  const right = entityKindDef(kind)?.editCapability;
  if (entries.length > 0 && right !== undefined) {
    for (const needed of [right, readCapabilityForKind(kind)]) {
      const may = ctx.capabilities.assert(needed);
      if (!may.ok) return may as Err;
    }
  }
  for (const [key, value] of entries) {
    const def = defs.find((d) => d.key === key);
    if (def === undefined) return err('not_found', { fieldKey: key, entityKind: kind });
    if (isEmpty(value)) {
      delete values[key];
      continue;
    }
    if (!isValidFieldValue(def.type, value, def.options)) return err('invalid_value', { fieldKey: key, type: def.type });
    if (!takes(ctx, def, value)) return err('invalid_value', { fieldKey: key, type: def.type, reason: 'no_such_contact' });
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_VALUE_BYTES) return err('value_too_large', { fieldKey: key, max: MAX_VALUE_BYTES });
    values[key] = value;
  }
  return { defs, values };
}

/** What a creation says about its own fields, before anything is written: a value of the wrong shape, or, under `stop`, the empty compulsory ones. */
export function ownFieldsProblem(ctx: WorkspaceContext, kind: string, given: unknown): Err | undefined {
  const plan = valuesFor(ctx, kind, given);
  if ('ok' in plan) return plan;
  // A document is stored as a draft in any case: it waits when it goes out (`documentWaitsForFields`).
  return kind === 'document' ? undefined : stopsOver(ctx, kind, lacks(plan.defs, plan.values));
}

const readsKind = (ctx: WorkspaceContext, kind: string): boolean => ctx.capabilities.assert(readCapabilityForKind(kind)).ok;

function stopsOver(ctx: WorkspaceContext, kind: string, missing: readonly MissingField[]): Err | undefined {
  if (missing.length === 0 || getSetting<string>(ctx, REQUIRED_MISSING_SETTING) !== 'stop') return undefined;
  return err('own_fields_missing', { entityKind: kind, ...(readsKind(ctx, kind) ? { fields: missing } : { withheld: { fields: ['fields'], capability: readCapabilityForKind(kind) } }) });
}

/**
 * The own fields of a record about to be created: checked now, stored with `store(id)` inside the transaction that
 * writes the record, and `told` is what its answer says (`ownFieldsMissing`, only when a compulsory one is empty).
 */
export function beginOwnFields(
  ctx: WorkspaceContext,
  kind: string,
  given: unknown,
  /** The record of the same kind this one is made from: it says what that one says, and nothing it does not say. */
  madeFrom?: string,
): { ok: true; store: (entityId: string) => void; told: { ownFieldsMissing?: MissingField[] } } | Err {
  const plan = madeFrom === undefined ? valuesFor(ctx, kind, given) : { defs: defsOf(ctx, kind), values: carriedFrom(ctx, kind, madeFrom) };
  if ('ok' in plan) return plan;
  const missing = lacks(plan.defs, plan.values);
  return {
    ok: true,
    told: missing.length > 0 && readsKind(ctx, kind) ? { ownFieldsMissing: missing } : {},
    store: (entityId) => {
      for (const [fieldKey, value] of Object.entries(plan.values)) {
        const done = setFieldValue(ctx, { entityKind: kind, entityId, fieldKey, value });
        // Checked above, so a refusal is a fault: it takes the record back with it.
        if (!done.ok) throw new Error(`own field ${kind}.${fieldKey}: ${done.error}`);
      }
    },
  };
}

/** The compulsory own fields one record lacks; none for an id nobody has here. */
export function ownFieldsMissing(ctx: WorkspaceContext, kind: string, entityId: string): MissingField[] {
  const defs = defsOf(ctx, kind);
  const entity = entityKindDef(kind);
  if (entity === undefined || !defs.some((d) => d.required)) return [];
  if (ctx.store.db.prepare(`SELECT 1 FROM ${entity.table} WHERE ${entity.idColumn} = ? AND ${tenantColumnOf(entity)} = ?`).get(entityId, ctx.workspaceId) === undefined) return [];
  const rows = ctx.store.db
    .prepare('SELECT d.key AS key, v.value AS value FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id WHERE v.workspace_id = ? AND v.entity_kind = ? AND v.entity_id = ?')
    .all(ctx.workspaceId, kind, entityId) as { key: string; value: string }[];
  return lacks(defs, Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown])));
}

/** What an answer about a record says of them: nothing when it lacks none. */
export function ownFieldsTold(ctx: WorkspaceContext, kind: string, entityId: string): { ownFieldsMissing?: MissingField[] } {
  const missing = ownFieldsMissing(ctx, kind, entityId);
  return missing.length > 0 && readsKind(ctx, kind) ? { ownFieldsMissing: missing } : {};
}

/** Do these records hold no own field but the start values? Then nobody typed one. */
export function startValuesOnly(ctx: WorkspaceContext, kind: string, entityIds: readonly string[]): boolean {
  const rows = ctx.store.db
    .prepare(`SELECT v.entity_kind AS kind, v.value AS value, d.default_value AS start FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id WHERE v.workspace_id = ? AND v.entity_id IN (${entityIds.map(() => '?').join(', ')})`)
    .all(ctx.workspaceId, ...entityIds) as { kind: string; value: string; start: string | null }[];
  return rows.every((r) => r.kind === kind && r.value === r.start);
}

/** Under `stop` a document that is a draft goes out only once its compulsory own fields are filled. */
export function documentWaitsForFields(ctx: WorkspaceContext, documentId: unknown): Result | undefined {
  if (typeof documentId !== 'string' || getSetting<string>(ctx, REQUIRED_MISSING_SETTING) !== 'stop') return undefined;
  const row = ctx.store.db.prepare('SELECT status, type FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { status: string; type: string } | undefined;
  return row?.status === 'draft' && row.type !== 'credit_note' ? stopsOver(ctx, 'document', ownFieldsMissing(ctx, 'document', documentId)) : undefined;
}

/** A document made from another one of the same kind of record says the same about the same deal: its own fields come along. */
function carriedFrom(ctx: WorkspaceContext, kind: string, fromId: string): Record<string, unknown> {
  const defs = new Map(defsOf(ctx, kind).map((d) => [d.key, d]));
  const rows = ctx.store.db
    .prepare('SELECT d.key AS key, v.value AS value FROM custom_field_value v JOIN custom_field_def d ON d.id = v.field_def_id WHERE v.workspace_id = ? AND v.entity_kind = ? AND v.entity_id = ?')
    .all(ctx.workspaceId, kind, fromId) as { key: string; value: string }[];
  const kept: Record<string, unknown> = {};
  for (const { key, value } of rows) {
    const def = defs.get(key);
    const all = JSON.parse(value) as unknown;
    // Of several choices the ones still offered come along.
    const held = def?.type === 'multiselect' && Array.isArray(all) ? all.filter((one) => isValidFieldValue('multiselect', [one], def.options)) : all;
    // A value the field no longer offers stays with the record that holds it.
    if (def !== undefined && !isEmpty(held) && takes(ctx, def, held)) kept[key] = held;
  }
  return kept;
}
