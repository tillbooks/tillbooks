/** US-A14.25: what the box says. The engine's figures are given; no sum here but the row of other due invoices. */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { RefundOver, RefundOverMark, refundOversOf, type RefundOverCredit } from './RefundOver';

const invoice = (documentId: string, openMinor: number, credited = false, dueDate: string | null = '2026-12-20') => ({ documentId, number: `RE-${documentId}`, dueDate, openMinor, credited });
const OVER: RefundOverCredit = {
  code: 'refund_over_credit', customerId: 'c1', currency: 'CHF', refundMinor: 30_000, creditMinor: 0, overMinor: 30_000, heldMinor: 0, missingMinor: 0,
  figures: { billedMinor: 100_000, creditedMinor: 30_000, receivedMinor: 0, deductedMinor: 0, refundedMinor: 0, stillOpenMinor: 70_000 },
  dueInvoices: [invoice('1', 70_000, true)], laterInvoices: [], likely: [],
};
const show = (over: Partial<RefundOverCredit>) =>
  render(
    <MemoryRouter>
      <I18nProvider>
        <RefundOver over={{ ...OVER, ...over }} />
      </I18nProvider>
    </MemoryRouter>,
  );

describe('RefundOver (US-A14.25)', () => {
  it('the credited invoice is «Noch offen» and never also another invoice', () => {
    show({});
    expect(screen.getByText('Noch offen')).toBeInTheDocument();
    expect(screen.queryByText('Andere fällige Rechnungen')).toBeNull();
    expect(screen.getByRole('link', { name: /Rechnung RE-1 fällig.*CHF 700\.00/ })).toHaveAttribute('href', '/documents/1');
  });

  it('other due invoices are one figure without the credited one', () => {
    show({ dueInvoices: [invoice('1', 70_000, true), invoice('2', 10_000), invoice('3', 5_000, false, null)] });
    expect(screen.getByText('Andere fällige Rechnungen').nextSibling).toHaveTextContent('CHF 150.00');
  });

  it('an invoice due later is named with its day and is in no figure', () => {
    show({ dueInvoices: [], laterInvoices: [invoice('4', 20_000, false, '2027-01-15')] });
    expect(screen.getByRole('link', { name: /Rechnung RE-4.*fällig am 15\.01\.2027.*CHF 200\.00/ })).toBeInTheDocument();
    expect(screen.queryByText('Andere fällige Rechnungen')).toBeNull();
  });

  it('for somebody who may not read sales it says how much is too much, and no figure as zero', () => {
    const [over] = refundOversOf([{ code: 'refund_over_credit', customerId: 'c1', currency: 'CHF', refundMinor: 30_000, creditMinor: 10_000, overMinor: 20_000, withheld: 'read_sales' }]);
    show(over!);
    expect(screen.getByText('CHF 200.00 zu viel')).toBeInTheDocument();
    for (const word of ['Verrechnet', 'Erhalten', 'Keine passende Zahlung gefunden']) expect(screen.queryByText(word)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('the mark says «nicht erhalten» only when that is the whole reason', () => {
    const mark = (over: Partial<RefundOverCredit>) => {
      const { unmount } = render(
        <I18nProvider>
          <RefundOverMark over={{ ...OVER, dueInvoices: [], ...over }} open={false} onToggle={() => undefined} />
        </I18nProvider>,
      );
      const name = screen.getByRole('button').textContent;
      unmount();
      return name;
    };
    expect(mark({ missingMinor: 30_000 })).toBe('CHF 300.00 nicht erhalten');
    expect(mark({ missingMinor: 10_000 })).toBe('CHF 300.00 zu viel');
    expect(mark({ missingMinor: 30_000, dueInvoices: [invoice('2', 10_000)] })).toBe('CHF 300.00 zu viel');
  });
});
