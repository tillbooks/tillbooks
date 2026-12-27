/**
 * A46 K1 (critic K1 r1 LOW-5, the sweep, r2 finding 2, 19.12.2026): the ONE resolver of every company or
 * group id a group verb takes as input.
 *
 * Three rounds found the same oracle three times (the group id, the member id, the holder id): a check that
 * asked "does it exist" before "may the caller see it" answered an unknown id differently from a hidden one.
 * The class is closed here, once: every id is resolved at the door, before any validation that could reveal
 * existence, and every refusal is `idRefusal()`, the same `permission_denied` with no field, for an id that
 * does not exist, one the caller may not see and one where the caller lacks the right asked.
 *
 * - A group id resolves when the group exists AND the caller holds the verb's right in it.
 * - A company id resolves when the company exists, a group answer may NAME it to the caller (the report's
 *   door, `gctx.sees`) and, when the field asks one, the caller holds that capability there by the
 *   company's own door.
 *
 * Each verb declares its id fields in ONE place, `GROUP_VERB_IDS` next to the schemas in
 * `src/api/group-actions.ts` (critic K1 r3 LOW 3, 19.12.2026); the builder reads that declaration and
 * resolves every field before the transaction writes anything, so a refusal here writes no row, no
 * `group_audit` row either. `test/konzern/group-id-resolver.test.mjs` proves the resolver for every declared
 * field, and fails when a schema field that looks like an id (by name or description) is not declared or a
 * declared field is not in the schema: a new id field fails one way or the other, never silently.
 */
import { err } from '../result.js';
import type { Result } from '../result.js';
import type { GroupRow } from './port.js';
import type { GroupRight } from './schema.js';

/** The one refusal for an id the caller may not use: unknown, hidden or not admitted alike. */
export function idRefusal(): Result {
  return err('permission_denied', {});
}

/** The facts the resolver asks, bound per call by `src/api/group-actions.ts`. Each answers a boolean only. */
export interface ResolverFacts {
  groupById(groupId: string): GroupRow | undefined;
  hasGrant(groupId: string, right: GroupRight): boolean;
  companyExists(company: string): boolean;
  /** May a group answer name `company` to the caller (the report's door)? */
  named(company: string): boolean;
  /** Does the caller hold `capability` in `company` by that company's own door? */
  admits(company: string, capability: string): boolean;
}

/**
 * One id field of a verb's input: a group id (resolved by `resolveGroup` with the verb's right) or a company id
 * (by `resolveCompanyIds`: the capability the caller needs there, and the parent as its default).
 */
export interface IdField {
  readonly kind: 'group' | 'company';
  readonly capability?: string;
  /** When the field is absent, the group's parent stands in for it (the default holder). */
  readonly fallback?: 'parent';
}

export type IdFields = Readonly<Record<string, IdField>>;

/** The group, when it exists and the caller holds `right` in it; otherwise undefined (answer `idRefusal()`). */
export function resolveGroup(facts: ResolverFacts, groupId: string, right: GroupRight): GroupRow | undefined {
  const group = facts.groupById(groupId);
  return group !== undefined && facts.hasGrant(groupId, right) ? group : undefined;
}

/** Does `company` resolve for the caller: it exists, may be named, and (when asked) admits `capability`? */
export function resolvesCompany(facts: ResolverFacts, company: string, capability: string | undefined): boolean {
  const exists = facts.companyExists(company);
  const named = facts.named(company);
  const admitted = capability === undefined || facts.admits(company, capability);
  return exists && named && admitted;
}

/**
 * Resolve every declared company id of `input` (a string, or an array of strings). A value of the wrong
 * shape is left to the verb's own `invalid_input`, which says nothing about existence. Returns the refusal,
 * or undefined when every id resolves.
 */
export function resolveCompanyIds(facts: ResolverFacts, fields: IdFields, input: Readonly<Record<string, unknown>>, group?: GroupRow): Result | undefined {
  for (const [field, spec] of Object.entries(fields)) {
    if (spec.kind !== 'company') continue;
    const raw = input[field] ?? (spec.fallback === 'parent' ? group?.parentCompanyId : undefined);
    const ids = Array.isArray(raw) ? raw : [raw];
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0) continue;
      if (!resolvesCompany(facts, id, spec.capability)) return idRefusal();
    }
  }
  return undefined;
}
