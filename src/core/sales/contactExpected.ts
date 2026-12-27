/**
 * `expected` on `update_contact`: the values the caller saw, by the names `get_contact` answers. The rule and the
 * refusal are those of `update_item` (`itemExpected.ts`): refused `value_changed` when what stands now is neither what
 * the caller saw nor what this write leaves, every such field named, nothing written. Absent: nothing is compared.
 *
 * Compared as stored: a blank text is none, the address is one value (all blank is none), and the order of roles and
 * segments does not count.
 */
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isPaymentTermsRule } from '../setup/paymentTermsRule.js';
import { expectsSomething, valueChanged } from './itemExpected.js';
import type { ChangedValue } from './itemExpected.js';

/** The value as one comparable, or undefined when it is of another kind than this field holds. */
type Read = (value: unknown) => string | number | boolean | null | undefined;

const text: Read = (v) => (typeof v === 'string' ? v.trim() || null : v === null ? null : undefined);
const days: Read = (v) => (v === null || Number.isInteger(v) ? (v as number | null) : undefined);
// A contact without a rule counts plain days, and answers none.
const rule: Read = (v) => (v === null ? 'days' : isPaymentTermsRule(v) ? (v as string) : undefined);
const flag: Read = (v) => (typeof v === 'boolean' ? v : undefined);
const tags: Read = (v) => (Array.isArray(v) && v.every((one) => typeof one === 'string') ? JSON.stringify([...v].map((one: string) => one.trim()).sort()) : undefined);
const address: Read = (v) => {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return undefined;
  const parts = ['street', 'houseNo', 'zip', 'city', 'country'].map((part) => text((v as Record<string, unknown>)[part] ?? null));
  if (parts.includes(undefined)) return undefined;
  return parts.every((part) => part === null) ? null : JSON.stringify(parts);
};

const FIELDS: Readonly<Record<string, Read>> = {
  partyRole: text, name: text, address, vatNumber: text, email: text, defaultCurrency: text, paymentTermsDays: days, paymentTermsRule: rule,
  kind: text, companyContactId: text, roles: tags, segments: tags, lang: text, ledgerGroundingEnabled: flag,
};

/** The days and how they are counted, one answer. */
const TERMS: readonly string[] = ['paymentTermsDays', 'paymentTermsRule'];

export function contactExpectedShape(expected: unknown): Err | null {
  if (expected === undefined) return null;
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
    return err('invalid_input', { field: 'expected', reason: 'an object of the values you saw, by field name' });
  }
  for (const [name, value] of Object.entries(expected)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(FIELDS, name)) return err('invalid_input', { field: name, in: 'expected', allowed: Object.keys(FIELDS) });
    if ((FIELDS[name] as Read)(value) === undefined) return err('invalid_input', { field: name, in: 'expected', reason: 'not a value this field can hold' });
  }
  return null;
}

/** `now` is the contact as `get_contact` answers it. Call it under the lock of the write, with a shape already checked. */
export function contactExpectedProblem(contactId: string, expected: unknown, now: Readonly<Record<string, unknown>>, patch: Readonly<Record<string, unknown>>): Err | null {
  if (!expectsSomething(expected)) return null;
  const changed: ChangedValue[] = [];
  const saw = expected as Record<string, unknown>;
  const stands = (name: string) => (FIELDS[name] as Read)(now[name] ?? null);
  const wasSeen = (name: string) => stands(name) === (FIELDS[name] as Read)(saw[name]);
  const isLeft = (name: string) => patch[name] !== undefined && stands(name) === (FIELDS[name] as Read)(patch[name]);
  const names = Object.keys(saw).filter((name) => saw[name] !== undefined);
  // Who saw the days and how they are counted saw one answer: it stands as a whole or it changed as a whole, and both halves
  // are said. Half of it equal to what is written now would leave the caller with terms nobody stored.
  const together = TERMS.every((name) => names.includes(name));
  const termsStand = TERMS.every(wasSeen) || (patch.paymentTermsDays !== undefined && TERMS.every((name) => isLeft(name) || (name === 'paymentTermsRule' && patch[name] === undefined && (patch.paymentTermsDays !== null || stands(name) === 'days'))));
  for (const name of names) {
    if (together && TERMS.includes(name) ? termsStand : wasSeen(name) || isLeft(name)) continue;
    changed.push({ field: name, expected: saw[name], now: now[name] ?? null });
  }
  return changed.length === 0 ? null : valueChanged({ contactId }, changed);
}
