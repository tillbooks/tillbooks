/**
 * D249 (D233 P0) in the Werkbank: when TILL cannot correct a write-off's VAT by itself, the allocator offers both
 * ways out beside the blocker and sends the chosen one with its reason. The harness is the P1 one
 * (`PaymentAllocator.p1.test.tsx`): the preview fires on every keystroke, so its body is where the wire shape is
 * asserted. SYNTHETIC.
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

function mount(onPreview: Handler, amount = '1500.00') {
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
  };
  const transport: Transport = async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
  return render(
    <MemoryRouter initialEntries={[`/payments/new?amount=${amount}`]}>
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

describe('D249: the write-off VAT override in the Werkbank', () => {
  it('beside write_off_vat_needs_decision it offers "Ohne MWST-Korrektur buchen" and sends it with the reason', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const baseRow = (previewPayment as { rows: Array<Record<string, unknown>> }).rows[0]!;
    mount((input) => {
      seen.push(input);
      const writingOff = allocationsOf(input).some((a) => (a.writeOffMinor as number | undefined) !== undefined);
      const overridden = allocationsOf(input).some((a) => a.writeOffVat === 'none');
      return ok({
        ...previewPayment,
        rows: [{ ...baseRow, targetId: 'doc_old', number: 'RE-2026-001', writeOffOfferedMinor: writingOff ? 0 : 100, resultingOpenMinor: writingOff ? 0 : 100 }],
        error:
          writingOff && !overridden
            ? { code: 'write_off_vat_needs_decision', documentId: 'doc_old', number: 'RE-2026-001', why: ['archived_tax_code'] }
            : null,
      });
    }, '1080.00');
    const fields = await screen.findAllByLabelText('Zuweisen');
    await userEvent.type(fields[0]!, '1080.00');
    await userEvent.click(await screen.findByRole('button', { name: 'Differenz ausbuchen' }));
    const choose = await screen.findByRole('combobox', { name: 'MWST der Ausbuchung' });
    await userEvent.type(await screen.findByRole('textbox', { name: 'Grund' }), 'im ePortal korrigiert');
    await userEvent.click(choose);
    await userEvent.click(await screen.findByRole('option', { name: 'Ohne MWST-Korrektur buchen' }));
    await waitFor(() => {
      expect(
        seen.some((b) =>
          allocationsOf(b).some((a) => a.documentId === 'doc_old' && a.writeOffMinor === 100 && a.writeOffVat === 'none' && a.writeOffReason === 'im ePortal korrigiert'),
        ),
      ).toBe(true);
    });
  });
});
