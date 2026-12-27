/**
 * US-A14.29 (D344): a customer payment that looks typed twice, in the Werkbank. The warning stands beside the confirm and holds
 * nothing; only where the company asks for a reason does the confirm wait for it, and the reason goes out with the post.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import Payments from './index';

import listPayments from './list-payments.fixture.json';
import getPayment from './get-payment.fixture.json';
import suggestMatches from './suggest-matches.fixture.json';
import previewPayment from './preview-payment.fixture.json';
import recordPayment from './record-payment.fixture.json';
// The engine's own words about such a payment, held to it by `test/payments/studio-duplicate-fixture.test.mjs`.
import engine from './duplicate-payment.fixture.json';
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

const EARLIER = [{ id: 'pay_9', date: '2026-07-16', amountMinor: 50000, currency: 'CHF', reference: null }];
const warning = (reasonRequired: boolean) => ({ code: 'payment_maybe_duplicate', days: 7, reasonRequired, count: 1, payments: EARLIER });
const PLAN = { ...previewPayment, error: null };

function canned(preview: Canned[string], record: (input: Record<string, unknown>) => RestResponse): Canned {
  return {
    list_payments: ok(listPayments),
    get_payment: ok(getPayment),
    suggest_payment_matches: ok(suggestMatches),
    preview_payment: preview,
    record_payment: record,
    list_accounts: ok(listAccounts),
    list_contacts: ok({ contacts: [{ id: 'contact_2', name: 'Beispiel GmbH' }] }),
    list_bank_accounts: ok(listBankAccounts),
    get_company_profile: ok(companyProfile),
  };
}

function renderAt(route: string, c: Canned) {
  const client = new TillClient(fakeTransport(c));
  return render(
    <MemoryRouter initialEntries={[route]}>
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
}

beforeEach(() => {
  installMemoryStorage();
});

const SENTENCE = /Vielleicht doppelt: Für diesen Kunden sind schon CHF 500\.00 gebucht, am 16\.07\.2026\./;

describe('a payment that looks typed twice', () => {
  it('warns beside the confirm, asks nothing and posts without a reason', async () => {
    const sent: Record<string, unknown>[] = [];
    renderAt('/payments/new?amount=500.00', canned(ok({ ...PLAN, warnings: [warning(false)] }), (input) => { sent.push(input); return ok(recordPayment); }));
    expect(await screen.findByText(SENTENCE)).toHaveAttribute('role', 'status');
    expect(screen.queryByLabelText('Warum beide stimmen')).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /buchen/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect('duplicateReason' in sent[0]).toBe(false);
  });

  it('with a reason asked for, the confirm waits for it and sends it', async () => {
    const sent: Record<string, unknown>[] = [];
    const asked = ok({ ...PLAN, error: { code: 'duplicate_reason_required', payments: EARLIER }, warnings: [warning(true)] });
    renderAt('/payments/new?amount=500.00', canned(asked, (input) => { sent.push(input); return ok(recordPayment); }));
    const field = await screen.findByLabelText('Warum beide stimmen');
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull();
    await userEvent.type(field, '  ');
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull();
    await userEvent.type(field, 'Zwei Raten');
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /buchen/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ duplicateReason: 'Zwei Raten', intent: 'post_payment' });
  });

  it('one booked meanwhile: nothing is posted, the new one is named, and the reason is given anew for both', async () => {
    const sent: Record<string, unknown>[] = [];
    let seen: { error: unknown; warnings: unknown } = engine.one;
    const c = canned(() => ok({ ...PLAN, ...seen }), (input) => {
      sent.push(input);
      if (sent.length > 1) return ok(recordPayment);
      seen = engine.two;
      return { status: 422, body: engine.changed };
    });
    renderAt('/payments/new?amount=500.00', c);
    const post = async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
      await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /buchen/i }));
    };
    await userEvent.type(await screen.findByLabelText('Warum beide stimmen'), 'Zwei Raten');
    await post();
    expect(await screen.findByText(/Seit deiner Begründung ist derselbe Betrag nochmals gebucht worden/)).toBeInTheDocument();
    expect(sent[0]).toMatchObject({ duplicateReason: 'Zwei Raten', duplicateReasonFor: engine.one.warnings[0].paymentIds });
    expect(await screen.findByText('Vielleicht doppelt: Für diesen Kunden sind schon CHF 500.00 gebucht, am 02.12.2026 (Schalter), 01.12.2026.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Warum beide stimmen')).toHaveValue(''));
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull();
    await userEvent.type(screen.getByLabelText('Warum beide stimmen'), 'Drei Raten');
    await post();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ duplicateReason: 'Drei Raten', duplicateReasonFor: engine.two.warnings[0].paymentIds });
  });

  it('without the right to read sales it says how many there are and that they are not shown', async () => {
    const sent: Record<string, unknown>[] = [];
    renderAt('/payments/new?amount=500.00', canned(ok({ ...PLAN, error: engine.one.error, ...engine.cut }), (input) => { sent.push(input); return ok(recordPayment); }));
    expect(await screen.findByText('Vielleicht doppelt: Dieser Betrag ist für diesen Kunden schon 2-mal gebucht. Deine Rolle zeigt dir diese Zahlungen nicht.')).toHaveAttribute('role', 'status');
    await userEvent.type(await screen.findByLabelText('Warum beide stimmen'), 'Drei Raten');
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlung buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /buchen/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].duplicateReasonFor).toEqual(engine.cut.warnings[0].paymentIds);
  });

  it('assigning a Guthaben names the parked payment to the preview, and shows neither', async () => {
    const asked = vi.fn((_input: Record<string, unknown>) => ok({ ...PLAN, ...engine.one }));
    renderAt('/payments/new?allocate=pay_1', canned(asked, () => ok(recordPayment)));
    await screen.findByRole('dialog');
    await waitFor(() => expect(screen.queryByText('Wird neu berechnet.')).toBeNull());
    expect(screen.queryByText(SENTENCE)).toBeNull();
    expect(screen.queryByLabelText('Warum beide stimmen')).toBeNull();
    expect(asked.mock.lastCall?.[0]).toMatchObject({ paymentId: getPayment.payment.id });
  });
});

describe('a Skonto above the share the company finds normal (US-A14.27)', () => {
  it('is named beside the confirm and holds nothing', async () => {
    const large = { code: 'skonto_above_check', targetKind: 'document', targetId: 'doc_1', number: 'R-2026-0007', currency: 'CHF', skontoMinor: 43047, totalMinor: 94047, shareBasisPoints: 4577, checkPercent: 5 };
    renderAt('/payments/new?amount=510.00', canned(ok({ ...PLAN, warnings: [large] }), () => ok(recordPayment)));
    expect(await screen.findByText('Hohes Skonto auf R-2026-0007: CHF 430.47 von CHF 940.47, das sind 45.77 %.')).toHaveAttribute('role', 'status');
    expect(await screen.findByRole('button', { name: 'Zahlung buchen' })).toBeEnabled();
  });
});
