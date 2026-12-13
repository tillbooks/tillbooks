/**
 * kr-head-history (D237): the chronicle of one bill, read from the engine (`get_vendor_bill_history`):
 * captured, posted, held, in a run, paid, corrected, voided. One line per event, the date and the word;
 * who did it is on hover. A failed or empty read shows nothing rather than an invented line.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, formatDate } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';

export interface BillHistoryEvent {
  at: string;
  kind: string;
  label: string;
  actor: string | null;
}

/** The event kinds the Studio words itself; any other shows the engine's own label. */
const KINDS: ReadonlySet<string> = new Set([
  'create',
  'post',
  'reverse',
  'write_off',
  'update_draft',
  'update_reference',
  'hold',
  'release',
  'reclassify',
  'correct_vat',
  'attach_receipt',
  'in_run',
  'paid',
  'payment_reversed',
]);

export function parseHistory(body: unknown): BillHistoryEvent[] {
  const raw = body !== null && typeof body === 'object' ? (body as { events?: unknown }).events : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    if (e === null || typeof e !== 'object') return [];
    const { at, kind, label, actor, detail } = e as Record<string, unknown>;
    if (typeof at !== 'string' || typeof kind !== 'string' || typeof label !== 'string') return [];
    // A payment that was reversed reads as such, never as "bezahlt".
    const status = detail !== null && typeof detail === 'object' ? (detail as { paymentStatus?: unknown }).paymentStatus : undefined;
    const word = kind === 'paid' && status !== undefined && status !== 'posted' ? 'payment_reversed' : kind;
    return [{ at, kind: word, label, actor: typeof actor === 'string' ? actor : null }];
  });
}

export function BillHistory({ workspaceId, vendorBillId }: { workspaceId: string; vendorBillId: string }) {
  const t = useT();
  const client = useClient();
  const [events, setEvents] = useState<BillHistoryEvent[]>([]);

  useEffect(() => {
    let live = true;
    void client.call('get_vendor_bill_history', { workspaceId, vendorBillId }).then((response) => {
      if (live) setEvents(isErr(response.body) ? [] : parseHistory(response.body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, vendorBillId]);

  if (events.length === 0) return null;
  return (
    <section className="bill-history" aria-labelledby={`bill-history-${vendorBillId}`}>
      <h3 id={`bill-history-${vendorBillId}`} className="bill-history-title">
        {t('bills.history.title')}
      </h3>
      <ol className="bill-history-list">
        {events.map((event, index) => (
          <li key={`${event.at}:${event.kind}:${index}`} title={event.actor ?? undefined}>
            <span className="t-num">{formatDate(bookDayOf(event.at))}</span>
            <span>{KINDS.has(event.kind) ? t(`bills.history.kind.${event.kind}`) : event.label}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
