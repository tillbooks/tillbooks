/**
 * The invoices of an opened customer on the phone (the owner's pick «In der Tabelle»): the number with its three dots,
 * below it the due day, what is paid, what is held back and what is open, each changed where it stands. The tick and the
 * amount of a payment stay the ones of the payment line (`open-items-2`).
 */
import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { formatDate, formatMoney, useT } from '../../../i18n';
import { documentHref } from '../../../lib/addresses';
import { StackedRows } from '../../../components/StackedRows';
import { useBackHere } from '../../../components/SurfaceHeader';
import type { OpenItem } from '../model';
import { useChanges } from './Changes';
import { DueCell, HeldCell, InvoiceMenu, PaidCell } from './cells';

export function PhoneInvoices({ invoices, changes, reminder, tick, part }: { invoices: readonly OpenItem[]; /** The page takes changes (no past cut-off). */ changes: boolean; /** What the invoice's reminder says, in full: a phone has no hover. */ reminder?: (item: OpenItem) => string | null; tick: (item: OpenItem) => ReactNode; part: (item: OpenItem) => ReactNode }) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const navigate = useNavigate();
  const inPlace = useChanges() !== null && changes;
  return (
    <StackedRows
      label={t('openItems.pay.invoices')}
      rows={invoices.map((i) => {
        const held = i.heldBackMinor ?? 0;
        return {
          key: i.documentId ?? '',
          before: tick(i),
          name: <Link className="oi-number" to={documentHref(i.documentId ?? '')} state={back}>{i.number}</Link>,
          ...(inPlace ? { end: <InvoiceMenu item={i} onOpenInvoice={() => navigate(documentHref(i.documentId ?? ''), { state: back })} /> } : {}),
          values: [
            { key: 'due', value: i.dueDate === null ? null : inPlace ? <DueCell item={i} /> : formatDate(i.dueDate) },
            { key: 'paid', word: t('openItems.pay.column.paid'), value: i.paidMinor === 0 ? null : inPlace ? <PaidCell item={i} full /> : formatMoney(i.paidMinor, i.currency) },
            { key: 'held', word: t('openItems.change.held.column'), value: held === 0 ? null : inPlace ? <HeldCell item={i} full /> : formatMoney(held, i.currency) },
            { key: 'reminder', value: reminder?.(i) },
            { key: 'open', strong: true, value: formatMoney(i.openMinor - i.creditedOpenMinor, i.currency) },
            { key: 'part', value: part(i) },
          ],
        };
      })}
    />
  );
}
