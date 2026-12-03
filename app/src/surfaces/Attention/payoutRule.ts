/**
 * D221: the star "Freigeben und künftig automatisch" (and "Als Regel speichern") on a processor PAYOUT's bank line.
 *
 * A payout books with all its parts (the engine's plan, D212 phase B), so its rule is no Buchungsregel with legs: it
 * is the settlement source's payout rule (`set_bank_standard { outcome: 'payout', fromBankTxnId }`). Later payouts of
 * that source keep booking with all their parts, the account changes the booking made are kept per part kind, and the
 * line is "sicher" under `bank.buchungsregel_mode`. The save reads those changes off the booking that just landed
 * (its own records), so the rule holds exactly what was booked; the Studio sends no legs.
 *
 * The slot is the source's live payout rule (one per source), read before anything is booked: one standing there is
 * named in the confirm and pinned (`expectSlotStandardId`), so a save never replaces a rule the person was not shown.
 */
import { isErr, type Err, type TillClient } from '../../lib/client';

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The settlement source a payout Vorschlag books (its target's `settlement`), or null for any other Vorschlag. */
export interface PayoutRef {
  system: string;
  processor: string;
}

export function payoutRefOf(action: { actionTool: string; payload: Record<string, unknown> }): PayoutRef | null {
  if (action.actionTool !== 'book_bank_line' || typeof action.payload.bankTxnId !== 'string') return null;
  const target = rec(action.payload.target);
  if (target.kind !== 'accounts') return null;
  const s = rec(target.settlement);
  return typeof s.system === 'string' && s.system !== '' && typeof s.processor === 'string' && s.processor !== '' ? { system: s.system, processor: s.processor } : null;
}

/** A live payout rule as `list_bank_standards` answers it (only what the slot needs). */
function payoutRuleOf(raw: unknown, ref: PayoutRef): { id: string; name: string } | null {
  const s = rec(raw);
  const p = rec(s.payout);
  if (s.outcome !== 'payout' || p.system !== ref.system || p.processor !== ref.processor || typeof s.id !== 'string') return null;
  const label = typeof s.label === 'string' && s.label.trim() !== '' ? s.label.trim() : null;
  return { id: s.id, name: label ?? ref.processor };
}

/** The source's live payout rule, read whole from the rules; `ok: false` when it cannot be read (book nothing then). */
export async function readPayoutSlot(client: TillClient, workspaceId: string, ref: PayoutRef): Promise<{ ok: true; existing: { id: string; name: string } | null } | { ok: false; refusal: Err }> {
  const listed = await client.call('list_bank_standards', { workspaceId, scope: 'bank' });
  if (isErr(listed.body)) return { ok: false, refusal: listed.body };
  const list = rec(listed.body).standards;
  const found = Array.isArray(list) ? list.map((r) => payoutRuleOf(r, ref)).find((r) => r !== null) : undefined;
  return { ok: true, existing: found ?? null };
}

/** What saving the payout rule came to (the D207 outcomes). */
export type PayoutRuleOutcome = { kind: 'saved'; standardId: string } | { kind: 'unchanged' } | { kind: 'replaced' } | { kind: 'failed'; refusal: Err };

/** Save the source's payout rule from the line the click just booked, under the click's one key. */
export async function savePayoutRule(
  client: TillClient,
  workspaceId: string,
  plan: { bankTxnId: string; expectSlotStandardId: string | null; idempotencyKey: string },
): Promise<PayoutRuleOutcome> {
  const res = await client.call('set_bank_standard', {
    workspaceId,
    fromBankTxnId: plan.bankTxnId,
    outcome: 'payout',
    expectSlotStandardId: plan.expectSlotStandardId,
    idempotencyKey: plan.idempotencyKey,
  });
  if (isErr(res.body)) return { kind: 'failed', refusal: res.body };
  const body = res.body as { standard?: { id?: unknown }; supersededId?: unknown; unchanged?: unknown };
  if (body.unchanged === true) return { kind: 'unchanged' };
  if (typeof body.supersededId === 'string' && body.supersededId !== '') return { kind: 'replaced' };
  const id = body.standard?.id;
  return typeof id === 'string' && id !== '' ? { kind: 'saved', standardId: id } : { kind: 'failed', refusal: { ok: false, error: 'invalid_answer' } };
}
