/**
 * N01, THE REGISTRY INPUT BOUNDARY: what every call's input passes before its verb runs, in one place.
 *
 * Five jobs live here, driven by the verb's own `inputSchema`, so a verb opts in by its schema (job 5 alone also
 * keeps a short list of fields by verb name):
 *
 *  1. ACCOUNT NUMBERS (US-N01.1). A schema field marked as an account reference (`ACCOUNT_REF`, the
 *     keyword `x-till-ref: account`) accepts an account id OR its number ("6500"). The number is resolved
 *     to the id HERE, with A04's resolver (`resolveAccountReference`, `core/ledger/openingBalances.ts`: id
 *     first, then number, inside the workspace), so every guard downstream still sees ids and a number
 *     and its id are the same arguments to the idempotency hash. A value that IS an account id resolves
 *     to that account, whatever another account's number reads. A number-shaped value that names no
 *     account refuses `invalid_account` naming it; any other unresolved value is left to the verb, whose
 *     own refusal stays exactly as it was. The D172 setting `ledger.account_numbers` (`accept` default,
 *     `ids_only`) turns it off.
 *  2. UNKNOWN FIELDS (US-N01.4). A top-level field the verb's schema does not declare (and that is no
 *     transport field) is reported with the closest declared name. Whether it warns, refuses or is
 *     ignored is the setting `mcp.unknown_fields_agent` for a governed agent seat and
 *     `mcp.unknown_fields_studio` for every other seat (both `warn` by default). A field INSIDE a line or a
 *     nested object is `mcp.unknown_nested_fields`, for every seat, and REFUSES by default: there the dropped
 *     field is usually the money (an order line whose price vanished took the catalogue price instead). It
 *     reaches what the schema declares; an object the schema leaves open stays open. Checked at the TRANSPORT
 *     seam only (`runGoverned`): an internal invoke (an approval replay, a G01 firing, the scheduler, a
 *     batch item's nested dispatch) carries input TILL composed itself and is never checked.
 *
 *  3. ONE NAME PER THING. A price on a line is `unitPriceMinor` and a quantity `quantityMilli` on every document;
 *     a verb that stores them under an older name says so in its schema, and the common name is translated HERE.
 *     Two names of one thing that disagree refuse. An older name still works, and the answer tells an agent the
 *     common one (`mcp.old_field_names`).
 *
 *  4. THE LENGTH OF TEXT (D361). A string in a call, at any depth, may be at most `mcp.text_max_length` characters
 *     long (20,000 by default), and so may the name of a field. A longer one refuses `invalid_input` naming the
 *     field, before the verb reads a character of it: a pattern that slows with the square of the length (25 were
 *     measured on 25.12.2026, a contact description of 40,000 digits held the process 3.8 s) never sees such a
 *     text. FILE CONTENTS ARE EXEMPT: a declared string field that carries a file (`contentBase64`, `content`,
 *     `csv`, `xml`, `payload`, `qrPayload`, `signedContentBase64`, or any field whose schema says
 *     `x-till-content: file`) is bounded by the request size and by its reader, not here. Checked at the transport
 *     seam only, like the unknown fields.
 *
 *  5. THE LENGTH OF A SEARCH (D361). A search text is matched against every row, so its cost is text times pattern:
 *     a search field takes at most `mcp.search_max_length` characters (200 by default) and refuses like job 4. The
 *     search fields are `q`, `query` and `search` (in the schema, and inside a `filter`/`filters` object) and the
 *     short list `OTHER_SEARCH_FIELDS`, the one place in this file that reads a verb's name.
 *
 * A leaf of the api layer: it imports types from `registry.ts` and nothing from it at runtime, so the
 * registry and the gate can both import it without a cycle.
 */

import { SEARCH_FIELD_NAMES } from '../core/search/searchLimit.js';
import type { WorkspaceContext } from '../core/context.js';
import { err, type Err, type Result } from '../core/result.js';
import { resolveAccountReference } from '../core/ledger/index.js';
import { getSetting } from '../core/settings/settings.js';
import type { ActionInput, JsonSchema } from './registry.js';

/** The schema keyword that marks a field as an account reference, and its one value. */
export const REF_KEYWORD = 'x-till-ref';

/**
 * The schema fragment of an account reference: a string that is an account id or the account's number.
 * Spread into a verb's schema wherever it takes an account; the boundary does the rest.
 */
export const ACCOUNT_REF = {
  type: 'string',
  description: 'account id or number',
  [REF_KEYWORD]: 'account',
} as const;

/** The D172 setting that turns account-number resolution off (`ids_only`). */
export const ACCOUNT_NUMBERS_SETTING = 'ledger.account_numbers';
export const ACCOUNT_NUMBERS_VALUES = ['accept', 'ids_only'] as const;
export type AccountNumbersMode = (typeof ACCOUNT_NUMBERS_VALUES)[number];

/** The two D172 settings of the unknown-field check, and their three values. */
export const UNKNOWN_FIELDS_AGENT_SETTING = 'mcp.unknown_fields_agent';
export const UNKNOWN_FIELDS_STUDIO_SETTING = 'mcp.unknown_fields_studio';
export const UNKNOWN_FIELDS_VALUES = ['warn', 'refuse', 'ignore'] as const;
export type UnknownFieldsMode = (typeof UNKNOWN_FIELDS_VALUES)[number];

/** The D172 setting of the check BELOW the top level (lines, patches, nested objects); its default refuses. */
export const UNKNOWN_NESTED_FIELDS_SETTING = 'mcp.unknown_nested_fields';

/** The code a warning and a refusal of an unknown field carry. */
export const UNKNOWN_FIELD = 'unknown_field';

/**
 * Fields a transport call may carry beside the verb's own schema. `agentReason` is the agent's sentence
 * on a governed write (US-N01.8); every governed write declares it in its schema, and it is listed here
 * so a write the dial does not govern is not told its reason is unknown either. `workspaceId` is the tenant
 * every call names: a pre-workspace or token verb ignores it (and a token verb's refusal must stay the one
 * every caller gets, D161), so it is never reported as unknown. `idempotencyKey` sent to a verb that takes
 * none is harmless by construction: the conformance gate lets a write go keyless only when repeating it is
 * safe (an absolute setter, or a verb that keys itself), and a read never needs one. The schema survey found
 * the Studio sending one to four such verbs.
 */
export const TRANSPORT_FIELDS: readonly string[] = ['agentReason', 'workspaceId', 'idempotencyKey'];

/** A value that reads as an account NUMBER: digits, optionally grouped by `.` or `-` (1020, 1020.01). */
const NUMBER_SHAPE = /^\d+(?:[.-]\d+)*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function isAccountRef(spec: unknown): boolean {
  return isPlainObject(spec) && spec[REF_KEYWORD] === 'account';
}

/** Does `schema` mark any field, at any depth, as an account reference? (Computed once per verb.) */
export function schemaHasAccountRefs(schema: unknown): boolean {
  if (!isPlainObject(schema)) return false;
  if (isAccountRef(schema)) return true;
  if (isPlainObject(schema.properties) && Object.values(schema.properties).some(schemaHasAccountRefs)) return true;
  if (schema.items !== undefined && schemaHasAccountRefs(schema.items)) return true;
  return false;
}

/** The workspace's `ledger.account_numbers`, or the default when it cannot be read. */
export function accountNumbersMode(ctx: WorkspaceContext): AccountNumbersMode {
  try {
    const value = getSetting<string>(ctx, ACCOUNT_NUMBERS_SETTING);
    return value === 'ids_only' ? 'ids_only' : 'accept';
  } catch {
    return 'accept';
  }
}

type Walked = { ok: true; value: unknown } | { ok: false; error: Err };

/**
 * Resolve every account reference `schema` marks inside `value`. Copy on write: an input whose references
 * are all ids comes back as the SAME object, and the caller's input is never mutated (the trace records
 * what the caller sent).
 */
function walk(ctx: WorkspaceContext, spec: unknown, value: unknown, path: string): Walked {
  if (value === undefined || value === null || !isPlainObject(spec)) return { ok: true, value };
  if (isAccountRef(spec)) {
    if (typeof value !== 'string' || value.length === 0) return { ok: true, value };
    const resolved = resolveAccountReference(ctx, value);
    if (resolved !== undefined) return { ok: true, value: resolved.id };
    if (NUMBER_SHAPE.test(value)) {
      return {
        ok: false,
        error: err('invalid_account', {
          field: path,
          account: value,
          reason: 'no_such_account',
          sentence: {
            en: `There is no account ${value} in this workspace's chart.`,
            'de-CH': `Im Kontenplan dieses Arbeitsbereichs gibt es kein Konto ${value}.`,
          },
        }),
      };
    }
    return { ok: true, value };
  }
  if (spec.type === 'array' && spec.items !== undefined && Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i += 1) {
      const r = walk(ctx, spec.items, value[i], `${path}[${i}]`);
      if (!r.ok) return r;
      if (r.value !== value[i]) {
        out ??= [...value];
        out[i] = r.value;
      }
    }
    return { ok: true, value: out ?? value };
  }
  if (isPlainObject(spec.properties) && isPlainObject(value)) {
    let out: Record<string, unknown> | undefined;
    for (const [field, fieldSpec] of Object.entries(spec.properties)) {
      if (!(field in value)) continue;
      const r = walk(ctx, fieldSpec, value[field], path === '' ? field : `${path}.${field}`);
      if (!r.ok) return r;
      if (r.value !== value[field]) {
        out ??= { ...value };
        out[field] = r.value;
      }
    }
    return { ok: true, value: out ?? value };
  }
  return { ok: true, value };
}

/**
 * US-N01.1: `input` with every account number its schema marks resolved to the account id, or the
 * `invalid_account` refusal. A verb whose schema marks no account comes back untouched, and so does every
 * input under `ledger.account_numbers = ids_only`.
 */
export function normalizeAccountRefs(
  ctx: WorkspaceContext,
  schema: JsonSchema,
  input: ActionInput,
): { ok: true; input: ActionInput } | { ok: false; error: Err } {
  if (!schemaHasAccountRefs(schema)) return { ok: true, input };
  if (accountNumbersMode(ctx) === 'ids_only') return { ok: true, input };
  const r = walk(ctx, schema, input, '');
  if (!r.ok) return r;
  return { ok: true, input: r.value as ActionInput };
}

// --- unknown fields ------------------------------------------------------------------------------------

/** One unknown field, with the declared name it most likely meant (or null when none is close). */
export interface UnknownFieldWarning {
  code: typeof UNKNOWN_FIELD;
  field: string;
  didYouMean: string | null;
  /** What the suggested field holds, in the schema's own words (a price in Rappen, a quantity in thousandths). */
  hint?: string;
}

/** Levenshtein distance, case-insensitive (a camelCase slip like `accountid` is one letter away). */
function distance(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  let prev = Array.from({ length: t.length + 1 }, (_, j) => j);
  for (let i = 1; i <= s.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= t.length; j += 1) {
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length] as number;
}

/**
 * The declared field `field` most likely meant: the nearest by edit distance, within a third of its
 * length (at least 2 edits), ties broken by declaration order; or one the unknown name contains or is
 * contained in (`lineItems` for `lines`). Null when nothing is close: a guess is worse than none.
 */
export function didYouMean(field: string, declared: readonly string[]): string | null {
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  const limit = Math.max(2, Math.floor(field.length / 3));
  for (const name of declared) {
    const d = distance(field, name);
    if (d < bestDistance) {
      best = name;
      bestDistance = d;
    }
  }
  if (best !== null && bestDistance <= limit) return best;
  const lower = field.toLowerCase();
  const contained = declared.find((name) => name.length >= 4 && (lower.includes(name.toLowerCase()) || name.toLowerCase().includes(lower)));
  return contained ?? null;
}

/**
 * US-N01.4: the top-level fields of `input` that `schema` does not declare and that are no transport
 * field, in the order the caller sent them, each with its closest declared name.
 */
export function unknownFields(schema: JsonSchema, input: ActionInput): UnknownFieldWarning[] {
  const declared = Object.keys(schema.properties);
  const known = new Set([...declared, ...TRANSPORT_FIELDS]);
  const out: UnknownFieldWarning[] = [];
  for (const field of Object.keys(input)) {
    if (known.has(field) || input[field] === undefined) continue;
    out.push({ code: UNKNOWN_FIELD, field, didYouMean: didYouMean(field, declared) });
  }
  return out;
}

/**
 * The first field of `value` that `schema` does not declare, at ANY depth, as its path (`match.until`), or null. A
 * transport field counts as declared at the top level only. For a verb whose call widens what somebody may do, where a
 * dropped field is a wider grant than the caller asked for (the instance writes, `./instance-actions.ts`): it refuses,
 * whatever `mcp.unknown_fields_*` says about the other verbs.
 */
export function undeclaredField(schema: unknown, value: unknown, path = ''): { field: string; didYouMean: string | null } | null {
  if (!isPlainObject(schema)) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = undeclaredField(schema.items, value[i], `${path}[${i}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isPlainObject(value) || !isPlainObject(schema.properties)) return null;
  const { properties } = schema;
  const declared = Object.keys(properties);
  for (const [name, field] of Object.entries(value)) {
    if (field === undefined || (path === '' && TRANSPORT_FIELDS.includes(name))) continue;
    const at = path === '' ? name : `${path}.${name}`;
    if (!declared.includes(name)) return { field: at, didYouMean: didYouMean(name, declared) };
    const found = undeclaredField(properties[name], field, at);
    if (found !== null) return found;
  }
  return null;
}

/** A field a read answers and a write does not use: declared, so a line sent back as read is taken. */
export const READ_BACK = { description: 'as a read answers it; not used here' } as const;
const isReadBack = (spec: unknown): boolean => isPlainObject(spec) && spec.description === READ_BACK.description;

/**
 * Names people and other systems use for the same thing, each row one thing. Read only to SUGGEST a declared
 * name for an unknown one, never to accept it: `plz` is refused and told `zip`.
 */
const SAME_THING: readonly (readonly string[])[] = [
  ['street', 'strasse', 'str', 'addressline', 'addressline1', 'addressline2', 'rue', 'via'],
  ['houseno', 'buildingno', 'hausnummer', 'hausnr', 'housenumber', 'buildingnumber', 'nr'],
  ['zip', 'plz', 'postalcode', 'postcode', 'zipcode', 'postleitzahl', 'npa', 'cap'],
  ['city', 'town', 'ort', 'stadt', 'place', 'locality', 'ortschaft'],
  ['country', 'land', 'countrycode', 'pays'],
  ['unitpriceminor', 'unitpricerappen', 'unitprice', 'price', 'preis', 'einzelpreis', 'priceminor', 'pricerappen', 'defaultunitpriceminor', 'estimatedunitcostrappen'],
  ['quantitymilli', 'qtymilli', 'quantity', 'qty', 'menge', 'anzahl'],
  ['taxcode', 'defaulttaxcode', 'vatcode', 'mwstcode', 'steuercode', 'taxcodeid'],
  ['description', 'beschreibung', 'bezeichnung', 'text'],
  ['amountminor', 'betrag', 'amount', 'amountrappen', 'grossminor'],
  ['name', 'firma', 'companyname'],
  ['email', 'mail', 'emailaddress'],
  ['lang', 'language', 'sprache'],
];

/**
 * The declared field an unknown nested one most likely meant: a name for the same thing first (`strasse` is
 * `street`, not the nearest spelling), then `didYouMean`, then the same two inside a declared child object, as
 * its path (`address.zip` for a flat `plz` on a row). Null when nothing is close.
 */
export function nestedDidYouMean(field: string, given: Record<string, unknown>): string | null {
  // Never a field that is only read back: naming it would send the caller to one the verb does not use.
  const properties = Object.fromEntries(Object.entries(given).filter(([, spec]) => !isReadBack(spec)));
  const near = (declared: readonly string[]): string | null => {
    const plain = field.toLowerCase().replace(/[^a-z0-9]/g, '');
    const row = SAME_THING.find((names) => names.includes(plain));
    if (row !== undefined) {
      for (const name of row) {
        const hit = declared.find((d) => d.toLowerCase() === name);
        if (hit !== undefined) return hit;
      }
    }
    return didYouMean(field, declared);
  };
  const here = near(Object.keys(properties));
  if (here !== null) return here;
  for (const [child, spec] of Object.entries(properties)) {
    if (!isPlainObject(spec) || !isPlainObject(spec.properties)) continue;
    const inside = near(Object.keys(spec.properties));
    if (inside !== null) return `${child}.${inside}`;
  }
  return null;
}

/**
 * US-A10.31: a verb that names LINES refuses a field it does not have, whatever the seat's mode is: a selection or a
 * value nobody read would act on every line, or drop what the caller meant. Null when every field is known. `lines`
 * judges the sent lines too: a line may carry what its schema declares and what a read answered with it (`readFields`).
 * `update_document` and `quotes_update` call it WITHOUT `lines` since US-A11.39: their top level stays fixed here, a
 * field inside a line follows `mcp.unknown_nested_fields` (`withNestedFieldSetting`).
 */
export function lineFieldRefusal(
  action: string,
  schema: JsonSchema,
  input: ActionInput,
  lines?: { sent: unknown; schema: { items: { properties: Record<string, unknown> } }; readFields: readonly string[] },
): Err | null {
  const unknown = unknownFields(schema, input);
  if (unknown.length > 0) return unknownFieldRefusal(action, unknown);
  if (lines === undefined || !Array.isArray(lines.sent)) return null;
  const properties = Object.entries(lines.schema.items.properties);
  const declared = properties.filter(([, spec]) => !isReadBack(spec)).map(([name]) => name);
  const known = new Set([...properties.map(([name]) => name), ...lines.readFields]);
  for (const [index, line] of lines.sent.entries()) {
    if (!isPlainObject(line)) continue;
    const field = Object.keys(line).find((k) => line[k] !== undefined && !known.has(k));
    if (field === undefined) continue;
    const meant = didYouMean(field, declared);
    return err(UNKNOWN_FIELD, {
      action,
      field: `lines[${index}].${field}`,
      position: index + 1,
      didYouMean: meant,
      reason: `A line of ${action} has no field ${field}${meant === null ? '' : `; did you mean ${meant}?`}. Nothing was done.`,
    });
  }
  return null;
}

/**
 * US-A11.39: a verb that takes LINES judges an unknown field inside one by `mcp.unknown_nested_fields` ITSELF, because
 * the door is the transport seam only: an approved proposal, a rule firing and the scheduler never pass it (a batch
 * item does). `refuse` (default): the door's own refusal, nothing run. `warn`: the verb runs and its answer names the field in
 * `warnings` (the door, where it ran, names it too, and the transport keeps one). `ignore`: the verb runs, silent.
 * As at the door, a top-level field of the wrong type keeps the verb's own `invalid_input`; inside a line the unknown
 * field is named first.
 */
export function withNestedFieldSetting<R extends Result>(ctx: WorkspaceContext, action: string, schema: JsonSchema, input: ActionInput, run: () => R): R | Err {
  const nested = unknownNestedFields(schema, input);
  if (nested.length === 0) return run();
  const mode = unknownNestedFieldsMode(ctx);
  if (mode === 'refuse') return unknownFieldRefusal(action, nested, UNKNOWN_NESTED_FIELDS_SETTING);
  const result = run();
  if (mode !== 'warn' || !result.ok) return result;
  const own = (result as { warnings?: unknown }).warnings;
  return { ...result, warnings: [...(Array.isArray(own) ? own : []), ...nested] };
}

/** How many unknown nested fields one answer names; a longer list says nothing the first twenty did not. */
export const MAX_NESTED_FINDINGS = 20;

/** What a field's name says of its unit, for one the schema does not describe: the slip to prevent is a factor 100 or 1000. */
const UNITS: readonly (readonly [RegExp, string])[] = [
  [/Milli$/, 'in thousandths: 2.5 is 2500'],
  [/(Minor|Rappen|_rappen)$/, 'in minor units: 490.00 is 49000'],
  [/Micro$/, 'in micro units: 1 Rappen is 10000'],
  [/Bp$/, 'in basis points: 8.1% is 810'],
];

/** What a declared field, given as a path below `properties`, holds: the schema's own words, else the unit its name states. */
function describe(properties: Record<string, unknown>, path: string): string | undefined {
  let spec: unknown = { properties };
  for (const name of path.split('.')) {
    spec = isPlainObject(spec) && isPlainObject(spec.properties) ? spec.properties[name] : undefined;
  }
  if (isPlainObject(spec) && typeof spec.description === 'string') return spec.description;
  return UNITS.find(([suffix]) => suffix.test(path))?.[1];
}

/**
 * Every field BELOW the top level of `input` that `schema` does not declare, as its path, at most
 * `MAX_NESTED_FINDINGS`. An object the schema declares no properties for, or marks `additionalProperties: true`, is
 * open and is not looked into; a value of another shape than the schema's is the verb's own refusal.
 * `skip` names top-level fields whose content meets this check elsewhere (a batch verb's items).
 */
export function unknownNestedFields(schema: unknown, input: Record<string, unknown>, skip: readonly string[] = []): UnknownFieldWarning[] {
  const out: UnknownFieldWarning[] = [];
  const visit = (spec: unknown, value: unknown, path: string): void => {
    if (!isPlainObject(spec) || out.length >= MAX_NESTED_FINDINGS) return;
    if (Array.isArray(value)) {
      if (spec.items !== undefined) value.forEach((item, i) => visit(spec.items, item, `${path}[${i}]`));
      return;
    }
    if (!isPlainObject(value)) return;
    const properties = isPlainObject(spec.properties) ? spec.properties : undefined;
    if (properties === undefined && !isPlainObject(spec.additionalProperties)) return;
    for (const [name, field] of Object.entries(value)) {
      if (field === undefined || out.length >= MAX_NESTED_FINDINGS) continue;
      const at = path === '' ? name : `${path}.${name}`;
      if (properties !== undefined && Object.hasOwn(properties, name)) {
        if (path !== '' || !skip.includes(name)) visit(properties[name], field, at);
      } else if (isPlainObject(spec.additionalProperties)) {
        visit(spec.additionalProperties, field, at);
      } else if (path !== '' && spec.additionalProperties !== true && properties !== undefined) {
        const meant = nestedDidYouMean(name, properties);
        const hint = meant === null ? undefined : describe(properties, meant);
        out.push({ code: UNKNOWN_FIELD, field: at, didYouMean: meant, ...(hint !== undefined ? { hint } : {}) });
      }
    }
  };
  visit(schema, input, '');
  return out;
}

// --- one name per thing -------------------------------------------------------------------------------------

/**
 * The schema keyword of a field that is the COMMON NAME for something the verb stores under an older name of its own.
 * A purchase line's `unitPriceMinor` is stored as `unitPriceRappen`; the name on a quote, an order and an invoice
 * then works on a purchase order too. The keyword carries what the translation needs (`StoredAs`), so a verb opts in
 * by its schema and no verb name is read here.
 */
export const STORED_AS_KEYWORD = 'x-till-stored-as';
/** The schema keyword of the older field: the common name to use instead. */
export const OLD_NAME_KEYWORD = 'x-till-old-name-of';

export interface StoredAs {
  /** The field the engine reads. */
  field: string;
  /** How many of the common name's units make ONE of the stored field's: 1000 for thousandths kept as whole units. */
  per: number;
  /** Older fields that say the same thing, each with the factor that turns it into the common name's unit. */
  agrees: Readonly<Record<string, number>>;
  /**
   * An older field finer than the common unit, and the field that says how many pieces its price is for. A read answers
   * the coarser one rounded per piece (3.334567 as 333 Rappen, 1.00 for 100 pieces as 1), so that value agrees too.
   */
  finer?: { field: string; per: string };
}

/** The D172 setting: who is told in the answer that a field it sent has a newer, common name. */
export const OLD_FIELD_NAMES_SETTING = 'mcp.old_field_names';
export const OLD_FIELD_NAMES_VALUES = ['agent', 'everyone', 'silent'] as const;
export const OLD_FIELD_NAME = 'old_field_name';

/** The note an answer carries for an older name: the path without its indexes, once per field. */
export interface OldFieldNameNote {
  code: typeof OLD_FIELD_NAME;
  field: string;
  use: string;
  hint?: string;
}

function storedAsOf(spec: unknown): StoredAs | undefined {
  return isPlainObject(spec) && isPlainObject(spec[STORED_AS_KEYWORD]) ? (spec[STORED_AS_KEYWORD] as unknown as StoredAs) : undefined;
}

const COMMON_NAMES = new WeakMap<object, boolean>();
/** Does `schema` give any field, at any depth, a common name? (Computed once per schema.) */
function schemaHasCommonNames(schema: unknown): boolean {
  if (!isPlainObject(schema)) return false;
  const known = COMMON_NAMES.get(schema);
  if (known !== undefined) return known;
  const found =
    storedAsOf(schema) !== undefined ||
    schemaHasCommonNames(schema.items) ||
    (isPlainObject(schema.properties) && Object.values(schema.properties).some(schemaHasCommonNames));
  COMMON_NAMES.set(schema, found);
  return found;
}

/** Two amounts of one thing: a decimal quantity times 1000 is not exact in binary, a thousandth of a thousandth is no difference. */
const same = (a: unknown, b: unknown, factor: number): boolean =>
  typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b * factor) < 1e-6 : a === b;

/**
 * The first two names of ONE thing that `value` gives and that say different amounts, the common name first. The older
 * names are held to each other too: the engine takes the finer one, so a line read, changed in the coarser field and sent
 * back whole would else be answered ok with the old amount stored.
 */
function disagreement(name: string, stored: StoredAs, value: Record<string, unknown>): [string, string] | null {
  const given = [name, ...Object.keys(stored.agrees)].filter((f) => value[f] !== undefined && value[f] !== null);
  const factor = (f: string): number => (f === name ? 1 : (stored.agrees[f] as number));
  const roundedFrom = (fine: string, coarse: string): boolean => {
    const amount = value[fine];
    if (stored.finer?.field !== fine || typeof amount !== 'number') return false;
    const pieces = value[stored.finer.per];
    return [1, typeof pieces === 'number' && pieces > 0 ? pieces : 1].some((n) => same(Math.round(Math.round(amount / n) * factor(fine)), value[coarse], factor(coarse)));
  };
  for (const [i, a] of given.entries()) {
    for (const b of given.slice(i + 1)) {
      const [x, y] = [value[a], value[b]];
      // A value of another type than its field is the verb's own refusal; beside the common name it is no agreement.
      if (a !== name && typeof x !== typeof y) continue;
      const equal = typeof x === 'number' && typeof y === 'number' ? same(x * factor(a), y, factor(b)) : x === y;
      if (!equal && !roundedFrom(a, b) && !roundedFrom(b, a)) return [a, b];
    }
  }
  return null;
}

/** One object's common names, translated in place on a copy. */
function translate(properties: Record<string, unknown>, value: Record<string, unknown>, path: string): Walked {
  let out = value;
  for (const [name, spec] of Object.entries(properties)) {
    const stored = storedAsOf(spec);
    if (stored === undefined) continue;
    const at = (field: string): string => (path === '' ? field : `${path}.${field}`);
    const given = value[name];
    const kind = (spec as { type?: unknown }).type;
    if (given !== undefined && given !== null && kind === 'integer' && !Number.isSafeInteger(given)) {
      return { ok: false, error: err('invalid_input', { field: at(name), reason: `${at(name)} is a whole number: ${describe(properties, name) ?? 'no decimals, no text'}. Nothing was done.` }) };
    }
    const apart = disagreement(name, stored, value);
    if (apart !== null) {
      const [a, b] = apart;
      // A price for several pieces: a read answers the coarse names for ONE piece, the verb takes them for all of them.
      const pieces = stored.finer === undefined ? undefined : value[stored.finer.per];
      const advice =
        stored.finer !== undefined && typeof pieces === 'number' && pieces > 1
          ? `Send only one of them, for ${String(pieces)} pieces (${stored.finer.per}): ${stored.finer.field} as it was read, or ${name}; a read answers ${stored.field} for ONE piece`
          : `Send only one of them, best ${name}`;
      return {
        ok: false,
        error: err('invalid_input', {
          field: at(a),
          fields: [at(a), at(b)],
          reason: `${at(a)} and ${at(b)} name the same thing and disagree (${String(value[a])} and ${String(value[b])}). ${advice}. Nothing was done.`,
        }),
      };
    }
    if (!Object.hasOwn(value, name)) continue;
    const { [name]: _given, ...rest } = out;
    out = rest;
    if (given === undefined) continue;
    if (given === null) {
      if (out[stored.field] === undefined) out[stored.field] = null;
      continue;
    }
    if (out[stored.field] !== undefined && out[stored.field] !== null) continue; // the older name, and it agrees
    const amount = stored.per === 1 ? given : (given as number) / stored.per;
    const target = properties[stored.field];
    if (stored.per !== 1 && isPlainObject(target) && target.type === 'integer' && !Number.isSafeInteger(amount)) {
      return {
        ok: false,
        error: err('invalid_input', { field: at(name), reason: `${at(name)} is in thousandths and this verb counts whole units: ${String(given)} is ${String(amount)}. Nothing was done.` }),
      };
    }
    out[stored.field] = amount;
  }
  return { ok: true, value: out };
}

/**
 * `input` with every common name translated to the field its verb stores, or the refusal of two names that disagree
 * and of a value that does not fit. Pure: it reads the schema and the input and nothing of any book, so it may run
 * before the A24 gate. Copy on write, and a second pass changes nothing.
 */
export function translateCommonNames(schema: unknown, input: ActionInput): { ok: true; input: ActionInput } | { ok: false; error: Err } {
  if (!schemaHasCommonNames(schema)) return { ok: true, input };
  const visit = (spec: unknown, value: unknown, path: string): Walked => {
    if (!isPlainObject(spec) || !schemaHasCommonNames(spec)) return { ok: true, value };
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const r = visit(spec.items, value[i], `${path}[${i}]`);
        if (!r.ok) return r;
        items.push(r.value);
      }
      return { ok: true, value: items.some((item, i) => item !== value[i]) ? items : value };
    }
    if (!isPlainObject(value) || !isPlainObject(spec.properties)) return { ok: true, value };
    const here = translate(spec.properties, value, path);
    if (!here.ok) return here;
    let out = here.value as Record<string, unknown>;
    for (const [name, child] of Object.entries(spec.properties)) {
      if (!Object.hasOwn(out, name)) continue;
      const r = visit(child, out[name], path === '' ? name : `${path}.${name}`);
      if (!r.ok) return r;
      if (r.value !== out[name]) out = { ...out, [name]: r.value };
    }
    return { ok: true, value: out };
  };
  const r = visit(schema, input, '');
  return r.ok ? { ok: true, input: r.value as ActionInput } : r;
}

/** The older names `input` uses, each once, with the common name and what that one holds. */
export function oldFieldNames(schema: unknown, input: ActionInput): OldFieldNameNote[] {
  if (!schemaHasCommonNames(schema)) return [];
  const notes = new Map<string, OldFieldNameNote>();
  const visit = (spec: unknown, value: unknown, path: string): void => {
    if (!isPlainObject(spec) || !schemaHasCommonNames(spec)) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(spec.items, item, `${path}[]`);
      return;
    }
    if (!isPlainObject(value) || !isPlainObject(spec.properties)) return;
    for (const [name, child] of Object.entries(spec.properties)) {
      if (value[name] === undefined || value[name] === null) continue;
      const at = path === '' ? name : `${path}.${name}`;
      const use = isPlainObject(child) ? child[OLD_NAME_KEYWORD] : undefined;
      if (typeof use === 'string') {
        const hint = describe(spec.properties, use);
        notes.set(at, { code: OLD_FIELD_NAME, field: at, use, ...(hint !== undefined ? { hint } : {}) });
      }
      visit(child, value[name], at);
    }
  };
  visit(schema, input, '');
  return [...notes.values()];
}

/** Whether this seat is told of an older name: `agent` (the default) tells an agent, whose next call can use the new one. */
export function tellsOldFieldNames(ctx: WorkspaceContext | undefined, governedSeat: boolean): boolean {
  let value = 'agent';
  try {
    if (ctx !== undefined) value = getSetting<string>(ctx, OLD_FIELD_NAMES_SETTING);
  } catch {
    // The default.
  }
  return value === 'everyone' || (value !== 'silent' && governedSeat);
}

/** The workspace's mode for an unknown nested field: `refuse` unless the book says otherwise. */
export function unknownNestedFieldsMode(ctx: WorkspaceContext | undefined): UnknownFieldsMode {
  if (ctx === undefined) return 'refuse';
  try {
    const value = getSetting<string>(ctx, UNKNOWN_NESTED_FIELDS_SETTING);
    return (UNKNOWN_FIELDS_VALUES as readonly string[]).includes(value) ? (value as UnknownFieldsMode) : 'refuse';
  } catch {
    return 'refuse';
  }
}

/** US-A10.31: the draft version an issue, a send or a delete was decided on. */
export const EXPECT_VERSION = {
  type: 'integer',
  description: 'the draftVersion you read and decided on: when the stored draft is another one the call is refused draft_changed (with the current draftVersion) and nothing happens. Leave it out to act on what is stored',
} as const;

/**
 * What a read answers on a line and a caller may send back unchanged; the engine keeps its own value.
 *
 * `revenueAccountId` is NOT in the list (VAT benchmark of 26.12.2026, V8): no read answers it on a line, so nothing is
 * ever sent back, and a caller who sent it meant to choose the line's revenue account. The engine cannot do that (a
 * line books on its item's account, else on the account TILL stored for it (billed hours), else on the default), and
 * taking the field in silence booked three Reparatur invoices as Handel. It is now a field the verb does not have,
 * judged like every other one inside a line, by `mcp.unknown_nested_fields` (refuse by default), on all six verbs
 * that spread this list and on every road to them (`withNestedFieldSetting`).
 */
export const LINE_READ_FIELDS: readonly string[] = [
  'position', 'lineTotalMinor', 'discountMinor', 'creditedLinePosition', 'sourceLinePosition', 'filledPriceMinor', 'filledTaxCode', 'filledAccountId',
  'unitNum', 'unitDen', 'unitLabel', 'priceRowId', 'costPriceMinor', 'costSource', 'priceOrigin', 'source', 'soLineId',
];

/** The workspace's unknown-field mode for this seat, or `warn` (the default of both) when unreadable. */
export function unknownFieldsMode(ctx: WorkspaceContext | undefined, governedSeat: boolean): UnknownFieldsMode {
  const key = governedSeat ? UNKNOWN_FIELDS_AGENT_SETTING : UNKNOWN_FIELDS_STUDIO_SETTING;
  if (ctx === undefined) return 'warn';
  try {
    const value = getSetting<string>(ctx, key);
    return (UNKNOWN_FIELDS_VALUES as readonly string[]).includes(value) ? (value as UnknownFieldsMode) : 'warn';
  } catch {
    return 'warn';
  }
}

/** The refusal an unknown field gets under `refuse`: the same payload a warning carries, and the setting when given. */
export function unknownFieldRefusal(action: string, warnings: readonly UnknownFieldWarning[], setting?: string): Err {
  const first = warnings[0] as UnknownFieldWarning;
  const meant = first.didYouMean === null ? '.' : `; did you mean ${first.didYouMean}${first.hint === undefined ? '' : ` (${first.hint})`}?`;
  return err(UNKNOWN_FIELD, {
    action,
    field: first.field,
    didYouMean: first.didYouMean,
    warnings: [...warnings],
    ...(setting !== undefined ? { setting } : {}),
    reason: `${action} has no field ${first.field}${meant} Nothing was done.`,
  });
}

/**
 * D361, THE LENGTH OF TEXT. The setting, its default and its floor (the registry's `min`): a string no longer than
 * the floor is within every possible limit, so a call without one is never looked at twice.
 */
export const TEXT_MAX_LENGTH_SETTING = 'mcp.text_max_length';
export const TEXT_MAX_LENGTH_DEFAULT = 20_000;
export const TEXT_MAX_LENGTH_MIN = 1_000;
export const TEXT_MAX_LENGTH_MAX = 1_000_000;

/** The schema keyword that marks a string field as the contents of a file, and its one value. */
export const FILE_CONTENT_KEYWORD = 'x-till-content';

/**
 * The names under which a verb takes the contents of a file. A DECLARED string field of one of these names is
 * exempt from the text limit, and so is one whose schema carries `x-till-content: file`. A field the schema does
 * not declare is never exempt, whatever it is called: an open object cannot smuggle a long text in under a name.
 */
export const FILE_CONTENT_FIELDS: readonly string[] = ['contentBase64', 'signedContentBase64', 'content', 'csv', 'xml', 'payload', 'qrPayload'];

function declaresString(spec: Record<string, unknown>): boolean {
  const type = spec.type;
  return type === 'string' || (Array.isArray(type) && type.includes('string'));
}

/** Is the declared field `name` with schema `spec` the contents of a file? */
export function isFileContent(name: string, spec: unknown): boolean {
  if (!isPlainObject(spec) || !declaresString(spec)) return false;
  return spec[FILE_CONTENT_KEYWORD] === 'file' || FILE_CONTENT_FIELDS.includes(name);
}

/** The workspace's `mcp.text_max_length`, or the default when there is no workspace or it cannot be read. */
export function textMaxLength(ctx: WorkspaceContext | undefined): number {
  if (ctx === undefined) return TEXT_MAX_LENGTH_DEFAULT;
  try {
    const value = getSetting<number>(ctx, TEXT_MAX_LENGTH_SETTING);
    return Number.isInteger(value) && value >= TEXT_MAX_LENGTH_MIN ? value : TEXT_MAX_LENGTH_DEFAULT;
  } catch {
    return TEXT_MAX_LENGTH_DEFAULT;
  }
}

/** A text over the limit: the field it stands in (or, for a field's own name, the object that holds it) and its length. */
export interface OverlongText {
  field: string;
  length: number;
  /** `true` when the NAME of a field is too long, not its value. */
  name?: true;
  /** `true` when the call is nested deeper than the walk follows (`TEXT_WALK_MAX_DEPTH`): nothing below was measured. */
  deep?: true;
}

/** How deep a call is followed. JSON deeper than this is not an input any verb reads, and is refused. */
export const TEXT_WALK_MAX_DEPTH = 64;

/**
 * The first text of `input` longer than `limit` characters: a string value at any depth, or a field's name; or the
 * place where the call is nested deeper than `TEXT_WALK_MAX_DEPTH` (`deep`), below which nothing can be measured.
 * File contents (`isFileContent`) are passed over, and so are the top-level fields in `skip` (a dispatcher's
 * `items` and `args` hold whole calls, each judged at this door by itself, against its own verb). Reads lengths
 * only, never a character, so its cost is the number of values in the call.
 */
export function overlongText(schema: unknown, input: Record<string, unknown>, limit: number, skip: readonly string[] = []): OverlongText | null {
  const visit = (spec: unknown, value: unknown, path: string, depth: number): OverlongText | null => {
    if (typeof value === 'string') return value.length > limit ? { field: path, length: value.length } : null;
    if (value === null || typeof value !== 'object') return null;
    // Deeper than any verb reads: refused, never passed over (critic r1: a text 66 objects deep went through unmeasured).
    if (depth > TEXT_WALK_MAX_DEPTH) return { field: path, length: 0, deep: true };
    if (Array.isArray(value)) {
      const items = isPlainObject(spec) ? spec.items : undefined;
      for (let i = 0; i < value.length; i += 1) {
        const found = visit(items, value[i], `${path}[${i}]`, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }
    const properties = isPlainObject(spec) && isPlainObject(spec.properties) ? spec.properties : undefined;
    for (const key of Object.keys(value)) {
      if (depth === 0 && skip.includes(key)) continue;
      if (key.length > limit) return { field: path, length: key.length, name: true };
      // `hasOwn`: a field called `constructor` or `toString` is not declared by the object's prototype.
      const declared = properties !== undefined && Object.hasOwn(properties, key) ? properties[key] : undefined;
      const child = (value as Record<string, unknown>)[key];
      if (typeof child === 'string' && isFileContent(key, declared)) continue;
      const found = visit(declared, child, path === '' ? key : `${path}.${key}`, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(schema, input, '', 0);
}

/** D361, THE LENGTH OF A SEARCH: the limit itself, its setting and its refusal live in the core, where saved views need them too. */
export { SEARCH_MAX_LENGTH_SETTING, SEARCH_MAX_LENGTH_DEFAULT, SEARCH_MAX_LENGTH_MIN, SEARCH_MAX_LENGTH_MAX, SEARCH_FIELD_NAMES, searchMaxLength, searchTooLongRefusal } from '../core/search/searchLimit.js';
const FILTER_OBJECT_NAMES: readonly string[] = ['filter', 'filters'];

/** Search texts under another name: verb, then the field's path, each with the reason it is one. */
export const OTHER_SEARCH_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  gl_archive_query: { text: 'goes into a LIKE over every archived entry and its lines' },
  asset_disposal_summary: { 'filter.reason': 'goes into a LIKE over every disposal description' },
  asset_report_export: { 'params.filter.reason': 'the same LIKE, through the export of the disposal report' },
  list_contacts: {
    segment: 'goes into a LIKE over the stored segments of every contact',
    role: 'goes into a LIKE over the stored roles of every contact',
  },
};

/**
 * The first search field of `input` longer than `limit` characters. Looks only where a search text can stand: the
 * declared top-level fields, the verb's `OTHER_SEARCH_FIELDS` and the inside of a `filter`/`filters` object, so a
 * filter object the schema leaves open is covered too. A list of texts in a search field is measured text by text.
 * `expected` is left out: it says what is stored now, and a view stored under a higher limit must stay changeable.
 * What a SAVED VIEW brings along never passes here: `refuseLongViewSearch` measures it.
 */
export function overlongSearch(verb: string, schema: unknown, input: Record<string, unknown>, limit: number, skip: readonly string[] = []): OverlongText | null {
  const others = Object.hasOwn(OTHER_SEARCH_FIELDS, verb) ? OTHER_SEARCH_FIELDS[verb]! : {};
  const properties = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
  const visit = (value: unknown, path: string, inFilter: boolean, depth: number): OverlongText | null => {
    if (value === null || typeof value !== 'object' || depth > TEXT_WALK_MAX_DEPTH) return null;
    for (const [key, child] of Object.entries(value)) {
      if (depth === 0 && (key === 'expected' || skip.includes(key))) continue;
      const at = path === '' ? key : Array.isArray(value) ? path : `${path}.${key}`;
      const name = at.slice(at.lastIndexOf('.') + 1);
      if (typeof child === 'string') {
        const named = SEARCH_FIELD_NAMES.includes(name) && (inFilter || (at === name && Object.hasOwn(properties, name)));
        if (child.length > limit && (named || Object.hasOwn(others, at))) return { field: at, length: child.length };
        continue;
      }
      const found = visit(child, at, inFilter || FILTER_OBJECT_NAMES.includes(key), depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(input, '', false, 0);
}

/** The refusal of a text over the limit. `setting` is named only to a caller who may know how the workspace is set. */
export function textTooLongRefusal(found: OverlongText, maxLength: number, setting?: string): Err {
  if (found.deep === true) {
    return err('invalid_input', {
      field: found.field,
      reason: 'too_deep',
      maxDepth: TEXT_WALK_MAX_DEPTH,
      sentence: {
        en: `The call is nested more than ${TEXT_WALK_MAX_DEPTH} levels deep in ${found.field}. No command of TILL reads input that deep. Nothing was done.`,
        'de-CH': `Der Aufruf ist in ${found.field} mehr als ${TEXT_WALK_MAX_DEPTH} Ebenen tief verschachtelt. Kein Befehl von TILL liest so tiefe Eingaben. Nichts wurde gemacht.`,
      },
    });
  }
  const what = found.name === true ? 'the name of a field' : 'the text';
  const where = found.field === '' ? '' : ` in ${found.field}`;
  return err('invalid_input', {
    field: found.field,
    reason: 'text_too_long',
    length: found.length,
    maxLength,
    ...(setting !== undefined ? { setting } : {}),
    sentence: {
      en: `${found.name === true ? 'The name of a field' : 'The text'}${where} has ${found.length} characters. The most TILL takes in one field is ${maxLength}. Shorten ${what}, or send a long document as a file.`,
      'de-CH': `${found.name === true ? 'Der Name eines Feldes' : 'Der Text'}${found.field === '' ? '' : ` in ${found.field}`} hat ${found.length} Zeichen. TILL nimmt in einem Feld höchstens ${maxLength}. Kürze ${found.name === true ? 'den Namen' : 'den Text'}, oder sende ein langes Dokument als Datei.`,
    },
  });
}
