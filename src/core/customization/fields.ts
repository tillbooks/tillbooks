/**
 * G00 OP7, custom fields: typed, validated, per-workspace columns on any OP3-registered entity.
 *
 * NOTHING IN HERE SWITCHES ON AN ENTITY KIND. Every entity-specific fact comes from the OP3 registry
 * (`entities.ts`), so a capability that lands next month gets custom fields by adding a row there and
 * changing not one line of this file. That is the whole design: sixty-two specs reference G00, and a
 * framework that needed a case per consumer would be sixty-two edits pretending to be a framework.
 *
 * THE RESERVED-KEY LIST IS DERIVED, NEVER HAND-MAINTAINED. §6b demanded that a custom field can never
 * shadow a real column, "derived, not hand-maintained, from each entity's own §H-ENUM registry, so it
 * can never silently drift out of sync". The honest way to do that is to ask the database: the columns
 * of the entity's own base table, read from `PRAGMA table_info` at call time. A hand-written list would
 * be correct on the day it was written and wrong on the first migration, and nobody would notice
 * because the failure is silent (a custom field quietly shadowing `status` or `vat_code`).
 *
 * A `money`-TYPED FIELD IS DATA, NEVER A POSTING. This module imports nothing from `core/ledger` or
 * `core/payments` and must not: a custom field holding Rappen is a note about a record, and the moment
 * it could move a figure G00 would be a second posting path (P3). The import scan in §8 is what makes
 * that structural rather than a promise, and the absence of those imports here is the thing it scans.
 *
 * G00 WRITES NO AUDIT ROW, and that is the spec's own call rather than an oversight. §7 says
 * "§H-LEDGER/§H-AUDIT untouched" and §6b says defining a field or setting a value is CONFIGURATION,
 * not a business event worth recording or triggering on. An earlier draft of this module stamped
 * `custom_field_def` rows into the audit log; `app/src/surfaces/Periods/audit-vocabulary.test.ts`
 * caught it immediately, because every token the engine emits owes a translation in A03's Objekt
 * filter, which G00 does not own. Auditing a schema change is a defensible idea and a good follow-up;
 * it belongs to a change that owns the A03 vocabulary and both its catalogues, not to this one.
 *
 * A VALUE IS NEVER TRUNCATED AND NEVER DELETED. Custom data reaches the audit trail, the exports and
 * the backups, so every limit below is a REFUSAL: silently shortening something a person typed is a
 * data-loss bug wearing a validation costume. Archiving a def leaves every value in place and readable
 * through `listFieldValues`, which is why archive is a flag and there is no cascade in the schema.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { KIND_CREATED_BY } from './createdKinds.js';
import { entityKindDef, tenantColumnOf } from './entities.js';
import type { EntityKindDef } from './entities.js';
import { ENTITY_KIND_IDS } from './entities.js';
import { isGovernedSeat } from '../access/capability.js';
import { readCapabilityForKind } from '../access/actionCapabilities.js';
import { recordsWithheld } from '../access/recordReaders.js';
import { formDef } from './forms/defs.js';
import { keyFromName, sameName, SHIPPED_NAMES, textNames } from './fieldNames.js';
import { getSetting } from '../settings/settings.js';
// G24 K1 (US-G24.3): the one configuration ledger every configuration writer calls.
import { configWriteTx, recordConfigChange, stateJson } from './package/ledger.js';

/**
 * The nine field types (§H-ENUM, fixed by §6b).
 *
 * A tenth type is a core capability addition (a new validator here, a new renderer in
 * `CustomFieldRow`, a new formatter in F01), not a per-workspace toggle. Single-sourcing it is what
 * lets every consumer trust "typed and validated" without re-checking.
 */
export const FIELD_TYPES: readonly string[] = [
  'text',
  'number',
  'money',
  'date',
  'bool',
  'select',
  'multiselect',
  'contact_ref',
  'entity_ref',
];

const FIELD_TYPE_SET: ReadonlySet<string> = new Set(FIELD_TYPES);

/** Types whose `options` list is the value domain, and therefore may not be empty. */
const OPTION_TYPES: ReadonlySet<string> = new Set(['select', 'multiselect']);

/** The machine name shape. Lowercase snake, so it can be a column alias and a `cf:` suffix safely. */
const KEY_RE = /^[a-z][a-z0-9_]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The limits, each a refusal rather than a truncation. See the module note. */
export const MAX_KEY_LENGTH = 64;
export const MAX_LABEL_LENGTH = 200;
export const MAX_OPTIONS = 100;
export const MAX_VALUE_BYTES = 8192;
export const MAX_FIELDS_PER_KIND = 200;

/** US-G00.8: whether a field without an English name takes the German one (`from_german`) or is refused until it has its own. */
export const FIELD_LABEL_EN_SETTING = 'customization.field_label_en';

/** US-G00.10: a compulsory field left empty is marked on the record (`mark`), or it stops the act (`stop`). */
export const REQUIRED_MISSING_SETTING = 'customization.required_missing';

/** The locales a label must be legible in. `de-CH` is required: this product ships in German first. */
const REQUIRED_LABEL_LOCALES: readonly string[] = ['de-CH', 'en'];

interface FieldDefRow {
  id: string;
  workspace_id: string;
  entity_kind: string;
  key: string;
  label_i18n: string;
  type: string;
  options: string | null;
  retired_options: string | null;
  required: number;
  default_value: string | null;
  sort: number;
  archived: number;
  draft: number;
  created_at: string;
  updated_at: string;
}

interface FieldValueRow {
  id: string;
  field_def_id: string;
  entity_kind: string;
  entity_id: string;
  value: string;
  updated_at: string;
}

export interface FieldDefView {
  fieldDefId: string;
  entityKind: string;
  key: string;
  labelI18n: Record<string, string>;
  type: string;
  options: string[] | null;
  /**
   * K0 fix-field-options: the options a define dropped while records still held them. Present only when there are
   * any, so a field with nothing retired answers exactly as before.
   */
  retiredOptions?: string[];
  required: boolean;
  defaultValue: unknown;
  sort: number;
  archived: boolean;
  draft: boolean;
}

function retiredOf(row: Pick<FieldDefRow, 'retired_options'>): string[] {
  return row.retired_options === null || row.retired_options === undefined ? [] : (JSON.parse(row.retired_options) as string[]);
}

/**
 * K0 fix-field-options: the options a define drops while stored values still hold them. Every option that was on the
 * field (live or already retired) and is not in the new list is retired when a value of this field holds it; one no
 * value holds is dropped. In the order the field listed them. Naming a retired option again brings it back, because
 * it is then in `next`.
 */
function optionsToRetire(ctx: WorkspaceContext, row: FieldDefRow, next: readonly string[] | null): string[] {
  if (next === null) return [];
  const before = [...(row.options === null ? [] : (JSON.parse(row.options) as string[])), ...retiredOf(row)];
  const gone = before.filter((o, i) => !next.includes(o) && before.indexOf(o) === i);
  if (gone.length === 0) return [];
  const held = new Set<string>();
  const values = ctx.store.db
    .prepare('SELECT value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ?')
    .all(ctx.workspaceId, row.id) as { value: string }[];
  for (const v of values) {
    const parsed = JSON.parse(v.value) as unknown;
    if (typeof parsed === 'string') held.add(parsed);
    else if (Array.isArray(parsed)) for (const x of parsed) if (typeof x === 'string') held.add(x);
  }
  return gone.filter((o) => held.has(o));
}

function mapDef(row: FieldDefRow): FieldDefView {
  const retired = retiredOf(row);
  return {
    fieldDefId: row.id,
    entityKind: row.entity_kind,
    key: row.key,
    labelI18n: textNames(JSON.parse(row.label_i18n)),
    type: row.type,
    options: row.options === null ? null : (JSON.parse(row.options) as string[]),
    ...(retired.length > 0 ? { retiredOptions: retired } : {}),
    required: row.required === 1,
    defaultValue: row.default_value === null ? null : JSON.parse(row.default_value),
    sort: row.sort,
    archived: row.archived === 1,
    draft: row.draft === 1,
  };
}

/**
 * The columns of an entity's base table, lowercased, as the reserved-key set.
 *
 * Read live from SQLite rather than from a list, for the reason in the module note. Both the
 * snake_case column and its camelCase wire spelling are reserved, because the collision that matters
 * is at the READ edge (a `cf:` column merged next to a base column in a report or a saved view), and
 * there the two spellings are the same name.
 */
function reservedKeysFor(ctx: WorkspaceContext, table: string): ReadonlySet<string> {
  const rows = ctx.store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  const reserved = new Set<string>();
  for (const row of rows) {
    const column = row.name.toLowerCase();
    reserved.add(column);
    reserved.add(column.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()));
  }
  return reserved;
}

/** The names a caller gives, without the languages left blank (for English a null is blank too). What is no text stays, to be refused. */
function givenNames(labelI18n: unknown): unknown {
  if (typeof labelI18n !== 'object' || labelI18n === null || Array.isArray(labelI18n)) return labelI18n;
  return Object.fromEntries(
    Object.entries(labelI18n).filter(([lang, name]) => lang === 'de-CH' || !(name === undefined || (typeof name === 'string' && name.trim() === '') || (lang === 'en' && name === null))),
  );
}

/** The names as they are stored: without an English one the German one stands for it, unless the company asks for its own. */
function withEnglishName(ctx: WorkspaceContext, labelI18n: unknown): unknown {
  const given = givenNames(labelI18n);
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return given;
  const labels = given as Record<string, unknown>;
  if (labels['en'] !== undefined || getSetting<string>(ctx, FIELD_LABEL_EN_SETTING) !== 'from_german') return labels;
  return { ...labels, en: labels['de-CH'] };
}

/**
 * US-G00.8: does this kind of record already have a field of this name? One of its own (archived and drafts too, each
 * named so the caller can open it or bring it back), or one TILL ships: a column of the record or a field of its form.
 */
function nameTaken(ctx: WorkspaceContext, entity: EntityKindDef, names: readonly string[], except?: string): Err | null {
  const wanted = new Map(names.map((n) => [sameName(n), n]));
  const own = ctx.store.db
    .prepare('SELECT * FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ? ORDER BY archived, draft, sort, key')
    .all(ctx.workspaceId, entity.kind) as FieldDefRow[];
  for (const row of own) {
    if (row.id === except) continue;
    if (Object.values(textNames(JSON.parse(row.label_i18n))).some((n) => wanted.has(sameName(n)))) return err('field_name_taken', { entityKind: entity.kind, ...whichField(row) });
  }
  const shipped = [
    ...[...reservedKeysFor(ctx, entity.table)].map((c) => c.replace(/_/g, ' ')),
    ...(formDef(entity.kind)?.groups ?? []).flatMap((g) => g.fields).flatMap((field) => Object.values(field.label)),
    ...(SHIPPED_NAMES[entity.kind] ?? []),
  ];
  const builtin = shipped.map((n) => wanted.get(sameName(n))).find((n) => n !== undefined);
  return builtin === undefined ? null : err('field_name_builtin', { entityKind: entity.kind, name: builtin });
}

/** What a refusal says about the field that is in the way, so the caller can open it or bring it back. */
function whichField(row: FieldDefRow): Record<string, unknown> {
  return { fieldDefId: row.id, labelI18n: textNames(JSON.parse(row.label_i18n)), archived: row.archived === 1, draft: row.draft === 1 };
}

const mayReadKind = (ctx: WorkspaceContext, kind: string): boolean => ctx.capabilities.assert(readCapabilityForKind(kind)).ok;

/** What an answer about a field may carry to somebody who does not read its kind of record: nothing about the field. */
const SAYS_NOTHING: ReadonlySet<string> = new Set(['ok', 'error', 'entityKind', 'key', 'created', 'fieldDefId', 'max', 'type', 'allowed', 'name', 'language', 'field']);

/**
 * Ruling R27 for the writes: a field is answered only to a reader of its kind of record. Somebody who may change fields but
 * not read, say, the pay slips still gets their write done and still hears that a name is taken, without id, name or
 * values of the field that has it. It stands OUTSIDE the idempotency memory, which gives a stored answer to any caller.
 * How many values keep a type fixed is a number about the records, so it needs the reader of all of them.
 */
function forReader(ctx: WorkspaceContext, kind: string, res: Result): Result {
  if (entityKindDef(kind) === undefined) return res;
  if (!mayReadKind(ctx, kind)) {
    const own = res.ok && res['created'] === true ? { fieldDefId: (res as unknown as { fieldDef: FieldDefView }).fieldDef.fieldDefId } : {};
    const kept = Object.entries(res).filter(([k]) => SAYS_NOTHING.has(k) && k !== 'fieldDefId');
    const left = Object.keys(res).filter((k) => !SAYS_NOTHING.has(k) || k === 'fieldDefId');
    if (left.length === 0) return res;
    return { ...Object.fromEntries(kept), ...own, withheld: { fields: left, capability: readCapabilityForKind(kind) } } as unknown as Result;
  }
  const hidden = res.ok || res['values'] === undefined ? undefined : recordsWithheld(ctx, kind);
  if (hidden === undefined) return res;
  const { values: _values, ...rest } = res as Err;
  return { ...rest, withheld: withheldFields(['values'], hidden) } as unknown as Err;
}

/** The verbs whose answer is a field. */
const FIELD_ANSWERS: ReadonlySet<string> = new Set(['define_field', 'update_field', 'confirm_field', 'archive_field', 'restore_field']);

/** The stored answer of an approved proposal as THIS caller may read it: approving, or having asked, is no right to read the kind. */
export function fieldAnswerForReader<T extends Result>(ctx: WorkspaceContext, verb: string, answer: T): T {
  const kind = FIELD_ANSWERS.has(verb) ? (answer as unknown as { fieldDef?: FieldDefView }).fieldDef?.entityKind : undefined;
  if (kind !== undefined) return forReader(ctx, kind, answer) as T;
  // US-G00.10: which compulsory own field is empty is said to who reads the kind of record.
  const made = KIND_CREATED_BY[verb];
  if (made === undefined || !('ownFieldsMissing' in answer) || mayReadKind(ctx, made)) return answer;
  const { ownFieldsMissing: _names, ...rest } = answer as Record<string, unknown>;
  return rest as T;
}

function withheldFields(fields: readonly string[], why: { readonly capability: string | null }): Record<string, unknown> {
  return { fields, ...(why.capability === null ? {} : { capability: why.capability }) };
}

function freeKeyFor(ctx: WorkspaceContext, entity: EntityKindDef, name: string): string {
  const used = ctx.store.db.prepare('SELECT key FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ?').all(ctx.workspaceId, entity.kind) as { key: string }[];
  return keyFromName(name, new Set([...reservedKeysFor(ctx, entity.table), ...used.map((r) => r.key)]), MAX_KEY_LENGTH);
}

/** Validate a `label_i18n` object: present, both locales, every language a non-empty text within the cap. */
function labelProblem(labelI18n: unknown): string | undefined {
  if (typeof labelI18n !== 'object' || labelI18n === null || Array.isArray(labelI18n)) {
    return 'invalid_label';
  }
  const labels = labelI18n as Record<string, unknown>;
  for (const locale of REQUIRED_LABEL_LOCALES) {
    const value = labels[locale];
    if (typeof value !== 'string' || value.trim().length === 0) return 'invalid_label';
  }
  if (!Object.values(labels).every((v) => typeof v === 'string')) return 'invalid_label';
  return Object.values(labels).some((v) => (v as string).length > MAX_LABEL_LENGTH) ? 'label_too_long' : undefined;
}

/**
 * Is `value` a legal instance of `type`?
 *
 * `money` IS AN INTEGER RAPPEN COUNT AND NOTHING ELSE. A float here would be a rounding error stored
 * permanently, and the one thing this ledger never does is keep money in a type that cannot hold it.
 */
/** `Date.parse` rolls 31 February over into March: a day exists when it reads back as itself. */
function isCalendarDay(day: string): boolean {
  const at = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === day;
}

function valueFitsType(type: string, value: unknown, options: readonly string[] | null): boolean {
  switch (type) {
    case 'text':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'money':
      return typeof value === 'number' && Number.isInteger(value);
    case 'date':
      return typeof value === 'string' && ISO_DATE_RE.test(value) && isCalendarDay(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'select':
      return typeof value === 'string' && options !== null && options.includes(value);
    case 'multiselect':
      return (
        Array.isArray(value) &&
        options !== null &&
        value.every((v) => typeof v === 'string' && options.includes(v))
      );
    // A reference is an id string, and its shape is all this judges: the referenced record may legitimately be
    // archived or gone by now, and a framework that refused a value because a related row moved would be a foreign
    // key wearing the wrong hat. The consumer resolves it at the read edge and degrades honestly (P9).
    case 'contact_ref':
    case 'entity_ref':
      return typeof value === 'string' && value.length > 0;
    default:
      return false;
  }
}

function readDefById(ctx: WorkspaceContext, fieldDefId: string): FieldDefRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM custom_field_def WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, fieldDefId) as FieldDefRow | undefined;
}

function readDefByKey(ctx: WorkspaceContext, entityKind: string, key: string): FieldDefRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ? AND key = ?')
    .get(ctx.workspaceId, entityKind, key) as FieldDefRow | undefined;
}

/**
 * G24 K1: a field definition's state as the configuration ledger records it (and the revert compares): what a
 * person set, plus the two flags. `retiredOptions` is derived from the stored values, so it is not part of it.
 */
export interface FieldState {
  labelI18n: Record<string, string>;
  type: string;
  options: string[] | null;
  required: boolean;
  defaultValue: unknown;
  sort: number;
  archived: boolean;
  draft: boolean;
}

function fieldStateOf(row: FieldDefRow): FieldState {
  const parse = (json: string | null): unknown => {
    if (json === null) return null;
    try {
      return JSON.parse(json) as unknown;
    } catch {
      return null;
    }
  };
  return {
    labelI18n: (parse(row.label_i18n) ?? {}) as Record<string, string>,
    type: row.type,
    options: parse(row.options) as string[] | null,
    required: row.required === 1,
    defaultValue: parse(row.default_value),
    sort: row.sort,
    archived: row.archived === 1,
    draft: row.draft === 1,
  };
}

/** The ledger's JSON of a field definition's state; null when no definition exists. */
function fieldStateJson(row: FieldDefRow | undefined): string | null {
  return row === undefined ? null : stateJson(fieldStateOf(row));
}

/** G24 K1: the current state of `<kind>.<key>` in this workspace as the ledger writes it (null: no definition). */
export function currentFieldStateJson(ctx: WorkspaceContext, entityKind: string, key: string): string | null {
  return fieldStateJson(readDefByKey(ctx, entityKind, key));
}

function recordField(ctx: WorkspaceContext, op: 'create' | 'update' | 'confirm' | 'archive' | 'unarchive' | 'draft', before: FieldDefRow | undefined, after: FieldDefRow): void {
  const b = fieldStateJson(before);
  const a = fieldStateJson(after);
  if (b === a) return;
  recordConfigChange(ctx, { area: 'fields', object: `fields.${after.entity_kind}.${after.key}`, op, before: b, after: a });
}

/**
 * G24 K1 (US-G24.4): the revert's restore of a definition's two flags. Archived and draft are flags, never deletes,
 * so restoring them loses nothing: every stored value stays. Bringing a field back (`archived` false) is refused
 * `too_many_fields` when the kind is already at its limit, as `defineField` refuses a new one. No capability check
 * here: the revert asserted `manage_custom_fields` for the row first.
 */
export function restoreFieldFlags(ctx: WorkspaceContext, entityKind: string, key: string, flags: { archived: boolean; draft: boolean }): Result {
  const row = readDefByKey(ctx, entityKind, key);
  if (row === undefined) return err('not_found', { entityKind, key });
  const archived = flags.archived ? 1 : 0;
  const draft = flags.draft ? 1 : 0;
  if (row.archived === archived && row.draft === draft) return ok({ fieldDef: mapDef(row), changed: false });
  if (row.archived === 1 && archived === 0) {
    const liveCount = (
      ctx.store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ? AND archived = 0').get(ctx.workspaceId, row.entity_kind) as {
        n: number;
      }
    ).n;
    if (liveCount >= MAX_FIELDS_PER_KIND) return err('too_many_fields', { entityKind: row.entity_kind, max: MAX_FIELDS_PER_KIND });
  }
  ctx.store.db
    .prepare('UPDATE custom_field_def SET archived = ?, draft = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(archived, draft, ctx.clock.now(), ctx.workspaceId, row.id);
  const after = readDefById(ctx, row.id) as FieldDefRow;
  const op = row.archived !== archived ? (archived === 1 ? 'archive' : 'unarchive') : draft === 1 ? 'draft' : 'confirm';
  recordField(ctx, op, row, after);
  return ok({ fieldDef: mapDef(after), changed: true });
}

export interface DefineFieldInput {
  entityKind: string;
  /** Left out for a NEW field: the engine makes it from the name, and an existing field is never touched (US-G00.8). */
  key?: string;
  /** With a key: this is a new field, so a key that is taken is refused instead of replaced. */
  newField?: boolean;
  labelI18n: Record<string, string>;
  type: string;
  options?: string[];
  required?: boolean;
  defaultValue?: unknown;
  sort?: number;
  idempotencyKey?: string;
}

/**
 * Define a custom field, or patch an existing one.
 *
 * `entityKind` AND `type` ARE IMMUTABLE ONCE A VALUE EXISTS. Re-defining a live field's type would
 * leave every stored value a legal instance of a type nobody declared, which is silent corruption:
 * the values would read back, and read back wrong. Label, options, required, default and sort stay
 * editable, because none of them can invalidate what is already stored: an option dropped while records still hold
 * it is RETIRED (K0 fix-field-options, `retiredOptions`), kept for those records and never offered again.
 *
 * P8, DRAFT BY DEFAULT FOR THE AGENT ACTOR. A field defined by `agent` (D13) lands `draft = 1` and is
 * invisible to the default `listFieldDefs` read until a human calls `confirmField`. The spec routed
 * this through A26's approval dial; A26 is not built, and a draft with no confirmer would be a field
 * that could never be used, so the confirmer is an explicit verb held by `manage_custom_fields`.
 */
export function defineField(ctx: WorkspaceContext, input: DefineFieldInput, mode: 'write' | 'screen' | 'inner' = 'write'): Result {
  const run = (): Result => {
    const entity = entityKindDef(input.entityKind);
    if (entity === undefined) {
      return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
    }

    if (input.newField !== undefined && typeof input.newField !== 'boolean') return err('invalid_input', { field: 'newField' });
    const nameless = input.key === undefined || input.key === null;
    const existing = typeof input.key === 'string' ? readDefByKey(ctx, entity.kind, input.key) : undefined;
    // The German name stands in for the English one of a NEW field. A field that is there has an English name somebody may
    // have given it: a whole definition that leaves it out is refused, never written over it.
    const labels = existing === undefined || mode === 'inner' ? withEnglishName(ctx, input.labelI18n) : givenNames(input.labelI18n);
    if (nameless || input.newField === true) {
      const labelIssue = labelProblem(labels);
      if (labelIssue !== undefined) return err(labelIssue, {});
      if (existing !== undefined) return err('field_key_taken', { entityKind: entity.kind, key: existing.key, ...whichField(existing) });
      const taken = nameTaken(ctx, entity, Object.values(labels as Record<string, string>));
      if (taken !== null) return taken;
    }
    const key = nameless ? freeKeyFor(ctx, entity, (labels as Record<string, string>)['de-CH'] as string) : typeof input.key === 'string' ? input.key : '';
    if (key.length > MAX_KEY_LENGTH) return err('key_too_long', { key, max: MAX_KEY_LENGTH });
    if (!KEY_RE.test(key)) return err('invalid_key', { key });
    if (reservedKeysFor(ctx, entity.table).has(key.toLowerCase())) {
      return err('reserved_key', { key, entityKind: entity.kind });
    }

    if (!FIELD_TYPE_SET.has(input.type)) {
      return err('invalid_type', { type: input.type, allowed: [...FIELD_TYPES] });
    }
    // A kind may declare a NARROWER admissible set on its registry row (`fieldTypes`, a per-kind
    // FACT exactly like `tenantColumn`, never a switch in here: the structural scan in
    // `test/customization/entity-registry.test.mjs` holds this file free of any kind literal). The
    // first consumer is E04's mail-thread kind, where a free-form type could smuggle
    // correspondence into the value table and defeat OP6's index-never-copy; the refusal names
    // the kind's own admissible list.
    if (entity.fieldTypes !== undefined && !entity.fieldTypes.includes(input.type)) {
      return err('type_not_allowed_for_kind', {
        type: input.type,
        entityKind: entity.kind,
        allowed: [...entity.fieldTypes],
      });
    }

    const labelIssue = labelProblem(labels);
    if (labelIssue !== undefined) return err(labelIssue, { key });

    let options: string[] | null = null;
    if (OPTION_TYPES.has(input.type)) {
      const given = input.options;
      if (!Array.isArray(given) || given.length === 0) return err('options_required', { key });
      if (given.length > MAX_OPTIONS) return err('too_many_options', { key, max: MAX_OPTIONS });
      if (!given.every((o) => typeof o === 'string' && o.length > 0)) return err('invalid_options', { key });
      if (new Set(given).size !== given.length) return err('duplicate_option', { key });
      options = [...given];
    } else if (input.options !== undefined) {
      // Accepting and ignoring it would tell the caller their domain was recorded when it was not.
      return err('options_not_allowed', { key, type: input.type });
    }

    if (input.defaultValue !== undefined && input.defaultValue !== null) {
      if (!valueFitsType(input.type, input.defaultValue, options)) {
        return err('invalid_default', { key, type: input.type });
      }
      // A start value nobody could type into the record is no start value.
      if (input.type === 'contact_ref' && !contactOfTheBook(ctx, input.defaultValue as string)) {
        return err('invalid_default', { key, type: input.type, reason: 'no_such_contact' });
      }
    }

    const now = ctx.clock.now();
    const labelJson = JSON.stringify(labels);
    const optionsJson = options === null ? null : JSON.stringify(options);
    const defaultJson = input.defaultValue === undefined ? null : JSON.stringify(input.defaultValue);
    const required = input.required === true ? 1 : 0;
    const sort = Number.isInteger(input.sort) ? (input.sort as number) : 0;

    if (existing !== undefined) {
      if (existing.type !== input.type) {
        const valueCount = (
          ctx.store.db
            .prepare('SELECT COUNT(*) AS n FROM custom_field_value WHERE field_def_id = ?')
            .get(existing.id) as { n: number }
        ).n;
        if (valueCount > 0) {
          return err('type_immutable', { key, storedType: existing.type, values: valueCount });
        }
      }
      // K0 fix-field-options: an option stored values still hold is retired, never silently dropped.
      const retired = optionsToRetire(ctx, existing, options);
      // G23: the configuration package's pure screen stops before the first write (every G00 check ran). K0 critic L4:
      // it names the options the define would retire, so the package preview says so instead of a bare "changed".
      if (mode === 'screen') return ok({ screened: true, created: false, ...(retired.length > 0 ? { retiresOptions: retired } : {}) });
      ctx.store.db
        .prepare(
          `UPDATE custom_field_def
             SET label_i18n = ?, type = ?, options = ?, retired_options = ?, required = ?, default_value = ?, sort = ?,
                 updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
        )
        .run(labelJson, input.type, optionsJson, retired.length > 0 ? JSON.stringify(retired) : null, required, defaultJson, sort, now, ctx.workspaceId, existing.id);
      const updated = readDefById(ctx, existing.id) as FieldDefRow;
      recordField(ctx, 'update', existing, updated);
      return ok({ fieldDef: mapDef(updated), created: false });
    }

    const liveCount = (
      ctx.store.db
        .prepare(
          'SELECT COUNT(*) AS n FROM custom_field_def WHERE workspace_id = ? AND entity_kind = ? AND archived = 0',
        )
        .get(ctx.workspaceId, entity.kind) as { n: number }
    ).n;
    if (liveCount >= MAX_FIELDS_PER_KIND) {
      return err('too_many_fields', { entityKind: entity.kind, max: MAX_FIELDS_PER_KIND });
    }
    if (mode === 'screen') return ok({ screened: true, created: true });

    // P8. The actor IS the dial until A26 ships one: 'agent' is the D13 actor every MCP client that
    // is not the Studio resolves to, so an agent reshaping the schema stages the change and a human
    // releases it.
    // Read through the ONE governed-seat rule (`isGovernedSeat`), so a served agent member's field
    // lands as a draft like the local agent's.
    const draft = isGovernedSeat(ctx.store, ctx.actor) ? 1 : 0;
    const id = ctx.ids.next('cfd');
    ctx.store.db
      .prepare(
        `INSERT INTO custom_field_def
           (id, workspace_id, entity_kind, key, label_i18n, type, options, required, default_value,
            sort, archived, draft, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        entity.kind,
        key,
        labelJson,
        input.type,
        optionsJson,
        required,
        defaultJson,
        sort,
        draft,
        now,
        now,
      );
    const created = readDefById(ctx, id) as FieldDefRow;
    recordField(ctx, 'create', undefined, created);
    return ok({ fieldDef: mapDef(created), created: true });
  };

  // G24 K1: a write and its ledger row commit together; the package's pure screen opens no transaction.
  if (mode !== 'write') return run();
  const res =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'define_field', () => configWriteTx(ctx, run))
      : configWriteTx(ctx, run);
  return forReader(ctx, input.entityKind, res);
}

/**
 * One write on one field by its id: remembered by its key, its ledger row in the same transaction (G24 K1; a refusal after
 * a write rolls the write back, K1C-6), and answered only as far as the caller reads the field's kind.
 */
function fieldWrite(ctx: WorkspaceContext, verb: string, input: { fieldDefId: string; idempotencyKey?: string }, run: () => Result): Result {
  const res =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, verb, () => configWriteTx(ctx, run))
      : configWriteTx(ctx, run);
  // By the field that was asked for, and by the one a remembered answer is about: neither reaches who may not read it.
  const kinds = [readDefById(ctx, input.fieldDefId)?.entity_kind, (res as unknown as { fieldDef?: FieldDefView }).fieldDef?.entityKind];
  return [...new Set(kinds)].filter((k): k is string => k !== undefined).reduce((r, kind) => forReader(ctx, kind, r), res);
}

/**
 * Release a P8 draft field so everyone can see it. The human half of draft-by-default.
 *
 * Idempotent by construction as well as by key: confirming a live field is a successful no-op, because
 * "make sure this field is live" is a state assertion and re-asserting it must not be an error.
 */
export function confirmField(
  ctx: WorkspaceContext,
  input: { fieldDefId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const row = readDefById(ctx, input.fieldDefId);
    if (row === undefined) return err('not_found', { fieldDefId: input.fieldDefId });
    if (row.draft === 0) return ok({ fieldDef: mapDef(row), confirmed: false });
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE custom_field_def SET draft = 0, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(now, ctx.workspaceId, row.id);
    const confirmed = readDefById(ctx, row.id) as FieldDefRow;
    recordField(ctx, 'confirm', row, confirmed);
    return ok({ fieldDef: mapDef(confirmed), confirmed: true });
  };

  return fieldWrite(ctx, 'confirm_field', input, run);
}

/**
 * Archive a field. A FLAG, NEVER A DELETE, and every stored value survives untouched.
 *
 * The reference count comes back so the surface can warn ("Referenziert in 2 Ansichten") rather than
 * refuse: refusing would strand the operator, and destroying the references would destroy someone
 * else's saved view. Honest degradation at the consumer is the P9 answer.
 */
export function archiveField(
  ctx: WorkspaceContext,
  input: { fieldDefId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const row = readDefById(ctx, input.fieldDefId);
    if (row === undefined) return err('not_found', { fieldDefId: input.fieldDefId });

    const referencingViews = (
      ctx.store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM saved_view
            WHERE workspace_id = ? AND entity_kind = ? AND (columns LIKE ? OR columns LIKE ?)`,
        )
        // `field.<key>`: how a table of the Studio names the column (US-G00.17).
        .get(ctx.workspaceId, row.entity_kind, `%"cf:${row.key}"%`, `%"field.${row.key}"%`) as { n: number }
    ).n;

    if (row.archived === 1) {
      return ok({ fieldDef: mapDef(row), archived: false, referencingViews });
    }
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE custom_field_def SET archived = 1, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(now, ctx.workspaceId, row.id);
    const archivedRow = readDefById(ctx, row.id) as FieldDefRow;
    recordField(ctx, 'archive', row, archivedRow);
    return ok({
      fieldDef: mapDef(archivedRow),
      archived: true,
      referencingViews,
    });
  };

  return fieldWrite(ctx, 'archive_field', input, run);
}

/**
 * US-G00.9: bring an archived field back. Its values were never gone. A draft that was put away comes back as the draft
 * it was, so an agent's field still waits for a person.
 */
export function restoreField(ctx: WorkspaceContext, input: { fieldDefId: string; idempotencyKey?: string }): Result {
  const run = (): Result => {
    const row = readDefById(ctx, input.fieldDefId);
    if (row === undefined) return err('not_found', { fieldDefId: input.fieldDefId });
    const done = restoreFieldFlags(ctx, row.entity_kind, row.key, { archived: false, draft: row.draft === 1 });
    return done.ok ? ok({ fieldDef: (done as unknown as { fieldDef: FieldDefView }).fieldDef, restored: row.archived === 1 }) : done;
  };
  return fieldWrite(ctx, 'restore_field', input, run);
}

export interface UpdateFieldInput {
  fieldDefId: string;
  /** The names that change; a language left out stays, a blank one goes (the English one then follows the German). */
  labelI18n?: Record<string, string>;
  type?: string;
  addOptions?: string[];
  dropOptions?: string[];
  /** The order of the values; one it does not name keeps its place after them. */
  optionOrder?: string[];
  /** Where single values stand: each right after another one, or first. Nothing else moves. */
  placeOptions?: { option: string; after?: string }[];
  required?: boolean;
  /** null takes the default value away. */
  defaultValue?: unknown;
  sort?: number;
  idempotencyKey?: string;
}

const isPlaces = (v: unknown): v is { option: string; after?: string }[] =>
  Array.isArray(v) && v.every((p) => typeof p === 'object' && p !== null && typeof p.option === 'string' && (p.after === undefined || p.after === null || typeof p.after === 'string'));

const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');

/** The whole definition a change leads to, every rule of the change checked, or the refusal. Nothing is written. */
function changedField(ctx: WorkspaceContext, row: FieldDefRow, input: UpdateFieldInput): Err | { ok: true; now: FieldDefView; to: DefineFieldInput } {
  if (row.archived === 1) return err('field_archived', { fieldKey: row.key });
  const now = mapDef(row);
  if (input.placeOptions !== undefined && !isPlaces(input.placeOptions)) return err('invalid_input', { field: 'placeOptions' });
  for (const list of ['addOptions', 'dropOptions', 'optionOrder'] as const) {
    if (input[list] !== undefined && !isTexts(input[list])) return err('invalid_input', { field: list });
  }
  if (input.required !== undefined && typeof input.required !== 'boolean') return err('invalid_input', { field: 'required' });
  if (input.sort !== undefined && !Number.isInteger(input.sort)) return err('invalid_input', { field: 'sort' });

  let labels = now.labelI18n;
  if (input.labelI18n !== undefined) {
    const given = input.labelI18n as unknown;
    if (typeof given !== 'object' || given === null || Array.isArray(given)) return err('invalid_label', { key: row.key });
    const asked = given as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...now.labelI18n, ...asked };
    // An English name that only repeated the German one follows it, until somebody gives it its own.
    if (asked['de-CH'] !== undefined && asked['en'] === undefined && now.labelI18n['en'] === now.labelI18n['de-CH']) merged['en'] = merged['de-CH'];
    const named = withEnglishName(ctx, merged);
    const issue = labelProblem(named);
    if (issue !== undefined) return err(issue, { key: row.key });
    labels = named as Record<string, string>;
    // Every name that becomes another one is looked up, whichever language it is in, as a new field's are.
    const renamed = Object.keys(labels).filter((lang) => sameName(labels[lang] as string) !== sameName(now.labelI18n[lang] ?? '')).map((lang) => labels[lang] as string);
    const entity = entityKindDef(row.entity_kind);
    const taken = renamed.length > 0 && entity !== undefined ? nameTaken(ctx, entity, renamed, row.id) : null;
    if (taken !== null) return taken;
  }

  const type = input.type ?? now.type;
  let options = now.options;
  if (OPTION_TYPES.has(type)) {
    const drop = new Set(input.dropOptions ?? []);
    options = [...(now.options ?? []), ...(input.addOptions ?? [])].filter((o, i, all) => all.indexOf(o) === i && !drop.has(o));
    const place = new Map((input.optionOrder ?? []).map((o, i) => [o, i]));
    if (place.size > 0) options = [...options].sort((a, b) => (place.get(a) ?? place.size) - (place.get(b) ?? place.size));
    options = placed(options, input.placeOptions ?? []);
  } else {
    if (input.addOptions !== undefined || input.dropOptions !== undefined || input.optionOrder !== undefined || input.placeOptions !== undefined) return err('options_not_allowed', { key: row.key, type });
    options = null;
  }

  return {
    ok: true,
    now,
    to: {
      entityKind: row.entity_kind,
      key: row.key,
      labelI18n: labels,
      type,
      ...(options === null ? {} : { options }),
      required: input.required ?? now.required,
      // A default value that was one of the dropped values goes with it: the field could not be stored otherwise.
      ...(input.defaultValue !== undefined ? { defaultValue: input.defaultValue } : now.defaultValue === null || (options !== null && !valueFitsType(type, now.defaultValue, options)) || type !== now.type ? {} : { defaultValue: now.defaultValue }),
      sort: input.sort ?? now.sort,
    },
  };
}

/**
 * US-G00.9: change what a field is called, whether it must be filled, which values it offers. Only what is named moves:
 * a value or a name somebody else changed meanwhile stays, which `define_field` with its whole definition cannot promise.
 * Every rule is `defineField`'s own. `before` is the input that takes it back; the same again writes nothing.
 */
export function updateField(ctx: WorkspaceContext, input: UpdateFieldInput): Result {
  const run = (): Result => {
    const row = readDefById(ctx, input.fieldDefId);
    if (row === undefined) return err('not_found', { fieldDefId: input.fieldDefId });
    const change = changedField(ctx, row, input);
    if (!change.ok) return change;
    const { now, to } = change;
    const done = defineField(ctx, to, 'inner');
    if (!done.ok) return done;
    const next = (done as unknown as { fieldDef: FieldDefView }).fieldDef;
    const before = takesBack(ctx, now, next, input);
    return ok({ fieldDef: next, changed: Object.keys(before).length > 0, before });
  };
  // Ruling R27: a field of a kind the caller may not read is not there, checked before anything about it is said.
  const kind = readDefById(ctx, input.fieldDefId)?.entity_kind;
  if (kind !== undefined && !mayReadKind(ctx, kind)) return err('not_found', { fieldDefId: input.fieldDefId });
  return fieldWrite(ctx, 'update_field', input, run);
}

/** What a waiting proposal does to a field, for the card a person approves: the field as it is and as it would be. */
export interface FieldChangeFact {
  entityKind: string;
  /** Null for a field that is not there yet. */
  before: FieldState | null;
  /** Null when the engine would refuse the change as things stand. */
  after: FieldState | null;
}

/** The change a `define_field`, `update_field` or `restore_field` input makes; null for who may not read the kind, or for no field. */
export function fieldChangeOf(ctx: WorkspaceContext, verb: 'define_field' | 'update_field' | 'restore_field', input: Record<string, unknown>): FieldChangeFact | null {
  const kind = typeof input['entityKind'] === 'string' ? input['entityKind'] : '';
  const row =
    verb !== 'define_field'
      ? readDefById(ctx, typeof input['fieldDefId'] === 'string' ? input['fieldDefId'] : '')
      : typeof input['key'] === 'string' && input['newField'] !== true
        ? readDefByKey(ctx, kind, input['key'])
        : undefined;
  if (row === undefined && (verb !== 'define_field' || entityKindDef(kind) === undefined)) return null;
  const entityKind = row?.entity_kind ?? kind;
  if (!mayReadKind(ctx, entityKind)) return null;
  const before = row === undefined ? null : { ...fieldStateOf(row), labelI18n: textNames(fieldStateOf(row).labelI18n) };
  if (verb === 'restore_field') return { entityKind, before, after: before === null ? null : { ...before, archived: false } };
  const change = verb === 'update_field' && row !== undefined ? changedField(ctx, row, input as unknown as UpdateFieldInput) : null;
  if (change !== null && !change.ok) return { entityKind, before, after: null };
  const to = change?.to ?? (input as unknown as DefineFieldInput);
  // What only the write itself checks (a type that stored values fix, an unknown type, a choice without a value) counts too.
  if (!defineField(ctx, to, 'screen').ok) return { entityKind, before, after: null };
  return {
    entityKind,
    before,
    after: {
      labelI18n: textNames(row === undefined ? withEnglishName(ctx, to.labelI18n) : to.labelI18n),
      type: to.type,
      options: to.options ?? null,
      required: to.required === true,
      defaultValue: to.defaultValue ?? null,
      sort: to.sort ?? 0,
      archived: before?.archived ?? false,
      draft: before?.draft ?? false,
    },
  };
}

/** Each named value right after the one it names, or first; one that is not there, or whose neighbour is not, stays put. */
function placed(options: readonly string[], places: readonly { option: string; after?: string }[]): string[] {
  let list = [...options];
  for (const { option, after } of places) {
    const rest = list.filter((o) => o !== option);
    const at = after === undefined || after === null ? 0 : rest.indexOf(after) + 1;
    if (rest.length === list.length || (at === 0 && after !== undefined && after !== null)) continue;
    list = [...rest.slice(0, at), option, ...rest.slice(at)];
  }
  return list;
}

/**
 * The input that takes a change back: only what this change moved, each name and each value on its own. What somebody else
 * changes in between (the other language, one more value, the order) is not in it, so an undo leaves it alone.
 */
function takesBack(ctx: WorkspaceContext, was: FieldDefView, is: FieldDefView, asked: UpdateFieldInput): Record<string, unknown> {
  const before: Record<string, unknown> = {};
  const names: Record<string, string> = {};
  for (const lang of new Set([...Object.keys(was.labelI18n), ...Object.keys(is.labelI18n)])) {
    if (was.labelI18n[lang] !== is.labelI18n[lang]) names[lang] = was.labelI18n[lang] ?? '';
  }
  const [wasDe, wasEn, isDe, isEn] = [was.labelI18n['de-CH'], was.labelI18n['en'], is.labelI18n['de-CH'], is.labelI18n['en']];
  if (names['de-CH'] !== undefined && (asked.labelI18n?.['en'] ?? undefined) === undefined && wasEn === wasDe && isEn === isDe) {
    // The English name only followed the German one, and follows it back.
    delete names['en'];
  } else if (names['en'] !== undefined && wasEn === wasDe && getSetting<string>(ctx, FIELD_LABEL_EN_SETTING) === 'from_german') {
    // It had none of its own: take the given one away, and it follows the German one again.
    names['en'] = '';
  } else if (names['de-CH'] !== undefined && names['en'] === undefined && wasEn !== undefined && isEn === isDe) {
    // The new German name happens to read like the English one, which would then follow it back: say it stays.
    names['en'] = wasEn;
  }
  if (Object.keys(names).length > 0) before['labelI18n'] = names;
  if (is.type !== was.type) before['type'] = was.type;
  if (is.required !== was.required) before['required'] = was.required;
  if (is.sort !== was.sort) before['sort'] = was.sort;
  if (JSON.stringify(is.defaultValue) !== JSON.stringify(was.defaultValue)) before['defaultValue'] = was.defaultValue;
  if (!OPTION_TYPES.has(was.type)) return before;

  const old = was.options ?? [];
  const now = is.options ?? [];
  const gone = old.filter((o) => !now.includes(o));
  const came = now.filter((o) => !old.includes(o));
  if (gone.length > 0) before['addOptions'] = gone;
  if (came.length > 0 && OPTION_TYPES.has(is.type)) before['dropOptions'] = came;
  const keptOld = old.filter((o) => now.includes(o));
  const keptNow = now.filter((o) => old.includes(o));
  if (JSON.stringify(keptOld) !== JSON.stringify(keptNow)) before['optionOrder'] = old;
  else if (JSON.stringify([...keptNow, ...gone]) !== JSON.stringify(old)) {
    before['placeOptions'] = gone.map((option) => {
      const at = old.indexOf(option);
      return at === 0 ? { option } : { option, after: old[at - 1] as string };
    });
  }
  return before;
}

/** The records a count reads: what a list of this kind shows, so without the archived ones where the kind has them. */
function liveRecords(ctx: WorkspaceContext, entity: EntityKindDef): string {
  const columns = (ctx.store.db.prepare(`PRAGMA table_info(${entity.table})`).all() as { name: string }[]).map((c) => c.name);
  const live = columns.includes('archived') ? ' AND archived = 0' : columns.includes('archived_at') ? ' AND archived_at IS NULL' : '';
  const rows = entity.rows === undefined ? '' : ` AND ${entity.rows}`;
  return `SELECT ${entity.idColumn} AS id FROM ${entity.table} WHERE ${tenantColumnOf(entity)} = ?${rows}${live}`;
}

interface FieldCounts {
  /** How many of `records` hold a value. */
  filled: number;
  /** How many values are stored at all, on an archived record too: while there is one the type is fixed (`type_immutable`). */
  held: number;
  /** For a choice, how many stored values hold each of its values: what `optionsToRetire` asks before it lets one go. */
  options?: Record<string, number>;
}

/**
 * US-G00.9: how many records there are, how many hold a value of each field, and how many hold each value of a choice.
 * Two reads for the whole kind, however many fields it has.
 */
function countsOf(ctx: WorkspaceContext, entity: EntityKindDef, defs: readonly FieldDefView[]): { records: number; counts: Map<string, FieldCounts> } {
  const db = ctx.store.db;
  const live = liveRecords(ctx, entity);
  const records = (db.prepare(`SELECT COUNT(*) AS n FROM (${live})`).get(ctx.workspaceId) as { n: number }).n;
  const counts = new Map<string, FieldCounts>(
    defs.map((d) => [d.fieldDefId, OPTION_TYPES.has(d.type) ? { filled: 0, held: 0, options: Object.fromEntries([...(d.options ?? []), ...(d.retiredOptions ?? [])].map((o) => [o, 0])) } : { filled: 0, held: 0 }]),
  );
  const perField = db
    .prepare(`SELECT v.field_def_id AS id, COUNT(*) AS held, SUM(v.entity_id IN (${live})) AS filled FROM custom_field_value v WHERE v.workspace_id = ? AND v.entity_kind = ? GROUP BY v.field_def_id`)
    .all(ctx.workspaceId, ctx.workspaceId, entity.kind) as { id: string; held: number; filled: number }[];
  for (const r of perField) {
    const c = counts.get(r.id);
    if (c !== undefined) Object.assign(c, { filled: r.filled, held: r.held });
  }
  const choices = defs.filter((d) => OPTION_TYPES.has(d.type)).map((d) => d.fieldDefId);
  if (choices.length > 0) {
    const rows = db
      .prepare(`SELECT field_def_id AS id, value, COUNT(*) AS n FROM custom_field_value WHERE workspace_id = ? AND field_def_id IN (${choices.map(() => '?').join(', ')}) GROUP BY field_def_id, value`)
      .all(ctx.workspaceId, ...choices) as { id: string; value: string; n: number }[];
    for (const r of rows) {
      const options = counts.get(r.id)?.options;
      if (options === undefined) continue;
      for (const o of ([] as unknown[]).concat(JSON.parse(r.value) as unknown)) if (typeof o === 'string') options[o] = (options[o] ?? 0) + r.n;
    }
  }
  return { records, counts };
}

/** US-G00.9: the kinds of record that have own fields, with how many; `mayRead` leaves out what the caller may not read. */
export function listFieldKinds(ctx: WorkspaceContext, mayRead: (kind: string) => boolean): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT entity_kind AS kind, SUM(archived = 0 AND draft = 0) AS fields, SUM(archived = 0 AND draft = 1) AS drafts, SUM(archived) AS archived
         FROM custom_field_def WHERE workspace_id = ? GROUP BY entity_kind`,
    )
    .all(ctx.workspaceId) as { kind: string; fields: number; drafts: number; archived: number }[];
  const by = new Map(rows.map((r) => [r.kind, r]));
  return ok({
    kinds: ENTITY_KIND_IDS.filter(mayRead).map((kind) => {
      const r = by.get(kind);
      return { entityKind: kind, fields: r?.fields ?? 0, drafts: r?.drafts ?? 0, archived: r?.archived ?? 0 };
    }),
  });
}

/**
 * The defs for an entity kind (P5). The source every entity editor and every column picker calls.
 *
 * Drafts and archived defs are OPT-IN. A default read that included either would put a field nobody
 * approved, or a field somebody retired, onto every screen that renders this kind.
 */
export function listFieldDefs(
  ctx: WorkspaceContext,
  input: { entityKind: string; includeArchived?: boolean; includeDrafts?: boolean; withCounts?: boolean },
): Result {
  const entity = entityKindDef(input.entityKind);
  if (entity === undefined) {
    return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
  }
  const clauses = ['workspace_id = ?', 'entity_kind = ?'];
  if (input.includeArchived !== true) clauses.push('archived = 0');
  if (input.includeDrafts !== true) clauses.push('draft = 0');
  const rows = ctx.store.db
    .prepare(`SELECT * FROM custom_field_def WHERE ${clauses.join(' AND ')} ORDER BY sort, key`)
    .all(ctx.workspaceId, entity.kind) as FieldDefRow[];
  const fieldDefs = rows.map(mapDef);
  if (input.withCounts !== true) return ok({ entityKind: entity.kind, fieldDefs });
  // A number about the records is said only to who may read all of them: never a zero in its place (`recordReaders.ts`).
  const hidden = recordsWithheld(ctx, entity.kind);
  if (hidden !== undefined) return ok({ entityKind: entity.kind, fieldDefs, withheld: withheldFields(['records', 'filled', 'held', 'optionCounts'], hidden) });
  const { records, counts } = countsOf(ctx, entity, fieldDefs);
  return ok({
    entityKind: entity.kind,
    ...(entity.computed === true ? {} : { records }),
    fieldDefs: fieldDefs.map((d) => {
      const c = counts.get(d.fieldDefId);
      return { ...d, filled: c?.filled ?? 0, held: c?.held ?? 0, ...(c?.options === undefined ? {} : { optionCounts: c.options }) };
    }),
  });
}

/** Is there such a contact in this company? Archived and merged ones count: they are there to be read. */
export function contactOfTheBook(ctx: WorkspaceContext, contactId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) !== undefined;
}

/** A record saved again with the value it has is not refused for what became of the contact meanwhile. */
function holdsAlready(ctx: WorkspaceContext, fieldDefId: string, entityId: string, value: unknown): boolean {
  const held = ctx.store.db
    .prepare('SELECT value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ? AND entity_id = ?')
    .get(ctx.workspaceId, fieldDefId, entityId) as { value: string } | undefined;
  return held !== undefined && held.value === JSON.stringify(value);
}

/**
 * Set one custom value on one record.
 *
 * THIS VERB HOLDS NO POLICY OF ITS OWN. Its capability is the one the OWNING entity requires, resolved
 * through the OP3 registry at the registry boundary (`CAPABILITY_FOR_ACTION`), so a custom field on a
 * journal entry is exactly as hard to write as the journal entry. G00 never opens a side door around
 * another capability's RBAC (§4).
 *
 * A DRAFT OR ARCHIVED DEF REFUSES, and refusing loudly is the point: the GUI never renders an input
 * for either, so this path is agent-only, and accepting a value nobody can see would be a write that
 * looks like it worked.
 */
export function setFieldValue(
  ctx: WorkspaceContext,
  input: { entityKind: string; entityId: string; fieldKey: string; value: unknown; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const entity = entityKindDef(input.entityKind);
    if (entity === undefined) {
      return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
    }
    const def = readDefByKey(ctx, entity.kind, input.fieldKey);
    if (def === undefined) return err('not_found', { fieldKey: input.fieldKey, entityKind: entity.kind });
    if (def.archived === 1) return err('field_archived', { fieldKey: input.fieldKey });
    if (def.draft === 1) return err('field_draft', { fieldKey: input.fieldKey });

    // §H-TENANT. The record must exist IN THIS WORKSPACE: without the tenant clause a value could be
    // hung on another tenant's row id, and the value table would then leak across the boundary.
    // `tenantColumnOf` is `workspace_id` for every domain table; for the one self-tenant kind
    // (A23's roster row) it is the primary key itself, so the check degenerates to "the record IS
    // the current workspace", which is the boundary: no mandate annotates another from inside.
    const target = ctx.store.db
      .prepare(`SELECT 1 FROM ${entity.table} WHERE ${entity.idColumn} = ? AND ${tenantColumnOf(entity)} = ?`)
      .get(input.entityId, ctx.workspaceId);
    if (target === undefined) {
      return err('entity_not_found', { entityKind: entity.kind, entityId: input.entityId });
    }

    const options = def.options === null ? null : (JSON.parse(def.options) as string[]);
    if (input.value === null || input.value === undefined) {
      // US-G00.10: a compulsory field may be emptied where the company marks it instead of stopping the work.
      if (def.required === 1 && getSetting<string>(ctx, REQUIRED_MISSING_SETTING) === 'stop') return err('value_required', { fieldKey: def.key });
      ctx.store.db
        .prepare('DELETE FROM custom_field_value WHERE field_def_id = ? AND entity_id = ?')
        .run(def.id, input.entityId);
      return ok({ fieldKey: def.key, entityId: input.entityId, cleared: true });
    }
    // K0 fix-field-options: a retired option is never offered for a new value, but the record that holds it may keep
    // it (a multiselect saved with its other choices changed carries it back unchanged).
    const retired = retiredOf(def);
    let admissible = options;
    if (options !== null && retired.length > 0) {
      const held = ctx.store.db
        .prepare('SELECT value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ? AND entity_id = ?')
        .get(ctx.workspaceId, def.id, input.entityId) as { value: string } | undefined;
      const heldValues = held === undefined ? [] : ([] as unknown[]).concat(JSON.parse(held.value) as unknown);
      admissible = [...options, ...retired.filter((o) => heldValues.includes(o))];
    }
    if (!valueFitsType(def.type, input.value, admissible)) {
      return err('invalid_value', { fieldKey: def.key, type: def.type });
    }

    if (def.type === 'contact_ref' && !contactOfTheBook(ctx, input.value as string) && !holdsAlready(ctx, def.id, input.entityId, input.value)) {
      return err('invalid_value', { fieldKey: def.key, type: def.type, reason: 'no_such_contact' });
    }

    const json = JSON.stringify(input.value);
    if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
      return err('value_too_large', { fieldKey: def.key, max: MAX_VALUE_BYTES });
    }

    const now = ctx.clock.now();
    const existing = ctx.store.db
      .prepare('SELECT id FROM custom_field_value WHERE field_def_id = ? AND entity_id = ?')
      .get(def.id, input.entityId) as { id: string } | undefined;
    if (existing === undefined) {
      ctx.store.db
        .prepare(
          `INSERT INTO custom_field_value
             (id, workspace_id, field_def_id, entity_kind, entity_id, value, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('cfv'), ctx.workspaceId, def.id, entity.kind, input.entityId, json, now, now);
    } else {
      ctx.store.db
        .prepare('UPDATE custom_field_value SET value = ?, updated_at = ? WHERE id = ?')
        .run(json, now, existing.id);
    }
    return ok({ fieldKey: def.key, entityId: input.entityId, value: input.value, cleared: false });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'set_field_value', run);
  }
  return run();
}

/**
 * Every stored value on one record (P5), ARCHIVED DEFS INCLUDED and labelled.
 *
 * This is the direct read that makes archiving safe to offer. A def stops rendering as an input, and
 * its values remain readable here forever, which is the difference between retiring a field and
 * destroying what people put in it.
 *
 * It also exists so G00 needs no edit in any other capability's module: attaching custom values to
 * `get_contact`'s payload would mean G00 writing code inside A09, and a foundation that has to edit
 * its consumers is not a foundation.
 */
export function listFieldValues(
  ctx: WorkspaceContext,
  input: { entityKind: string; entityId?: string; entityIds?: readonly string[] },
): Result {
  const entity = entityKindDef(input.entityKind);
  if (entity === undefined) {
    return err('unknown_entity_kind', { entityKind: input.entityKind, known: [...ENTITY_KIND_IDS] });
  }
  if (input.entityIds !== undefined) return listManyFieldValues(ctx, entity.kind, input.entityIds);
  if (typeof input.entityId !== 'string' || input.entityId === '') return err('invalid_input', { field: 'entityId' });
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id AS def_id, d.key AS key, d.type AS type, d.archived AS archived, d.draft AS draft,
              d.label_i18n AS label_i18n, v.value AS value, v.updated_at AS updated_at
         FROM custom_field_value v
         JOIN custom_field_def d ON d.id = v.field_def_id
        WHERE v.workspace_id = ? AND v.entity_kind = ? AND v.entity_id = ?
        ORDER BY d.sort, d.key`,
    )
    .all(ctx.workspaceId, entity.kind, input.entityId) as {
    def_id: string;
    key: string;
    type: string;
    archived: number;
    draft: number;
    label_i18n: string;
    value: string;
    updated_at: string;
  }[];
  return ok({
    entityKind: entity.kind,
    entityId: input.entityId,
    values: rows.map((r) => ({
      fieldDefId: r.def_id,
      key: r.key,
      type: r.type,
      labelI18n: textNames(JSON.parse(r.label_i18n)),
      value: JSON.parse(r.value),
      archived: r.archived === 1,
      draft: r.draft === 1,
      updatedAt: r.updated_at,
    })),
  });
}

/** The most records one call reads. */
export const MAX_FIELD_VALUE_RECORDS = 500;

/**
 * The live custom field values of many records, for a list that shows a field as a column (D311): `{ <record id>: { <field
 * key>: <value> } }`. A record without a value is left out, and so are archived fields and drafts, which are no columns.
 */
function listManyFieldValues(ctx: WorkspaceContext, entityKind: string, entityIds: readonly string[]): Result {
  if (!Array.isArray(entityIds) || !entityIds.every((id) => typeof id === 'string' && id !== '')) {
    return err('invalid_input', { field: 'entityIds' });
  }
  if (entityIds.length > MAX_FIELD_VALUE_RECORDS) {
    return err('invalid_input', { field: 'entityIds', limit: MAX_FIELD_VALUE_RECORDS });
  }
  const records: Record<string, Record<string, unknown>> = {};
  if (entityIds.length === 0) return ok({ entityKind, records });
  const rows = ctx.store.db
    .prepare(
      `SELECT v.entity_id AS entity_id, d.key AS key, v.value AS value
         FROM custom_field_value v
         JOIN custom_field_def d ON d.id = v.field_def_id AND d.workspace_id = v.workspace_id
        WHERE v.workspace_id = ? AND v.entity_kind = ? AND d.archived = 0 AND d.draft = 0
          AND v.entity_id IN (${entityIds.map(() => '?').join(', ')})
        ORDER BY d.sort, d.key`,
    )
    .all(ctx.workspaceId, entityKind, ...entityIds) as { entity_id: string; key: string; value: string }[];
  for (const row of rows) (records[row.entity_id] ??= {})[row.key] = JSON.parse(row.value);
  return ok({ entityKind, records });
}

/** Exported for the value-shape guard and for any consumer that must validate before it writes. */
export function isValidFieldValue(
  type: string,
  value: unknown,
  options: readonly string[] | null,
): boolean {
  return valueFitsType(type, value, options);
}

export type { FieldValueRow };
