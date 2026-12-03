/**
 * D221 (critic r1 CR-2): a payout rule's proposal carries its kept account moves in `target.settlement.overrides`, and
 * that is what made the line "sicher". Bank's draft model must carry them EXACTLY as proposed, so "Alle sicheren
 * buchen" (`proposalTarget` then `bookTargetOf`) books what the person was shown, never the plan's template accounts.
 * SYNTHETIC BY CONSTRUCTION: invented ids and amounts.
 */
import { describe, expect, it } from 'vitest';

import { bookTargetOf, proposalTarget, settlementRefOf, targetKey, type BankInboxLine } from './model';
import { payoutEntryOfLegs } from './PayoutEntries';

const PLAN = 'f'.repeat(64);
const SETTLEMENT = { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_2', planSha256: PLAN };
const MOVES = [
  { leg: 1, accountId: 'acc_6575', reason: 'Konto aus der Auszahlungsregel' },
  { leg: 2, accountId: 'acc_6575', reason: 'Konto aus der Auszahlungsregel' },
];
const LEGS = [
  { accountId: 'acc_3400', amountMinor: 32_430, taxCode: 'UST81', taxAmountMinor: 2_430 },
  { accountId: 'acc_6940', amountMinor: -324, taxCode: 'VST-M', taxAmountMinor: 24 },
  { accountId: 'acc_6940', amountMinor: -649, taxCode: 'VST-M', taxAmountMinor: 49 },
  { accountId: 'acc_6940', amountMinor: -900 },
];

const line = (settlement: Record<string, unknown>): BankInboxLine =>
  ({
    bankTxnId: 'btx_p2',
    bankAccountId: 'ba_1',
    amountMinor: 30_557,
    currency: 'CHF',
    creditDebit: 'CRDT',
    state: 'open',
    proposal: { target: { kind: 'accounts', legs: LEGS, settlement }, certainty: 'sure', reasonCode: 'payout_breakdown', reasonParams: { payoutRuleId: 'sprule_1' }, vatCode: null },
  }) as unknown as BankInboxLine;

describe('D221: Bank carries a payout rule\'s moves', () => {
  it('the sure proposal books with exactly the moves it was proposed with', () => {
    const target = proposalTarget(line({ ...SETTLEMENT, overrides: MOVES }));
    expect(target).not.toBeNull();
    const sent = bookTargetOf(target!) as { settlement: Record<string, unknown>; legs: unknown[] };
    expect(sent.settlement).toEqual({ ...SETTLEMENT, overrides: MOVES });
    expect(sent.legs).toHaveLength(4);
  });

  it('a payout without moves sends none (the plan as it stands)', () => {
    const sent = bookTargetOf(proposalTarget(line(SETTLEMENT))!) as { settlement: Record<string, unknown> };
    expect(sent.settlement).toEqual(SETTLEMENT);
  });

  it('the moves are part of the target\'s identity, and malformed ones are not carried', () => {
    const a = proposalTarget(line({ ...SETTLEMENT, overrides: MOVES }));
    const b = proposalTarget(line(SETTLEMENT));
    expect(targetKey(a)).not.toBe(targetKey(b));
    expect(settlementRefOf({ ...SETTLEMENT, overrides: [{ leg: 'x', accountId: 'acc_1' }, { leg: 1 }] })).toEqual(SETTLEMENT);
  });

  it('until the preview answers, the payout\'s entry shows a moved part on its new account', () => {
    const target = proposalTarget(line({ ...SETTLEMENT, overrides: MOVES }));
    const entry = payoutEntryOfLegs(line({ ...SETTLEMENT, overrides: MOVES }), 'acc_1020', target as never);
    const accounts = entry.lines.map((l) => l.accountId);
    expect(accounts.filter((a) => a === 'acc_6575')).toHaveLength(2);
    expect(accounts.filter((a) => a === 'acc_6940')).toHaveLength(1);
  });
});
