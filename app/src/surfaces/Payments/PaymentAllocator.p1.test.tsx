/**
 * D233 slice P1 in the Werkbank: "Bankspesen" on an invoice row sends `feeMinor` (US-A14.13), and "Rest
 * verteilen" fills the rows from the engine's `distribution` (US-A14.14). The preview fires on every keystroke
 * with the built `allocations`, so the `preview_payment` body is where the wire shape is asserted. SYNTHETIC.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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
import previewPayment from './preview-payment.fixture.json';
import listAccounts from './list-accounts.fixture.json';
import listBankAccounts from '../BankAccounts/list-bank-accounts.fixture.json';
import companyProfile from '../Setup/company-profile.fixture.json';

type Handler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | Handler>;

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const candidate = (id: string, number: string, openMinor: number, dueDate: string) => ({
  targetKind: 'document',
  targetId: id,
  number,
  contactId: 'contact_2',
  contactName: 'Feldmann Kunde AG',
  currency: 'CHF',
  dueDate,
  daysOverdue: 10,
  grossMinor: openMinor,
  paidMinor: 0,
  openMinor,
  status: 'issued',
  reference: null,
  kind: 'amount_tolerance',
  reason: 'amount_tolerance',
  deltaMinor: 0,
  prefillMinor: 0,
  settled: false,
  disabledReason: null,
});

const MATCHES = {
  reference: { kind: 'none', value: null },
  openItemCount: 2,
  referenceMatchCount: 0,
  writeOffThresholdMinor: 100,
  candidates: [candidate('doc_old', 'RE-2026-001', 108100, '2026-06-01'), candidate('doc_new', 'RE-2026-002', 108100, '2026-07-01')],
  distribution: [
    { targetKind: 'document', targetId: 'doc_old', amountMinor: 108100 },
    { targetKind: 'document', targetId: 'doc_new', amountMinor: 41900 },
  ],
  distributionRestMinor: 0,
};

beforeEach(() => {
  installMemoryStorage();
});

function mount(onPreview: Handler, amount = '1500.00', extra: Canned = {}, query = '') {
  const canned: Canned = {
    list_payments: ok(listPayments),
    get_payment: ok(getPayment),
    suggest_payment_matches: ok(MATCHES),
    preview_payment: onPreview,
    list_accounts: ok(listAccounts),
    list_contacts: ok({ contacts: [{ id: 'contact_2', name: 'Feldmann Kunde AG' }] }),
    list_bank_accounts: ok(listBankAccounts),
    get_company_profile: ok(companyProfile),
    settings_get: ok({ setting: { key: 'bank.anzahlung_vat', value: false } }),
    ...extra,
  };
  const transport: Transport = async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
  return render(
    <MemoryRouter initialEntries={[`/payments/new?amount=${amount}${query}`]}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <Routes>
              <Route path="/payments/*" element={<Payments />} />
            </Routes>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

const allocationsOf = (body: Record<string, unknown>) => (body.allocations as Array<Record<string, unknown>> | undefined) ?? [];

describe('P1 in the Werkbank', () => {
  it('"Rest verteilen" fills the rows with the engine distribution, oldest due first', async () => {
    const seen: Array<Record<string, unknown>> = [];
    mount((input) => {
      seen.push(input);
      return ok({ ...previewPayment, remainderMinor: 150000, onAccountMinor: 150000 });
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rest verteilen' }));
    await waitFor(() => {
      const last = seen.at(-1)!;
      expect(allocationsOf(last)).toEqual([
        { documentId: 'doc_old', amountMinor: 108100 },
        { documentId: 'doc_new', amountMinor: 41900 },
      ]);
    });
  });

  it('"Bankspesen" on an allocated invoice row sends feeMinor', async () => {
    const seen: Array<Record<string, unknown>> = [];
    mount((input) => {
      seen.push(input);
      return ok(previewPayment);
    }, '1075.00');
    const fields = await screen.findAllByLabelText('Zuweisen');
    await userEvent.type(fields[0]!, '1075.00');
    await userEvent.click(await screen.findByRole('button', { name: '+ Bankspesen' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Bankspesen' }), '6.00');
    await waitFor(() => {
      expect(seen.some((b) => allocationsOf(b).some((a) => a.documentId === 'doc_old' && a.amountMinor === 107500 && a.feeMinor === 600))).toBe(true);
    });
  });

  describe('D342: our own bank\'s charge beside a supplier bill', () => {
    const bill = { ...candidate('bill_1', 'RE-77', 108100, '2026-07-01'), targetKind: 'vendor_bill' };
    const open = (value: string, seen: Array<Record<string, unknown>>) =>
      mount(
        (input) => {
          seen.push(input);
          const charge = allocationsOf(input)[0]?.bankChargeMinor;
          if (charge === undefined) return ok({ ...previewPayment, direction: 'outgoing' });
          const row = previewPayment.rows[0]!;
          const leg = previewPayment.legs[0]!;
          return ok({ ...previewPayment, direction: 'outgoing', rows: [{ ...row, bankChargeMinor: charge }], legs: [leg, leg, leg] });
        },
        '1086.00',
        {
          suggest_payment_matches: ok({ ...MATCHES, openItemCount: 1, candidates: [bill], distribution: [] }),
          settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payments.supplier_bank_charge' ? value : false } }),
        },
        `&direction=outgoing&bankAccount=${listAccounts.accounts.find((a) => a.number === '1020')!.id}`,
      );

    it('books with the payment when the setting says so', async () => {
      const seen: Array<Record<string, unknown>> = [];
      open('book', seen);
      const [field] = await screen.findAllByLabelText('Zuweisen');
      await userEvent.type(field!, '1081.00');
      await userEvent.click(await screen.findByRole('button', { name: '+ Bankspesen' }));
      await userEvent.type(await screen.findByRole('textbox', { name: 'Bankspesen' }), '5.00');
      await waitFor(() => expect(allocationsOf(seen.at(-1)!)).toEqual([{ documentId: 'bill_1', targetKind: 'vendor_bill', amountMinor: 108100, bankChargeMinor: 500 }]));
      // The charge is a leg of its own: the preview shows the whole booking, not its first two legs.
      await waitFor(() => expect(document.querySelectorAll('.pay-legs tr')).toHaveLength(3));
      expect(screen.queryByRole('button', { name: /Buchung anzeigen/ })).toBeNull();
    });

    it('is not offered while the setting is off', async () => {
      open('off', []);
      const [field] = await screen.findAllByLabelText('Zuweisen');
      await userEvent.type(field!, '1081.00');
      expect(await screen.findByRole('button', { name: '+ Skonto' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '+ Bankspesen' })).toBeNull();
    });
  });
});
