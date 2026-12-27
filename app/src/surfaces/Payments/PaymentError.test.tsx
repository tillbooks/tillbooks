/**
 * Critic R5-1 on the money path: a payment the engine SAVED WHOLE before a newer TILL moved the book on
 * (`schema_newer_than_runtime`, `partial`, `completed`) must never read "Die Zahlung konnte nicht
 * gebucht werden." beside a button that posts it again. The drawer's `PostConfirm` path passes
 * `onRetry={() => void post()}`, and after the update a hand re-entry would record a second payment.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import type { Err } from '../../lib/client';
import { PaymentError } from './PaymentError';

const NEWER = { ok: false as const, error: 'schema_newer_than_runtime', action: 'record_payment', bookGeneration: 8, buildGeneration: 7, path: '/x/book.db' };

function renderError(error: Err, onRetry?: () => void) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <PaymentError error={error} currency="CHF" {...(onRetry !== undefined ? { onRetry } : {})} />
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe('PaymentError, a book a newer TILL moved on (critic R5-1)', () => {
  it('a payment saved whole says it is saved, never "could not be posted", and offers no repeat', () => {
    cleanup();
    renderError({ ...NEWER, partial: true, completed: true }, vi.fn());
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Diese Aktion ist gespeichert.');
    expect(alert).toHaveTextContent('Wiederhole die Aktion nicht, sonst entsteht sie doppelt.');
    expect(alert).not.toHaveTextContent('Die Zahlung konnte nicht gebucht werden.');
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
  });

  it('a payment saved in part says so and keeps the retry; one refused before writing says nothing changed', () => {
    cleanup();
    const onRetry = vi.fn();
    const { unmount } = renderError({ ...NEWER, partial: true, completed: false }, onRetry);
    expect(screen.getByRole('alert')).toHaveTextContent('Bis dahin hatte dieses TILL einen Teil der Aktion gespeichert, den Rest nicht.');
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
    unmount();
    renderError({ ...NEWER, partial: false, completed: false }, onRetry);
    expect(screen.getByRole('alert')).toHaveTextContent('Die Datei wurde nicht verändert.');
  });

  it('keeps its own sentence and parameters for its own codes', () => {
    cleanup();
    renderError({ ok: false, error: 'period_locked', period: '2026-07' });
    expect(screen.getByRole('alert')).toHaveTextContent('2026-07');
  });

  it('the VAT of an invoice taken over: says what is missing and where to say it, and other causes keep their sentence', () => {
    cleanup();
    renderError({ ok: false, error: 'write_off_vat_needs_decision', number: 'ALT-1', why: ['vat_reported_needed'] });
    expect(screen.getByRole('alert')).toHaveTextContent('Die Rechnung ALT-1 ist übernommen, und TILL weiss nicht, wie ihre MWST vorher abgerechnet wurde.');
    cleanup();
    renderError({ ok: false, error: 'write_off_vat_needs_decision', number: 'ALT-1', why: ['vat_reported_differs'] });
    expect(screen.getByRole('alert')).toHaveTextContent('Für die Rechnung ALT-1 ist die MWST aus der Zeit vor TILL nicht klar');
    cleanup();
    for (const why of ['vat_reported_needed', 'vat_not_clear']) {
      renderError({ ok: false, error: 'write_off_vat_needs_decision', number: 'ALT-1', correction: 'skonto', why: [why] });
      expect(screen.getByRole('alert')).toHaveTextContent('den Rest in derselben Buchung ohne MWST ausbuchen');
      cleanup();
    }
    renderError({ ok: false, error: 'write_off_vat_needs_decision', number: 'R-1', why: ['regime_changed'] });
    expect(screen.getByRole('alert')).toHaveTextContent('TILL kann die MWST dieser Ausbuchung auf R-1 nicht selbst korrigieren.');
  });

  it('an open amount that moved is said in words, with its figure', () => {
    cleanup();
    renderError({ ok: false, error: 'open_amount_changed', documents: [{ documentId: 'd', number: 'R-1', seenOpenMinor: 100000, openMinor: 60000 }] });
    expect(screen.getByRole('alert')).toHaveTextContent('Nichts gebucht: der offene Betrag ist inzwischen ein anderer (R-1 CHF 600.00).');
    cleanup();
    renderError({ ok: false, error: 'open_amount_changed', targetId: 'd', paidMinor: 1 });
    expect(screen.getByRole('alert')).toHaveTextContent('Nichts gebucht: der offene Betrag ist inzwischen ein anderer.');
  });

  it('A39 (critic M3): an owned_by refusal names the bank line and links to it, never "could not be posted"', () => {
    cleanup();
    renderError({ ok: false, error: 'owned_by', verb: 'reopen_bank_line', bankTxnId: 'btxn_7', entryId: 'entry_3' });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Diese Zahlung gehört zu einer Bankzeile.');
    // Re-critic L1: a matched or run payment is NOT reversed by taking the line back; the sentence says so.
    expect(alert).toHaveTextContent('eine dort nur abgeglichene stornierst du danach hier');
    expect(alert).not.toHaveTextContent('Die Zahlung konnte nicht gebucht werden.');
    expect(screen.getByRole('link', { name: 'Bankzeile zeigen' })).toHaveAttribute('href', '/bank?tab=booked&line=btxn_7');
  });

  it('A49 US-A49.6: a bill of the payment in a live run says so and leads to the runs', () => {
    cleanup();
    renderError({ ok: false, error: 'in_payment_run', paymentId: 'pay_1', vendorBillId: 'vb_1', batchId: 'pb_1' });
    expect(screen.getByRole('alert')).toHaveTextContent('Eine Rechnung dieser Zahlung liegt in einem Zahlungslauf. Nimm sie zuerst heraus oder verwirf den Lauf');
    expect(screen.getByRole('link', { name: 'Zum Zahlungslauf' })).toHaveAttribute('href', '/creditor-payments');
  });
});
