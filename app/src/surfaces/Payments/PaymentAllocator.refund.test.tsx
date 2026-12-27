/**
 * US-A14.25: a refund beyond what the customer has with you. The form shows the engine's box, the last press always asks,
 * and the figure the person read goes along. The figures are the known case: 1'081.00 credited, 600.00 received.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import Payments from './index';
import { setConfirmPostSuppressed } from './confirm-preference';

import listPayments from './list-payments.fixture.json';
import getPayment from './get-payment.fixture.json';
import suggestMatches from './suggest-matches.fixture.json';
import previewPayment from './preview-payment.fixture.json';
import recordPayment from './record-payment.fixture.json';
import listAccounts from './list-accounts.fixture.json';
// Pinned to the live engine by `test/banking/studio-bank-accounts-fixture.test.mjs`; both of its
// Bankkonten book on acc_2, which is what the Werkbank's Konto defaults to (D152).
import listBankAccounts from '../BankAccounts/list-bank-accounts.fixture.json';
// The books' base currency, which the Konto default needs (critic F2): the Setup recording, pinned to the
// live engine by `test/setup/profile-fixture.test.mjs`.
import companyProfile from '../Setup/company-profile.fixture.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const OVER = {
  code: 'refund_over_credit', customerId: 'contact_2', currency: 'CHF', refundMinor: 108_100, creditMinor: 60_000, overMinor: 48_100, heldMinor: 60_000, missingMinor: 48_100,
  figures: { billedMinor: 108_100, creditedMinor: 108_100, receivedMinor: 60_000, deductedMinor: 0, refundedMinor: 0, stillOpenMinor: 0 },
  dueInvoices: [], laterInvoices: [],
  likely: [{ kind: 'open_bank_line', bankTxnId: 'btxn_1', date: '2026-07-18', name: 'Atelier Lindental AG', amountMinor: 48_100 }],
};
const preview = (over: Record<string, unknown> = {}) => ({ ...previewPayment, direction: 'outgoing', amountMinor: 108_100, warnings: [OVER], ...over });

function renderAt(previewed: unknown, record: (input: Record<string, unknown>) => RestResponse = () => ok(recordPayment)) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const canned: Canned = {
    list_payments: ok(listPayments), get_payment: ok(getPayment), suggest_payment_matches: ok(suggestMatches),
    preview_payment: typeof previewed === 'function' ? (previewed as () => RestResponse) : ok(previewed as Record<string, unknown>), record_payment: record, list_accounts: ok(listAccounts),
    list_contacts: ok({ contacts: [{ id: 'contact_2', name: 'Beispiel GmbH' }] }), list_bank_accounts: ok(listBankAccounts), get_company_profile: ok(companyProfile),
  };
  const send = fakeTransport(canned);
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    return send(action, input);
  });
  render(
    <MemoryRouter initialEntries={['/payments/new?direction=outgoing&counterparty=contact_2&amount=1081.00&bankAccount=acc_2']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={client}>
            <Routes>
              <Route path="/payments/*" element={<Payments />} />
            </Routes>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return calls;
}

const sent = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => c.action === 'record_payment').map((c) => c.input);

beforeEach(() => {
  installMemoryStorage();
});

describe('a refund beyond the credit (US-A14.25)', () => {
  it('shows the figures and the door before the press, asks, and sends the credit that was read', async () => {
    const calls = renderAt(preview());
    const box = await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    expect(within(box).getByRole('img', { name: "Guthaben CHF 600.00, diese Zahlung CHF 1'081.00" })).toBeInTheDocument();
    expect(within(box).getByRole('link', { name: /Eingang nicht zugeordnet.*Atelier Lindental AG.*CHF 481\.00/ })).toHaveAttribute('href', '/bank?line=btxn_1');
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(sent(calls)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem auszahlen' }));
    await waitFor(() => expect(sent(calls)).toHaveLength(1));
    expect(sent(calls)[0]).toMatchObject({ expectedRefundOver: [{ currency: 'CHF', overMinor: 48_100 }] });
    expect(sent(calls)[0]).not.toHaveProperty('refundReason');
  });

  it('asks for the reason when the book wants one, and sends it trimmed', async () => {
    const calls = renderAt(preview({ refundReasonNeeded: true }));
    await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    const dialog = await screen.findByRole('alertdialog');
    const anyway = within(dialog).getByRole('button', { name: 'Trotzdem auszahlen' });
    expect(anyway).toBeDisabled();
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Grund' }), '  Kulanz vereinbart ');
    await userEvent.click(anyway);
    await waitFor(() => expect(sent(calls)).toHaveLength(1));
    expect(sent(calls)[0]).toMatchObject({ refundReason: 'Kulanz vereinbart', expectedRefundOver: [{ currency: 'CHF', overMinor: 48_100 }] });
  });

  it('takes only what is there: the amount becomes the credit and nothing is booked', async () => {
    const calls = renderAt(preview());
    const box = await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(within(box).getByRole('button', { name: 'CHF 600.00 auszahlen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'preview_payment').at(-1)?.input).toMatchObject({ amountMinor: 60_000 }));
    expect(sent(calls)).toHaveLength(0);
  });

  it('a credit that moved is said in words, and the figures are read again', async () => {
    const calls = renderAt(preview(), () => ({ status: 409, body: { ok: false, error: 'refund_credit_moved' } }));
    await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    const before = calls.filter((c) => c.action === 'preview_payment').length;
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Trotzdem auszahlen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'preview_payment').length).toBeGreaterThan(before));
    expect(screen.queryByText('refund_credit_moved')).toBeNull();
  });

  it('a covered refund says so to the engine too; when the credit is gone by then, the box appears and nothing was booked', async () => {
    let gone = false;
    const calls = renderAt(
      () => ok(preview(gone ? { refundReasonNeeded: true } : { warnings: [] })),
      () => {
        gone = true;
        return { status: 409, body: { ok: false, error: 'refund_credit_moved' } };
      },
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    expect(screen.queryByRole('alert', { name: /zu viel/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zahlung buchen' }));
    await waitFor(() => expect(sent(calls)).toHaveLength(1));
    expect(sent(calls)[0]).toMatchObject({ expectedRefundOver: [] });
    expect(await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' })).toBeInTheDocument();
  });

  it('«Erneut versuchen» is the button pressed again: it asks, and it always says what was seen', async () => {
    let gone = false;
    const calls = renderAt(
      () => ok(preview(gone ? {} : { warnings: [] })),
      () => {
        gone = true;
        return { status: 409, body: { ok: false, error: 'refund_credit_moved' } };
      },
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zahlung buchen' }));
    await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    expect(sent(calls)).toHaveLength(1);
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Trotzdem auszahlen' }));
    await waitFor(() => expect(sent(calls)).toHaveLength(2));
    expect(sent(calls)[1]).toMatchObject({ expectedRefundOver: [{ currency: 'CHF', overMinor: 48_100 }] });
  });

  it('a second try after the store was locked still says what was seen, so the engine can refuse it', async () => {
    const calls = renderAt(preview({ warnings: [] }), () => ({ status: 503, body: { ok: false, error: 'store_busy' } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Zahlung buchen' }));
    await waitFor(() => expect(sent(calls)).toHaveLength(2));
    for (const call of sent(calls)) expect(call).toMatchObject({ expectedRefundOver: [] });
  });

  it('needs_reason reads the figures again, so the next press has the field', async () => {
    let asked = false;
    renderAt(
      () => ok(preview(asked ? { refundReasonNeeded: true } : {})),
      () => {
        asked = true;
        return { status: 422, body: { ok: false, error: 'needs_reason', reason: 'refund_over_credit' } };
      },
    );
    await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    const first = await screen.findByRole('alertdialog');
    expect(within(first).queryByRole('textbox', { name: 'Grund' })).toBeNull();
    await userEvent.click(within(first).getByRole('button', { name: 'Trotzdem auszahlen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung buchen' }));
    expect(within(await screen.findByRole('alertdialog')).getByRole('textbox', { name: 'Grund' })).toBeInTheDocument();
  });

  it('still asks, with the box inside, when the person switched the question off', async () => {
    setConfirmPostSuppressed('ws_test', true);
    const calls = renderAt(preview());
    await screen.findByRole('alert', { name: 'CHF 481.00 zu viel' });
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('img', { name: "Guthaben CHF 600.00, diese Zahlung CHF 1'081.00" })).toBeInTheDocument();
    expect(sent(calls)).toHaveLength(0);
  });

  it('with the question off, a covered refund goes out at once and still says what was seen', async () => {
    setConfirmPostSuppressed('ws_test', true);
    const calls = renderAt(preview({ warnings: [] }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Zahlung buchen' }));
    await waitFor(() => expect(sent(calls)).toHaveLength(1));
    expect(sent(calls)[0]).toMatchObject({ expectedRefundOver: [] });
  });

  it('offers no «… auszahlen» when nothing is there, or when two currencies are too much', async () => {
    for (const warnings of [[{ ...OVER, creditMinor: 0, overMinor: 108_100 }], [OVER, { ...OVER, currency: 'EUR' }]]) {
      renderAt(preview({ warnings }));
      expect((await screen.findAllByRole('alert', { name: /zu viel/ })).length).toBe(warnings.length);
      expect(screen.queryByRole('button', { name: /CHF .* auszahlen/ })).toBeNull();
      cleanup();
    }
  });
});
