/**
 * D224: the payout behind a Bank line, read once when the line opens (`settlement_payout_for_bank_line`): its clearing
 * account and its composition, so the open booking reads as the Pendenzen line's steps (1 Auszahlung, 2 Verkäufe,
 * 3 Gebühren, 4 Weitergeleitet, Alle). The same read Pendenzen makes (`FullLine`); it posts nothing.
 *
 * Null while unread, on any refusal, or when the line matches no single payout: the steps then pair each leg with the
 * bank, one step, and nothing is made up.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import type { PayoutEventFact } from '../../components/Buchungszeile/steps';

export interface PayoutMatch {
  clearingAccountId: string | null;
  events: PayoutEventFact[] | null;
}

const rec = (x: unknown): Record<string, unknown> => (x !== null && typeof x === 'object' ? (x as Record<string, unknown>) : {});
const str = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null);

/** The one payout a settlement feed matches to this line, as `settlement_payout_for_bank_line` answers it. */
export function payoutMatchOf(body: unknown): PayoutMatch | null {
  const matches = rec(body).matches;
  const m = Array.isArray(matches) && matches.length === 1 ? rec(matches[0]) : null;
  if (m === null) return null;
  const events = rec(m.composition).events;
  return {
    clearingAccountId: str(m.clearingAccountId),
    events: Array.isArray(events)
      ? events.flatMap((e) => {
          const x = rec(e);
          return typeof x.kind === 'string' && typeof x.amountMinor === 'number'
            ? [{ eventId: str(x.eventId), kind: x.kind, amountMinor: x.amountMinor, vatMinor: typeof x.vatMinor === 'number' ? x.vatMinor : null, invoiceNumber: str(x.invoiceNumber), description: str(x.description), day: str(x.day) }]
            : [];
        })
      : null,
  };
}

export function usePayoutMatch(workspaceId: string, bankTxnId: string, enabled: boolean): PayoutMatch | null {
  const client = useClient();
  const [match, setMatch] = useState<PayoutMatch | null>(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    void (async () => {
      try {
        const res = await client.call('settlement_payout_for_bank_line', { workspaceId, bankTxnId });
        if (live && !isErr(res.body)) setMatch(payoutMatchOf(res.body));
      } catch {
        // No feed: the booking still reads, one step against the bank.
      }
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, bankTxnId, enabled]);
  return match;
}
