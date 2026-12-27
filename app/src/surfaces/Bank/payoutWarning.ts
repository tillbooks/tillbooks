/**
 * D216 W3/W8 (critic, Studio side): under `settlement.book_with_bank_line = breakdown`, booking a bank line that
 * matches a payout WITHOUT its breakdown target answers the warning `payout_events_left_open` and names the events
 * the breakdown would have booked (`payoutEventsLeftOpen`, per payout). They are open events from then on. The
 * result toast says it; this is the typed hook it reads.
 *
 * Pure: no React, no catalogue, so a suite pins it under Node and the toast only asks for the words.
 */

/** The warning code `book_bank_line` answers (the engine's `bankBooking.ts`). */
export const PAYOUT_EVENTS_LEFT_OPEN = 'payout_events_left_open';

/** One payout the booked line is, and the events of it left open (`payoutEventsLeftOpen[]`). */
export interface PayoutLeftOpen {
  system: string;
  processor: string;
  payoutEventId: string;
  eventIds: string[];
}

export interface PayoutEventsLeftOpen {
  /** How many events stay open, over every payout the line is. */
  count: number;
  payouts: PayoutLeftOpen[];
}

const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The warning a `book_bank_line` answer carries, or null (no warning code: no warning, whatever else it says). */
export function payoutEventsLeftOpenOf(answer: unknown): PayoutEventsLeftOpen | null {
  const top = record(answer);
  // An approved Vorschlag answers with the verb's own answer under `result` (`approve_drafted_action`).
  const a = Array.isArray(top.warnings) ? top : record(top.result);
  if (!Array.isArray(a.warnings) || !a.warnings.includes(PAYOUT_EVENTS_LEFT_OPEN)) return null;
  const raw = Array.isArray(a.payoutEventsLeftOpen) ? a.payoutEventsLeftOpen : [];
  const payouts = raw.map((p) => {
    const o = record(p);
    const eventIds = Array.isArray(o.eventIds) ? o.eventIds.filter((x): x is string => typeof x === 'string' && x !== '') : [];
    return { system: str(o.system), processor: str(o.processor), payoutEventId: str(o.payoutEventId), eventIds };
  });
  return { count: payouts.reduce((n, p) => n + p.eventIds.length, 0), payouts };
}

/** The toast's sentence for it, from the caller's catalogue (`bankInbox.payoutOpenEvents`, plural by count). */
export function payoutEventsLeftOpenWords(t: (key: string, p?: Record<string, string | number>) => string, answer: unknown): string | null {
  const w = payoutEventsLeftOpenOf(answer);
  return w === null ? null : leftOpenWords(t, w);
}

/** The same sentence for a warning already read (a host that carries the parsed warning, not the answer). */
export function leftOpenWords(t: (key: string, p?: Record<string, string | number>) => string, w: PayoutEventsLeftOpen): string {
  return w.count > 0 ? t('bankInbox.payoutOpenEvents.some', { count: w.count }) : t('bankInbox.payoutOpenEvents.unknown');
}

/**
 * D216 W3: the refusal codes a payout plan answers (`PAYOUT_PLAN_REFUSALS` in the engine's `payoutBreakdown.ts`).
 * A `payout_breakdown` proposal with no target carries one as `reasonParams.refused`; Buchen says it on hover.
 */
export const PAYOUT_REFUSALS = [
  'payout_not_found',
  'payout_not_this_line',
  'settlement_template_missing',
  'payout_residual',
  'payout_transfer_only',
  'payout_not_zero',
  'payout_nothing_to_book',
  'payout_breakdown_changed',
  'open_events_within_grace',
  // A42 section 19: several equal payouts of one source, the book asks a person (the chooser on the line).
  'payout_pick',
] as const;

/** The words for a payout refusal (`bankInbox.payoutPlan.refused.<code>`), a code the Studio does not know as "other". */
export function payoutRefusalWords(t: (key: string, p?: Record<string, string | number>) => string, code: string): string {
  return t(`bankInbox.payoutPlan.refused.${(PAYOUT_REFUSALS as readonly string[]).includes(code) ? code : 'other'}`);
}
