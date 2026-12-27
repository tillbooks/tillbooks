/**
 * D343: a call that blocks a customer or sets a limit and names nobody TILL knows. Its reason is about a person nobody can tell any
 * more, so no erasure could find it. The record of the call keeps the call without the words.
 *
 * A leaf: SQL only, so the agent's record (`../agent/trace.ts`) can ask it. §H-TENANT on every query.
 */
import { mapCarried } from '../agent/keptArgs.js';
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

/** The acts that carry typed words, with the field and the table that say whom they are about. */
const NAMED_BY: Readonly<Record<string, readonly [field: string, table: 'contact' | 'contact_limit_change']>> = {
  contacts_set_standing: ['contactId', 'contact'],
  contacts_set_credit_limit: ['contactId', 'contact'],
  contacts_decide_credit_limit: ['requestId', 'contact_limit_change'],
};
/** The texts of these acts that are nobody's words. */
const NO_WORDS: ReadonlySet<string> = new Set(['workspaceId', 'idempotencyKey', 'blockScope', 'decision']);

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Why a call of these acts names nobody TILL knows, or undefined. Asked before it becomes a proposal, and when it is recorded. */
export function standingCallRefusal(ctx: WorkspaceContext, verb: string, args: Readonly<Record<string, unknown>>): Result | undefined {
  const [field, table] = NAMED_BY[verb] as readonly [string, string];
  const id = args[field];
  if (typeof id !== 'string' || id === '') return err('invalid_input', { field });
  return ctx.store.db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) === undefined ? err('not_found', { [field]: id }) : undefined;
}

/** The arguments of a recorded call, without the words of one that names nobody. Anything else comes back as it is. */
export function withoutStrayStandingWords(ctx: WorkspaceContext, verb: string, args: unknown): unknown {
  if (!isRecord(args)) return args;
  const named = Object.hasOwn(NAMED_BY, verb) ? NAMED_BY[verb] : undefined;
  if (named === undefined) {
    let stray = false;
    const out = mapCarried(verb, args, (called, inner) => {
      const next = withoutStrayStandingWords(ctx, called, inner);
      stray ||= next !== inner;
      return next;
    });
    // What the agent said beside the call it carries is about the same nobody.
    if (!stray) return args;
    return typeof out['agentReason'] === 'string' ? { ...out, agentReason: { omitted: true } } : out;
  }
  if (standingCallRefusal(ctx, verb, args) === undefined) return args;
  const [field] = named;
  // An id keeps its place, so that a slip in it can be seen. One with a space in it is no id.
  const isId = (key: string, v: string): boolean => key === field && !/\s/u.test(v);
  return Object.fromEntries(
    Object.entries(args).map(([key, v]) => [key, typeof v !== 'string' || v === '' || NO_WORDS.has(key) || isId(key, v) ? v : { omitted: true }]),
  );
}
