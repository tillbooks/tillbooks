/**
 * UI pilot unit 2 (owner, 21.11.2026; narrowed by the coordinator, 22.11.2026): A PAYOUT PART ON ANOTHER ACCOUNT, as
 * the open line sends it.
 *
 * A processor payout's bank line books with all its parts (the engine's plan, D216 W3). The person may change the
 * ACCOUNT of a part (or of a whole step, which sets its parts); the amounts, the part's MWST code and the VAT the
 * processor states are the plan's and never change (the engine refuses a code change, `payout_tax_code_fixed`). The
 * open line commits that as `book_bank_line` with the drafted target and `settlement.overrides [{ leg, accountId }]`
 * (the engine's `payoutLegOverrides.ts`): only what differs from the plan, no reason (the engine records the edit
 * itself as the reason, "Konto geändert in der Bankzeile").
 *
 * Pure: no React.
 */
import type { PartEdit } from '../../components/Buchungszeile/steps';

/** One override as `book_bank_line` takes it. D221: a payout rule's move carries its reason (the engine's words). */
export interface PayoutOverride {
  leg: number;
  accountId: string;
  reason?: string;
}

/** A leg of the plan as the drafted target states it. */
export interface PlanLeg {
  accountId: string;
}

/** The overrides the person's edits make on the plan's legs: only another account; none when nothing differs. */
export function payoutOverridesOf(legs: readonly PlanLeg[], edits: ReadonlyMap<number, PartEdit>): PayoutOverride[] {
  const out: PayoutOverride[] = [];
  for (const [leg, e] of [...edits.entries()].sort(([a], [b]) => a - b)) {
    const plan = legs[leg];
    if (plan === undefined || e.accountId === undefined || e.accountId === plan.accountId) continue;
    out.push({ leg, accountId: e.accountId });
  }
  return out;
}

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * D221 (critic r1 CR-2): the overrides a drafted payout target already carries (a payout rule's kept account moves,
 * or an agent's), as `book_bank_line` takes them. Empty when none.
 */
export function draftedOverridesOf(target: Record<string, unknown>): PayoutOverride[] {
  const raw = rec(target.settlement).overrides;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((o) => {
    const x = rec(o);
    return typeof x.leg === 'number' && Number.isSafeInteger(x.leg) && typeof x.accountId === 'string' && x.accountId !== ''
      ? [{ leg: x.leg, accountId: x.accountId, ...(typeof x.reason === 'string' && x.reason !== '' ? { reason: x.reason } : {}) }]
      : [];
  });
}

/**
 * D221 (critic r1 CR-2): the person's edits MERGED over the drafted overrides, per leg: a part the person moved takes
 * their account (an account equal to the plan's drops that leg's override), every other drafted move stays as drafted
 * (with its reason). Sorted by leg. This is the whole list the booking sends.
 */
export function mergedPayoutOverrides(legs: readonly PlanLeg[], drafted: readonly PayoutOverride[], edits: ReadonlyMap<number, PartEdit>): PayoutOverride[] {
  const byLeg = new Map<number, PayoutOverride>(drafted.map((o) => [o.leg, { ...o }]));
  for (const [leg, e] of edits) {
    const plan = legs[leg];
    if (plan === undefined || e.accountId === undefined) continue;
    if (e.accountId === plan.accountId) byLeg.delete(leg);
    else if (byLeg.get(leg)?.accountId !== e.accountId) byLeg.set(leg, { leg, accountId: e.accountId });
  }
  return [...byLeg.values()].sort((a, b) => a.leg - b.leg);
}

/** Do two override lists book the same parts on the same accounts (reasons aside)? */
export function sameOverrides(a: readonly PayoutOverride[], b: readonly PayoutOverride[]): boolean {
  const key = (l: readonly PayoutOverride[]) => JSON.stringify([...l].sort((x, y) => x.leg - y.leg).map((o) => [o.leg, o.accountId]));
  return key(a) === key(b);
}

/**
 * The target with these overrides on its settlement, REPLACING the drafted list (`mergedPayoutOverrides` already holds
 * the drafted moves the person kept). Undefined: the target as it is. An empty list clears a drafted list.
 */
export function withPayoutOverrides(target: Record<string, unknown>, overrides: readonly PayoutOverride[] | undefined): Record<string, unknown> {
  if (overrides === undefined || target.settlement === undefined) return target;
  const settlement = rec(target.settlement);
  if (overrides.length === 0) {
    if (settlement.overrides === undefined) return target;
    const { overrides: _dropped, ...rest } = settlement;
    return { ...target, settlement: rest };
  }
  return { ...target, settlement: { ...settlement, overrides: overrides.map((o) => ({ ...o })) } };
}

/**
 * Critic F5: the engine's refusal of the person's overrides, read off the preview (`compose_entry` answers the booking
 * it would make: `booking.bookable` false, its `verdict` the refusal). `leg` is the part the refusal names
 * (`target.settlement.overrides[i]`), or null when it names none. Null when the preview books.
 */
export function previewOverrideRefusal(answer: unknown, overrides: readonly PayoutOverride[]): { leg: number | null; error: { ok: false; error: string } & Record<string, unknown> } | null {
  const booking = rec(rec(answer).booking);
  if (booking.bookable !== false || overrides.length === 0) return null;
  const verdict = rec(booking.verdict);
  if (typeof verdict.error !== 'string') return null;
  const at = /^target\.settlement\.overrides\[(\d+)\]/.exec(typeof verdict.field === 'string' ? verdict.field : '');
  const leg = at === null ? null : (overrides[Number(at[1])]?.leg ?? null);
  return { leg, error: { ...verdict, ok: false, error: verdict.error } };
}
