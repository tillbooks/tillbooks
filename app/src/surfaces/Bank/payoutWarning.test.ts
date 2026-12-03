/**
 * D216 (critic, Studio side): the typed hook for the breakdown warning a `book_bank_line` answer carries, in the
 * engine's shape (`warnings: ['payout_events_left_open']`, `payoutEventsLeftOpen: [{ ..., eventIds }]`). Synthetic.
 */
import { describe, expect, it } from 'vitest';

import { PAYOUT_EVENTS_LEFT_OPEN, leftOpenWords, payoutEventsLeftOpenOf, payoutEventsLeftOpenWords, payoutRefusalWords } from './payoutWarning';

const t = (key: string, p: Record<string, string | number> = {}) => `${key}${Object.keys(p).length > 0 ? JSON.stringify(p) : ''}`;

describe('D216: the payout breakdown warning on a booking', () => {
  it('the engine\'s code is payout_events_left_open', () => {
    expect(PAYOUT_EVENTS_LEFT_OPEN).toBe('payout_events_left_open');
  });

  it('no warning code, other warnings, a malformed answer: none (a stray field alone is no warning)', () => {
    expect(payoutEventsLeftOpenOf({ ok: true, warnings: [] })).toBeNull();
    expect(payoutEventsLeftOpenOf({ ok: true, warnings: ['control_account_leg'], payoutEventsLeftOpen: [{ eventIds: ['ev_1'] }] })).toBeNull();
    expect(payoutEventsLeftOpenOf(null)).toBeNull();
    expect(payoutEventsLeftOpenWords(t, { warnings: [] })).toBeNull();
  });

  it('the payouts and their open events are read and counted over every payout', () => {
    const answer = {
      ok: true,
      state: 'booked',
      warnings: ['accepted_difference', PAYOUT_EVENTS_LEFT_OPEN],
      payoutEventsLeftOpen: [
        { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_1', eventIds: ['ev_1', 'ev_2'] },
        { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_2', eventIds: ['ev_3', 7] },
      ],
    };
    const w = payoutEventsLeftOpenOf(answer);
    expect(w?.count).toBe(3);
    expect(w?.payouts.map((p) => [p.payoutEventId, p.eventIds])).toEqual([
      ['po_1', ['ev_1', 'ev_2']],
      ['po_2', ['ev_3']],
    ]);
    expect(payoutEventsLeftOpenWords(t, answer)).toBe('bankInbox.payoutOpenEvents.some{"count":3}');
  });

  it('the code without the events: said without a number', () => {
    expect(payoutEventsLeftOpenOf({ warnings: [PAYOUT_EVENTS_LEFT_OPEN] })).toEqual({ count: 0, payouts: [] });
    expect(payoutEventsLeftOpenWords(t, { warnings: [PAYOUT_EVENTS_LEFT_OPEN] })).toBe('bankInbox.payoutOpenEvents.unknown');
  });
});

describe('D216 W3/F4: the warning read off an approval and said once', () => {
  const left = { ok: true, warnings: ['payout_events_left_open'], payoutEventsLeftOpen: [{ system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_1', eventIds: ['ev_1', 'ev_2'] }] };

  it('an approved Vorschlag carries the verb\'s answer under result: the warning is read there', () => {
    expect(payoutEventsLeftOpenOf({ ok: true, actionId: 'act_1', status: 'executed', result: left })?.count).toBe(2);
    expect(payoutEventsLeftOpenOf({ ok: true, actionId: 'act_1', status: 'executed', result: { ok: true, warnings: [] } })).toBeNull();
  });

  it('the parsed warning and the answer say the same words', () => {
    const w = payoutEventsLeftOpenOf(left);
    expect(w).not.toBeNull();
    expect(leftOpenWords(t, w as NonNullable<typeof w>)).toBe(payoutEventsLeftOpenWords(t, left));
    expect(leftOpenWords(t, { count: 0, payouts: [] })).toBe('bankInbox.payoutOpenEvents.unknown');
  });

  it('a refusal code the Studio does not know reads as "other"', () => {
    expect(payoutRefusalWords(t, 'payout_residual')).toBe('bankInbox.payoutPlan.refused.payout_residual');
    expect(payoutRefusalWords(t, 'something_new')).toBe('bankInbox.payoutPlan.refused.other');
  });
});
