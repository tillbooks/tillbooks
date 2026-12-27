/**
 * C00 US-C00.40 (row sales-tmpl): named templates for new customers.
 *
 * A template holds values for what `create_contact` takes and what is not about the one party. `create_contact` COPIES
 * them into the new contact, so a later change of the template reaches no contact, and a contact names no template.
 *
 * `CONTACT_TEMPLATE_FIELDS` is the one list: a closed record over the input of `create_contact`. A field that joins that
 * input does not compile until its line here says whether a template may hold it, and that line is all it needs: saving,
 * reading from a contact, checking and copying all walk the list.
 *
 * §H-TENANT: every statement carries `workspace_id`. Reads write nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { createContact, getContact, normalizeTags, parseContactDescription, refuseContactValues, type CreateContactInput } from './contact.js';
import { CONTACT_TEMPLATE_DEFAULT_SETTING } from './contactTemplateDefault.js';

export const CONTACT_TEMPLATE_NAME_MAX = 80;
export const CONTACT_TEMPLATE_LIMIT = 100;

type CreateField = Exclude<keyof CreateContactInput, 'idempotencyKey'>;

/** `template`: a template may hold it. `party`: it is about the one customer, so a template never does. */
export const CONTACT_TEMPLATE_FIELDS = {
  kind: 'template',
  defaultCurrency: 'template',
  paymentTermsDays: 'template',
  paymentTermsRule: 'template',
  lang: 'template',
  roles: 'template',
  segments: 'template',
  ledgerGroundingEnabled: 'template',
  // Stated on every call: whether the party buys or sells is not a preset.
  partyRole: 'party',
  name: 'party',
  address: 'party',
  vatNumber: 'party',
  email: 'party',
  description: 'party',
  companyContactId: 'party',
  // D346: whether this customer's own accounts department sends an invoice back without its reference. The rule for all is
  // `invoices.reference_required`; the mark is the exception for one, with «no» a word of its own, which a template reads as nothing.
  requiresReference: 'party',
  // The own fields of one record (G00), judged when it is made.
  customFields: 'party',
} as const satisfies Record<CreateField, 'template' | 'party'>;

type TemplateField = { [K in CreateField]: (typeof CONTACT_TEMPLATE_FIELDS)[K] extends 'template' ? K : never }[CreateField];
export type ContactTemplateValues = Pick<CreateContactInput, TemplateField>;

const FIELDS = (Object.keys(CONTACT_TEMPLATE_FIELDS) as CreateField[]).filter((f): f is TemplateField => CONTACT_TEMPLATE_FIELDS[f] === 'template');

interface TemplateRow {
  id: string;
  name: string;
  values_json: string;
  created_at: string;
  updated_at: string;
}

const nameKey = (name: string): string => name.trim().toLowerCase();

function readTemplate(ctx: WorkspaceContext, templateId: string): TemplateRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM contact_template WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, templateId) as TemplateRow | undefined;
}

function allTemplates(ctx: WorkspaceContext): TemplateRow[] {
  // In the order they were made: a new template stands at the end of the list (the page picked on 24.12.2026).
  return ctx.store.db.prepare('SELECT * FROM contact_template WHERE workspace_id = ? ORDER BY created_at, rowid').all(ctx.workspaceId) as TemplateRow[];
}

/** The stored values of the fields a template holds today; anything else in the row is not read. */
function valuesOf(row: TemplateRow): ContactTemplateValues {
  let stored: unknown;
  try {
    stored = JSON.parse(row.values_json);
  } catch {
    stored = {};
  }
  return stored !== null && typeof stored === 'object' ? held(stored as Record<string, unknown>) : {};
}

/** Whether a value says something: null, an empty list and a switch that is off are what a contact has without a template. */
const says = (value: unknown): boolean => value !== undefined && value !== null && value !== false && !(Array.isArray(value) && value.length === 0);

function held(source: Record<string, unknown>): ContactTemplateValues {
  return Object.fromEntries(FIELDS.filter((f) => says(source[f])).map((f) => [f, source[f]]));
}

const defaultTemplateId = (ctx: WorkspaceContext): string => getSetting<string>(ctx, CONTACT_TEMPLATE_DEFAULT_SETTING);

function mapTemplate(ctx: WorkspaceContext, row: TemplateRow) {
  return {
    id: row.id,
    name: row.name,
    values: valuesOf(row),
    isDefault: row.id === defaultTemplateId(ctx),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** `contact_templates`: every template, in the order they were made. Writes nothing. */
export function listContactTemplates(ctx: WorkspaceContext): Result {
  return ok({ templates: allTemplates(ctx).map((row) => mapTemplate(ctx, row)) });
}

export interface SaveContactTemplateInput {
  /** The template to change; absent makes a new one. */
  templateId?: string;
  name?: string;
  /** The whole set of values; a field that is null or absent is left out of the template. */
  values?: Record<string, unknown>;
  /** Read the values from this contact; `values` beside it wins field by field. */
  fromContactId?: string;
  idempotencyKey?: string;
}

/** The values a save names, or its refusal. A field a template never holds is refused by name, never dropped. */
function namedValues(ctx: WorkspaceContext, input: SaveContactTemplateInput): { values: ContactTemplateValues | undefined } | { refusal: Err } {
  if (input.values !== undefined && (input.values === null || typeof input.values !== 'object' || Array.isArray(input.values))) {
    return { refusal: err('invalid_input', { field: 'values' }) };
  }
  const unknown = Object.keys(input.values ?? {}).find((f) => !(FIELDS as readonly string[]).includes(f));
  if (unknown !== undefined) return { refusal: err('invalid_input', { field: `values.${unknown}`, reason: 'not_a_template_field', allowed: [...FIELDS] }) };
  let source: Record<string, unknown> | undefined = input.values;
  if (input.fromContactId !== undefined) {
    const read = getContact(ctx, { contactId: input.fromContactId });
    if (!read.ok) return { refusal: read as Err };
    source = { ...held(read.contact as Record<string, unknown>), ...input.values };
  }
  if (source === undefined) return { values: undefined };
  const refused = refuseContactValues(held(source));
  if (refused !== null) return { refusal: refused };
  // Tags are stored as a contact stores them: trimmed, once each, no blanks.
  const tags = (['roles', 'segments'] as const).filter((f) => Array.isArray(source[f])).map((f) => [f, normalizeTags(f, source[f] as string[])]);
  return { values: held({ ...source, ...Object.fromEntries(tags) }) };
}

/** `contact_template_save`: make a template, rename it, give it other values, or read them from a contact. */
export function saveContactTemplate(ctx: WorkspaceContext, input: SaveContactTemplateInput): Result {
  const run = (): Result => {
    const editing = input.templateId !== undefined;
    const current = editing ? readTemplate(ctx, String(input.templateId)) : undefined;
    if (editing && current === undefined) return err('contact_template_not_found', { templateId: input.templateId });

    const name = typeof input.name === 'string' ? input.name.trim() : input.name === undefined ? current?.name : undefined;
    if (name === undefined || name.length === 0) return err('invalid_input', { field: 'name' });
    if (name.length > CONTACT_TEMPLATE_NAME_MAX) return err('invalid_input', { field: 'name', max: CONTACT_TEMPLATE_NAME_MAX });
    const others = allTemplates(ctx).filter((row) => row.id !== current?.id);
    const taken = others.find((row) => nameKey(row.name) === nameKey(name));
    if (taken !== undefined) return err('contact_template_name_taken', { field: 'name', name, templateId: taken.id });
    if (!editing && others.length >= CONTACT_TEMPLATE_LIMIT) return err('contact_template_limit', { max: CONTACT_TEMPLATE_LIMIT });

    const named = namedValues(ctx, input);
    if ('refusal' in named) return named.refusal;
    const now = ctx.clock.now();
    const id = current?.id ?? ctx.ids.next('contact_template');
    if (current === undefined) {
      ctx.store.db
        .prepare('INSERT INTO contact_template (id, workspace_id, name, values_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, name, JSON.stringify(named.values ?? {}), now, now);
    } else {
      ctx.store.db
        .prepare('UPDATE contact_template SET name = ?, values_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(name, JSON.stringify(named.values ?? valuesOf(current)), now, ctx.workspaceId, id);
    }
    return ok({ template: mapTemplate(ctx, readTemplate(ctx, id) as TemplateRow) });
  };
  return keyed(ctx, input.idempotencyKey, 'contact_template_save', run);
}

/** `contact_template_delete`: the template goes, the contacts made with it keep what they took. */
export function deleteContactTemplate(ctx: WorkspaceContext, input: { templateId: string; idempotencyKey?: string }): Result {
  const run = (): Result => {
    const row = readTemplate(ctx, String(input.templateId));
    if (row === undefined) return err('contact_template_not_found', { templateId: input.templateId });
    if (row.id === defaultTemplateId(ctx)) return err('contact_template_is_default', { templateId: row.id, setting: CONTACT_TEMPLATE_DEFAULT_SETTING });
    ctx.store.db.prepare('DELETE FROM contact_template WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
    return ok({ templateId: row.id, deleted: true });
  };
  return keyed(ctx, input.idempotencyKey, 'contact_template_delete', run);
}

class Refused extends Error {
  constructor(readonly result: Result) {
    super('contact_template_refused');
  }
}

/** A refusal leaves the transaction as a throw, so it writes nothing and is never kept as the key's answer (US-A24.84). */
function keyed(ctx: WorkspaceContext, key: string | undefined, verb: string, run: () => Result): Result {
  const act = (): Result => {
    const r = run();
    if (!r.ok) throw new Refused(r);
    return r;
  };
  try {
    return typeof key === 'string' && key.length > 0 ? ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, act) : ctx.store.tx(act);
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}

export type CreateContactVerbInput = CreateContactInput & {
  /** The template to copy from; null: none this time, whatever the setting names. */
  templateId?: string | null;
};

/** One field of a template that the new contact did not take, and the reason it is empty. */
interface Skipped {
  field: string;
  value: unknown;
  reason: string;
}

/**
 * What the template gives this contact: every field the caller did not state. Days and rule are one pair (A00 §12): stated
 * days take no rule from the template. A value `create_contact` would refuse today (a currency no longer on the list) is
 * left empty and named, never a reason to refuse the contact.
 */
function fromTemplate(values: ContactTemplateValues, own: CreateContactInput): { taken: ContactTemplateValues; skipped: Skipped[] } {
  // US-A09.4: without a name the free text is read, and the days it says are the caller's.
  const readsText = (own.name === undefined || own.name.trim().length === 0) && typeof own.description === 'string';
  const daysStated = own.paymentTermsDays !== undefined || (readsText && parseContactDescription(own.description as string).paymentTermsDays !== undefined);
  const taken: Record<string, unknown> = {};
  const skipped: Skipped[] = [];
  for (const field of FIELDS) {
    const value = values[field];
    if (value === undefined || own[field] !== undefined) continue;
    const ofTerms = field === 'paymentTermsDays' || field === 'paymentTermsRule';
    if (ofTerms && daysStated) continue;
    // Days whose rule cannot be used are other days, so the pair is judged, and left empty, as one.
    const alone = ofTerms ? { paymentTermsDays: values.paymentTermsDays ?? null, paymentTermsRule: values.paymentTermsRule ?? null } : { [field]: value };
    const refused = refuseContactValues(alone);
    if (refused === null) taken[field] = value;
    else skipped.push({ field, value, reason: refused.error });
  }
  return { taken: taken as ContactTemplateValues, skipped };
}

/**
 * The `create_contact` verb: `createContact` with the values of a template the call names, or that the setting names for a
 * new customer. Without either it IS `createContact`, so a book without templates is answered as before. Imports,
 * employees and the demo book call `createContact` itself and never take a template.
 */
export function createContactVerb(ctx: WorkspaceContext, input: CreateContactVerbInput): Result {
  const { templateId, ...own } = input;
  if (templateId !== undefined && templateId !== null && (typeof templateId !== 'string' || templateId === '')) {
    return err('invalid_input', { field: 'templateId' });
  }
  const buys = own.partyRole === 'customer' || own.partyRole === 'both';
  const wanted = templateId ?? (templateId === undefined && buys ? defaultTemplateId(ctx) : '');
  if (wanted === '') return createContact(ctx, own);

  const { idempotencyKey, ...stated } = own;
  // The whole act sits under the one key of `create_contact`, so a retry gets the first contact and the first answer even
  // when the template or the setting changed in between.
  return keyed(ctx, idempotencyKey, 'create_contact', () => {
    const row = readTemplate(ctx, wanted);
    if (row === undefined) {
      if (typeof templateId === 'string') return err('contact_template_not_found', { templateId });
      // The setting's own rule and the delete keep it on a template that exists; should it name none, the customer is made.
      const made = createContact(ctx, stated);
      return made.ok ? ok({ ...made, template: { id: wanted, name: null, applied: [], skipped: [{ field: 'template', value: wanted, reason: 'contact_template_not_found' }] } }) : made;
    }
    const { taken, skipped } = fromTemplate(valuesOf(row), stated);
    const made = createContact(ctx, { ...stated, ...taken });
    if (!made.ok) return made;
    return ok({ ...made, template: { id: row.id, name: row.name, applied: Object.keys(taken), ...(skipped.length > 0 ? { skipped } : {}) } });
  });
}
