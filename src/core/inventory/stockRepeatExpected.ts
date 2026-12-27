/**
 * `expected` on `stock_repeat_save`: the values the caller saw of a repeat it changes, by the names `stock_repeat_list`
 * answers. The rule and the refusal are those of `update_item` and `update_contact` (`sales/itemExpected.ts`): refused
 * `value_changed` when what stands now is neither what the caller saw nor what this write leaves, every such field
 * named, nothing written. Absent: nothing is compared, as before.
 *
 * Compared as stored: a blank text is none, and the lines are ONE value (item, quantity and cost of each, in their order).
 */
import { err } from '../result.js';
import type { Err } from '../result.js';
import { expectsSomething, valueChanged } from '../sales/itemExpected.js';
import type { ChangedValue } from '../sales/itemExpected.js';

/** The value as one comparable, or undefined when it is of another kind than this field holds. */
type Read = (value: unknown) => string | number | null | undefined;

const text: Read = (v) => (typeof v === 'string' ? v.trim() || null : v === null ? null : undefined);
const whole: Read = (v) => (Number.isInteger(v) ? (v as number) : undefined);
const lines: Read = (v) => {
  if (!Array.isArray(v)) return undefined;
  const rows: [string, number, number | null][] = [];
  for (const raw of v) {
    const l = (raw ?? {}) as { itemId?: unknown; qty?: unknown; unitCostMinor?: unknown };
    const cost = l.unitCostMinor ?? null;
    if (typeof l.itemId !== 'string' || !Number.isInteger(l.qty) || (cost !== null && !Number.isInteger(cost))) return undefined;
    rows.push([l.itemId, l.qty as number, cost as number | null]);
  }
  return JSON.stringify(rows);
};

const FIELDS: Readonly<Record<string, Read>> = {
  name: text, kind: text, locationId: text, toLocationId: text, every: whole, unit: text, startOn: text, endOn: text, description: text, notes: text, lines,
};

/** Never empty on a repeat. */
const REQUIRED: ReadonlySet<string> = new Set(['name', 'kind', 'locationId', 'every', 'unit', 'startOn', 'lines']);

export function stockRepeatExpectedShape(expected: unknown, changes: boolean): Err | null {
  if (expected === undefined) return null;
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
    return err('invalid_input', { field: 'expected', reason: 'an object of the values you saw, by field name' });
  }
  if (!changes && expectsSomething(expected)) return err('invalid_input', { field: 'expected', reason: 'only with repeatId: a new repeat replaces nothing' });
  for (const [name, value] of Object.entries(expected)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(FIELDS, name)) return err('invalid_input', { field: name, in: 'expected', allowed: Object.keys(FIELDS) });
    if (value === null && REQUIRED.has(name)) return err('invalid_input', { field: name, in: 'expected', reason: 'never empty, so null is nothing you saw' });
    if ((FIELDS[name] as Read)(value) === undefined) return err('invalid_input', { field: name, in: 'expected', reason: 'not a value this field can hold' });
  }
  return null;
}

/**
 * `now` is the repeat as `stock_repeat_list` answers it (its head fields and `lines`); `leaves` is what this write will
 * store of each field IT WRITES. A field it leaves alone is not in `leaves` and has only the first half of the rule. Call it under the lock of the write, with a shape already checked.
 */
export function stockRepeatExpectedProblem(repeatId: string, expected: unknown, now: Readonly<Record<string, unknown>>, leaves: Readonly<Record<string, unknown>>): Err | null {
  if (!expectsSomething(expected)) return null;
  const changed: ChangedValue[] = [];
  for (const [name, saw] of Object.entries(expected as Record<string, unknown>)) {
    if (saw === undefined) continue;
    const read = FIELDS[name] as Read;
    const stands = read(now[name] ?? null);
    if (stands === read(saw) || (Object.hasOwn(leaves, name) && stands === read(leaves[name] ?? null))) continue;
    changed.push({ field: name, expected: saw, now: now[name] ?? null });
  }
  return changed.length === 0 ? null : valueChanged({ repeatId }, changed);
}
