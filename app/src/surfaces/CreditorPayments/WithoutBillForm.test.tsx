/** D342 point 6 (bills-nobill): the form behind «Zahlung ohne Rechnung» on the payment run page. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import accountsFixture from '../Accounts/list-accounts.fixture.json';
import { WithoutBillForm, referenceFields } from './WithoutBillForm';

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
/** Of the recorded chart: the bank account of the company, Kreditoren, a debt, an asset and an income account. */
const ACCOUNTS = accountsFixture.accounts.filter((a) => ['1020', '1300', '2000', '2270', '3200'].includes(a.number));
const idOf = (number: string): string => ACCOUNTS.find((a) => a.number === number)!.id;

function show(record: (input: Record<string, unknown>) => RestResponse = () => ok({ vendorBillId: 'vbill_9' }), own: Record<string, RestResponse> = {}) {
  const writes: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    if (action === 'list_contacts') return ok({ contacts: [{ id: 'c1', name: 'Steueramt Lindental', partyRole: 'vendor' }] });
    if (action === 'list_accounts') return ok({ accounts: ACCOUNTS });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [{ id: 'b1', ledgerAccountId: idOf('1020'), currency: 'CHF' }] });
    if (action === 'vat_codes') return ok({ taxCodes: [] });
    if (action === 'get_company_profile') return ok({ profile: { baseCurrency: 'CHF' } });
    const asked = own[action === 'settings_get' ? String((input as { key?: string }).key) : action];
    if (asked !== undefined) return asked;
    if (!['record_expense', 'create_vendor_bill'].includes(action)) return ok({});
    writes.push({ action, input: input as Record<string, unknown> });
    return action === 'record_expense' ? record(input as Record<string, unknown>) : ok({ vendorBillId: 'vbill_9' });
  };
  const onSaved = vi.fn();
  render(
    <MemoryRouter>
      <I18nProvider>
        <TillClientProvider client={new TillClient(transport)}>
          <WithoutBillForm workspaceId="ws_test" onClose={() => undefined} onSaved={onSaved} />
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { writes, onSaved };
}

async function fill() {
  await userEvent.click(screen.getByRole('combobox', { name: 'Empfänger' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Steueramt Lindental' }));
  await userEvent.type(screen.getByRole('textbox', { name: 'Zweck' }), 'Gewinnsteuer 2025');
  await userEvent.type(screen.getByRole('combobox', { name: 'Gegenkonto' }), '2270{Enter}');
  await userEvent.type(screen.getByRole('textbox', { name: 'Betrag' }), "4'200.00");
}

describe('WithoutBillForm', () => {
  it('offers debts and deposits, never the company money, Kreditoren or income, and books what was typed', async () => {
    const { writes, onSaved } = show();
    const account = await screen.findByRole('combobox', { name: 'Gegenkonto' });
    await userEvent.click(account);
    await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toHaveLength(2));
    await userEvent.keyboard('{Escape}');
    const book = screen.getByRole('button', { name: 'Zur Zahlung buchen' });
    expect(book).toBeDisabled();
    await fill();
    await userEvent.click(book);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: 'record_expense',
      input: { vendorId: 'c1', withoutBill: true, title: 'Gewinnsteuer 2025', amountMinor: 420000, expenseAccountId: idOf('2270'), paymentReferenceKind: 'none', paymentMessage: 'Gewinnsteuer 2025' },
    });
    expect(writes[0]?.input).not.toHaveProperty('taxCode');
  });

  it('above the approval limit it is kept as a draft for a second person', async () => {
    const { writes, onSaved } = show(() => ({ status: 409, body: { ok: false, error: 'needs_approval' } }));
    await screen.findByRole('combobox', { name: 'Gegenkonto' });
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Zur Zahlung buchen' }));
    expect(await screen.findByText('Der Betrag braucht die Freigabe einer zweiten Person.')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Als Entwurf ablegen' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writes.map((w) => w.action)).toEqual(['record_expense', 'create_vendor_bill']);
  });

  it('asks for a compulsory own field of a bill below the purpose, and sends it', async () => {
    const field = { fieldDefId: 'cf_1', entityKind: 'vendor_bill', key: 'halle', labelI18n: { 'de-CH': 'Halle', en: 'Hall' }, type: 'text', required: true, archived: false, draft: false, options: null, defaultValue: null, sort: 0 };
    const { writes, onSaved } = show(undefined, {
      list_field_defs: ok({ fieldDefs: [field] }),
      'customization.required_missing': ok({ setting: { key: 'customization.required_missing', value: 'stop' } }),
    });
    const hall = await screen.findByRole('textbox', { name: /Halle/ });
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Zur Zahlung buchen' }));
    await waitFor(() => expect(hall).toHaveFocus());
    expect(writes).toHaveLength(0);
    await userEvent.type(hall, 'Nord');
    await userEvent.click(screen.getByRole('button', { name: 'Zur Zahlung buchen' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writes[0]?.input).toMatchObject({ customFields: { halle: 'Nord' } });
  });

  it('reads an RF and a QR reference by their form, anything else is a text for the payee', () => {
    expect(referenceFields('RF18 5390 0754 7034', 'x')).toEqual({ paymentReferenceKind: 'scor', paymentReference: 'RF18539007547034' });
    expect(referenceFields('21 00000 00003 13947 14300 09017', 'x')).toEqual({ paymentReferenceKind: 'qrr', paymentReference: '210000000003139471430009017' });
    expect(referenceFields('Dossier 7', 'x')).toEqual({ paymentReferenceKind: 'none', paymentMessage: 'Dossier 7' });
    expect(referenceFields(' ', ' Kaution ')).toEqual({ paymentReferenceKind: 'none', paymentMessage: 'Kaution' });
  });
});
