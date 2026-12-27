/**
 * D00 US-D00.72: `expected`, the values the caller saw, on the writes of an item (`update_item`, `item_site_set`,
 * `item_copy_to_sites`). The two lists that are replaced whole take the same refusal where they are written: the set's
 * components in `itemComponents.ts`, the supplier order in `purchase/supplierPrices.ts`.
 *
 * WHAT IT STOPS. Two people, or a person and an agent, look at the same item. One saves, then the other saves what they
 * looked at before: the second write lands on a value its writer never saw. With `expected` the write says what it
 * looked at, and the engine compares under the lock that also takes the write, so nothing can move in between.
 *
 * THE RULE, field by field: refused when what stands now differs from `expected` AND from what this write would leave.
 * The second half is the write sent again after a lost answer: its value already stands, so nobody is overwritten. A
 * field the write does not touch has only the first half (the currency beside a price that is typed). Every field that
 * moved is named, and nothing is written.
 *
 * COMPARED AS STORED. '' and a blank text are no value, like null; a name and a number are compared trimmed; a stock
 * type nobody stored is the one the item answers (`stocked` or `not_stocked`, by its stock flag). So a value that comes back as it was answered never refuses by itself.
 *
 * Absent, or an empty object: nothing is compared and the write is what it was. A member that is `undefined` expects
 * nothing. A name this module does not know, or a value of the wrong type, is `invalid_input` naming the field: an
 * expectation is never dropped unseen.
 *
 * NO SECOND PIN. A Vorschlag keeps `expected` in its payload and is judged with it again when it is released. The pin
 * (`agent/vorschlagPin.ts`) watches from the draft to the release and only the columns that make the money; `expected`
 * starts where the caller looked, before the draft, and covers every field the caller names.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { itemHistoryField, itemHistoryWithheld } from './itemHistory.js';

type Value = string | number | boolean | null;
/** `text`: exact, a blank one is none. `trimmed`: the edges do not count. */
type Kind = 'text' | 'trimmed' | 'integer' | 'boolean';

interface ExpectedField {
  kind: Kind;
  /** The column is never empty, so null is no value anybody was answered. */
  required?: true;
  /** What a null stands for: the answer of a row that stores nothing. */
  none?: string;
}

export interface ChangedValue {
  field: string;
  expected: unknown;
  now?: unknown;
  /** The caller may not read this value: the field is named, what it holds is not. */
  withheld?: true;
}

const TEXT: ExpectedField = { kind: 'text' };
const NUMBER: ExpectedField = { kind: 'integer' };
const FLAG: ExpectedField = { kind: 'boolean', required: true };

/** What `get_item` and `list_items` answer as an item: the fields of a patch, and the ones only read. */
const ITEM_FIELDS: Readonly<Record<string, ExpectedField>> = {
  name: { kind: 'trimmed', required: true },
  sku: { kind: 'trimmed' },
  kind: TEXT,
  status: { kind: 'text', none: 'active' },
  categoryId: TEXT,
  description: TEXT,
  note: TEXT,
  defaultUnitPriceMinor: { kind: 'integer', required: true },
  currency: { kind: 'text', required: true },
  defaultTaxCode: TEXT,
  revenueAccountId: TEXT,
  expenseAccountId: TEXT,
  purchaseTaxCode: TEXT,
  costPriceMinor: NUMBER,
  creditPriceMinor: NUMBER,
  kitDiscountBp: NUMBER,
  unit: TEXT,
  unitPurchase: TEXT,
  unitSales: TEXT,
  unitPrice: TEXT,
  unitShip: TEXT,
  priceGroup: TEXT,
  discountGroup: TEXT,
  commissionGroup: TEXT,
  stockType: { kind: 'text', required: true },
  trackStock: FLAG,
  reorderPointQty: NUMBER,
  isSold: FLAG,
  isPurchased: FLAG,
  saleBlock: { kind: 'text', none: 'none' },
  saleBlockReason: TEXT,
  id: { kind: 'text', required: true },
  workspaceId: { kind: 'text', required: true },
  createdAt: { kind: 'text', required: true },
  archived: FLAG,
  variantOfId: TEXT,
  trackingMode: { kind: 'text', none: 'none' },
};

/** The values one warehouse holds of an item; a warehouse without a row of its own holds none of them. */
const SITE_FIELDS: Readonly<Record<string, ExpectedField>> = {
  stockType: TEXT,
  purchaseBlock: TEXT,
  purchaseBlockReason: { kind: 'trimmed' },
  allowNegative: TEXT,
  preferredSupplierId: TEXT,
  reorderPointQty: NUMBER,
  minOrderQty: NUMBER,
  safetyStockQty: NUMBER,
  leadTimeDays: NUMBER,
  defaultLocationId: TEXT,
};

type Members = Readonly<Record<string, unknown>>;

function typeFits(field: ExpectedField, value: unknown): boolean {
  if (value === null) return field.required !== true;
  if (field.kind === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (field.kind === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string';
}

function asStored(field: ExpectedField, value: unknown): Value {
  const none = field.none ?? null;
  if (value === undefined || value === null) return none;
  // A patch is judged by its own rules after this; a value of another type is only compared here.
  if (typeof value !== 'string') return value as Value;
  if (value.trim().length === 0) return none;
  return field.kind === 'trimmed' ? value.trim() : value;
}

function shapeProblem(fields: Readonly<Record<string, ExpectedField>>, expected: unknown): Err | null {
  if (expected === undefined) return null;
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
    return err('invalid_input', { field: 'expected', reason: 'an object of the values you saw, by field name' });
  }
  for (const [name, value] of Object.entries(expected)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(fields, name)) return err('invalid_input', { field: name, in: 'expected', allowed: Object.keys(fields) });
    const field = fields[name] as ExpectedField;
    if (!typeFits(field, value)) {
      return err('invalid_input', { field: name, in: 'expected', reason: `${field.kind === 'trimmed' ? 'text' : field.kind}${field.required ? '' : ' or null'}` });
    }
  }
  return null;
}

function changedFields(
  fields: Readonly<Record<string, ExpectedField>>,
  expected: Members,
  now: Members,
  /** What the write leaves in a field, or undefined where it does not touch it. */
  leaves: (name: string) => unknown,
): ChangedValue[] {
  const changed: ChangedValue[] = [];
  for (const [name, saw] of Object.entries(expected)) {
    if (saw === undefined) continue;
    const field = fields[name] as ExpectedField;
    const stands = asStored(field, now[name]);
    if (stands === asStored(field, saw)) continue;
    const left = leaves(name);
    if (left !== undefined && stands === asStored(field, left)) continue;
    changed.push({ field: name, expected: saw, now: stands });
  }
  return changed;
}

/** Whether `expected` asks for anything: absent and empty are the same call. */
export function expectsSomething(expected: unknown): boolean {
  return typeof expected === 'object' && expected !== null && Object.values(expected).some((v) => v !== undefined);
}

/**
 * Whether this key already wrote under `verb`. A draft sent again under such a key is answered with what the first one
 * did (`draftedActions.ts`), so the comparison before a draft stands aside: a replay answers before `expected` is judged.
 */
export function keySpent(ctx: WorkspaceContext, verb: string, key: unknown): boolean {
  return typeof key === 'string' && key.length > 0 && ctx.store.recordedIdempotencyArgs(ctx.workspaceId, verb, key) !== undefined;
}

export function valueChanged(where: Record<string, unknown>, changed: readonly ChangedValue[]): Err {
  return err('value_changed', { ...where, changed });
}

export function itemExpectedShape(expected: unknown): Err | null {
  return shapeProblem(ITEM_FIELDS, expected);
}

export function siteExpectedShape(expected: unknown): Err | null {
  return shapeProblem(SITE_FIELDS, expected);
}

/** `now` is the item as `get_item` answers it. Call it under the lock of the write, with a shape already checked. */
export function itemExpectedProblem(ctx: WorkspaceContext, itemId: string, expected: unknown, now: Members, patch: Members): Err | null {
  if (!expectsSomething(expected)) return null;
  const saw = expected as Members;
  const leaves = (name: string): unknown => {
    if (patch[name] !== undefined) return patch[name];
    // One stored pair: `stocked` and the stock flag say the same thing, so a write of one leaves the other too.
    if (name === 'trackStock' && patch.stockType !== undefined) return patch.stockType === 'stocked';
    if (name === 'stockType' && patch.trackStock !== undefined) {
      if (patch.trackStock === true) return 'stocked';
      return typeof saw.stockType === 'string' && saw.stockType !== 'stocked' ? saw.stockType : 'not_stocked';
    }
    return undefined;
  };
  const changed = changedFields(ITEM_FIELDS, saw, now, leaves);
  if (changed.length === 0) return null;
  // Who may see a cost is asked where the item history asks it, and nowhere here (US-D00.27).
  const hidden = new Set(itemHistoryWithheld(ctx).map(itemHistoryField));
  return valueChanged({ itemId }, changed.map((c) => (hidden.has(c.field) ? { field: c.field, expected: c.expected, withheld: true } : c)));
}

/** The values of one warehouse that moved. `leaves` is the write's own input; a copy only reads its source and has none. */
export function siteChanges(expected: unknown, now: Members | undefined, leaves: Members = {}): ChangedValue[] {
  return expectsSomething(expected) ? changedFields(SITE_FIELDS, expected as Members, now ?? {}, (name) => leaves[name]) : [];
}
