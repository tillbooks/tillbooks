/**
 * D296 (A24 US-A24.9, critic 18.12.2026 F6): THE PAYROLL FIELD MAP of the payroll write verbs' answers.
 *
 * The idempotency memo is keyed by book, verb and key, never by caller (`sqlite-store.ts`, `rememberIdempotent`): a
 * stored answer is replayed to any caller who passes the verb's A24 gate with the same key and arguments. Four payroll
 * posting verbs gate on `post` alone, so a `post` holder without `hr.payroll` could read another caller's stored
 * answer whole. The registry therefore re-applies this map for the CALLING caller on every write's outcome, fresh or
 * replayed (`registry.ts`, the write dispatch): a field listed here is withheld from a caller who lacks its right, so
 * a replay never returns a field that caller's own call would withhold. The stored answer stays whole; a caller who
 * holds the rights (one person, an unprovisioned book) gets today's answer unchanged.
 *
 * A withheld field reads `null`, and the answer names it under `withheld` with the right it needs.
 *
 * A24 US-A24.15 (security audit 12.2026, critic r3 F5): the fields are no longer listed here. The one personnel field
 * table (`agent/personnelNeeds.ts`, `PERSONNEL_FIELDS`) holds them with the argument fields of the same verbs, so an
 * answer and a call's record cannot disagree about a field; this file applies the table's `answer` side.
 */

import { personnelFieldRules, withholdPath } from '../agent/personnelNeeds.js';

const PAYROLL = 'hr.payroll';

/**
 * The answer `outcome` of `verb` as the calling caller may read it. `holds` answers whether that caller holds a
 * right; it is asked only when a mapped field carries a value. `summary`: the SR-C rules that hold under
 * `payroll.gl_detail = summary` only apply (a settlement's period is shown while it is a calendar period). Returns
 * `outcome` itself when nothing is withheld (a failure, an unmapped verb, a caller with the rights).
 */
export function maskPayrollOutcome<T>(verb: string, outcome: T, holds: (capability: string) => boolean, opts: { readonly summary?: boolean } = {}): T {
  // An answer carries no wage file, so its gate never applies here.
  const map = personnelFieldRules(verb, 'answer', { summary: opts.summary === true, wageFileRights: [] });
  if (map.length === 0 || outcome === null || typeof outcome !== 'object') return outcome;
  if ((outcome as unknown as Record<string, unknown>).ok !== true) return outcome;
  let current: unknown = outcome;
  const denied: string[] = [];
  const held = new Map<string, boolean>();
  const holdsOnce = (capability: string): boolean => {
    if (!held.has(capability)) held.set(capability, holds(capability));
    return held.get(capability) as boolean;
  };
  for (const r of map) {
    const stripped = withholdPath(current, r.path.split('.'), null, r.detail);
    if (!stripped.hit || r.rights.every(holdsOnce)) continue;
    current = stripped.node;
    denied.push(r.path);
  }
  if (denied.length === 0) return outcome;
  return { ...(current as Record<string, unknown>), withheld: { fields: denied, capability: PAYROLL } } as unknown as T;
}
