/**
 * Area 07, the bill editor rows (K2): kr-head-currency, kr-head-preview-ccy, kr-list-errors and
 * kr-list-void, each asserted on the VALUES the drawer sends and shows.
 *
 * The preview figures are the live `vat_preview` recording beside this file (1'000.00 / 81.00 /
 * 1'081.00); the base equivalent is the engine's own `convertMinor` of that gross at the rate in the
 * field, so 1'081.00 EUR at 0.95 reads CHF 1'026.95 (108100 x 0.95 = 102695 Rappen). Every vendor
 * here is invented for the test.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { useT } from '../../i18n';
import { billErrorMessage } from './BillEditor';
import { PrefsProvider } from '../../lib/prefs';
import { seededPrefs } from '../Items/testPrefs';
import Bills from './index';

import listFixture from './list-vendor-bills.fixture.json';
import previewFixture from './vat-preview.fixture.json';
import accountsFixture from '../Accounts/list-accounts.fixture.json';

type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (body: { error: string } & Record<string, unknown>, status = 422): RestResponse => ({
  status,
  body: { ...body, ok: false },
});

const CONTACTS = ok({
  contacts: [
    { id: 'v-chf', name: 'Bergholz Schreinerei AG', partyRole: 'vendor', defaultCurrency: 'CHF' },
    { id: 'v-eur', name: 'Lindenwerk GmbH', partyRole: 'vendor', defaultCurrency: 'EUR' },
  ],
});

const BASE: Record<string, Handler> = {
  list_vendor_bills: ok(listFixture),
  list_saved_views: ok({ savedViews: [] }),
  list_contacts: CONTACTS,
  list_accounts: ok(accountsFixture),
  vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', label: 'Vorsteuer Material' }] }),
  list_cost_centers: ok({ costCenters: [] }),
  project_list: ok({ projects: [] }),
  list_bank_accounts: ok({ bankAccounts: [] }),
  get_company_profile: ok({ profile: { defaultPaymentTermsDays: null, baseCurrency: 'CHF' } }),
  vat_preview: ok(previewFixture),
  get_exchange_rate: (input) =>
    input.currency === 'EUR'
      ? ok({ currency: 'EUR', baseCurrency: 'CHF', rate: '0.95', rateAsOf: '2026-06-30', date: input.date })
      : reject({ error: 'needs_fx_rate', currency: input.currency, baseCurrency: 'CHF', date: input.date }),
  settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'never' } }),
};

function renderBills(canned: Record<string, Handler>, route = '/bills') {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
  render(
    <MemoryRouter initialEntries={[route]}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <PrefsProvider store={seededPrefs({ 'payables.page_layout': 'list', 'payables.row_open': 'panel', 'payables.aging': 'show' })}>
              <Bills />
            </PrefsProvider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return calls;
}

async function openCapture(canned: Record<string, Handler>) {
  const calls = renderBills(canned);
  await userEvent.click(await screen.findByRole('button', { name: 'Rechnung erfassen' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.querySelector('[aria-busy="true"]')).toBeNull());
  await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
  return { calls, dialog };
}

async function pick(dialog: HTMLElement, label: string, option: string) {
  await userEvent.click(within(dialog).getByLabelText(label));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

/** Vendor, amount and account: the three things every capture below shares. */
async function fillBill(dialog: HTMLElement, vendor: string) {
  await pick(dialog, 'Lieferant', vendor);
  await userEvent.type(dialog.querySelector('#bill-amount') as HTMLElement, '1081');
  await pick(dialog, 'Aufwand- oder Aktivkonto', '6500 Verwaltungs- und Bürokosten');
}

const writesOf = (calls: Call[], action: string) => calls.filter((c) => c.action === action).map((c) => c.input);

describe('kr-head-currency: the editor captures a currency and a rate', () => {
  it('a EUR vendor starts the bill in EUR with the rate on file, and Buchen sends currency (the untouched rate stays the engine’s)', async () => {
    const { calls, dialog } = await openCapture({ ...BASE, record_expense: ok({ vendorBillId: 'vb_new' }) });
    await fillBill(dialog, 'Lindenwerk GmbH');
    const currency = within(dialog).getByLabelText('Währung');
    expect(currency).toHaveTextContent('EUR');
    const rate = dialog.querySelector('#bill-fx-rate') as HTMLInputElement;
    await waitFor(() => expect(rate).toHaveValue('0.95'));
    // The rate was asked of the engine for THIS currency and THIS bill date.
    const asked = writesOf(calls, 'get_exchange_rate').at(-1);
    expect(asked).toMatchObject({ workspaceId: 'ws_test', currency: 'EUR' });
    expect(typeof asked?.date).toBe('string');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'record_expense')).toHaveLength(1));
    const sent = writesOf(calls, 'record_expense')[0] ?? {};
    expect(sent.currency).toBe('EUR');
    expect(sent).not.toHaveProperty('fxRate');
    expect(sent.amountMinor).toBe(108100);
  });

  it('a typed rate is sent as fxRate, verbatim', async () => {
    const { calls, dialog } = await openCapture({ ...BASE, create_vendor_bill: ok({ vendorBillId: 'vb_new' }) });
    await fillBill(dialog, 'Lindenwerk GmbH');
    const rate = dialog.querySelector('#bill-fx-rate') as HTMLInputElement;
    await waitFor(() => expect(rate).toHaveValue('0.95'));
    await userEvent.clear(rate);
    await userEvent.type(rate, '0.9412');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als Entwurf speichern' }));
    await waitFor(() => expect(writesOf(calls, 'create_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'create_vendor_bill')[0]).toMatchObject({ currency: 'EUR', fxRate: '0.9412' });
  });

  it('a CHF-only book sees no currency group at all (US-A17.9 Empty), and sends no currency', async () => {
    const { calls, dialog } = await openCapture({
      ...BASE,
      list_contacts: ok({ contacts: [{ id: 'v-chf', name: 'Bergholz Schreinerei AG', partyRole: 'vendor', defaultCurrency: 'CHF' }] }),
      list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Hauptkonto', currency: 'CHF', archived: false }] }),
      record_expense: ok({ vendorBillId: 'vb_new' }),
    });
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    expect(within(dialog).queryByLabelText('Währung')).not.toBeInTheDocument();
    expect(dialog.querySelector('#bill-fx-rate')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'record_expense')).toHaveLength(1));
    const sent = writesOf(calls, 'record_expense')[0] ?? {};
    expect(sent).not.toHaveProperty('currency');
    expect(sent).not.toHaveProperty('fxRate');
  });

  it('a book with a EUR bank account offers the currency on a CHF bill too, and a CHF bill still sends none', async () => {
    const { calls, dialog } = await openCapture({
      ...BASE,
      list_contacts: ok({ contacts: [{ id: 'v-chf', name: 'Bergholz Schreinerei AG', partyRole: 'vendor', defaultCurrency: 'CHF' }] }),
      list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_eur', name: 'EUR-Konto', currency: 'EUR', archived: false }] }),
      record_expense: ok({ vendorBillId: 'vb_new' }),
    });
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    expect(within(dialog).getByLabelText('Währung')).toHaveTextContent('CHF');
    expect(dialog.querySelector('#bill-fx-rate')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'record_expense')).toHaveLength(1));
    expect(writesOf(calls, 'record_expense')[0]).not.toHaveProperty('currency');
  });

  it('needs_fx_rate names the rate field: it is marked invalid and takes the focus (US-A17.9, Fehler)', async () => {
    const { dialog } = await openCapture({
      ...BASE,
      get_exchange_rate: (input) => reject({ error: 'needs_fx_rate', currency: input.currency, baseCurrency: 'CHF', date: input.date }),
      create_vendor_bill: reject({ error: 'needs_fx_rate', currency: 'EUR', baseCurrency: 'CHF', date: '2026-07-01' }),
    });
    await fillBill(dialog, 'Lindenwerk GmbH');
    const rate = dialog.querySelector('#bill-fx-rate') as HTMLInputElement;
    expect(rate).not.toHaveAttribute('aria-invalid');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als Entwurf speichern' }));
    await within(dialog).findByText('Für EUR am 01.07.2026 ist kein Wechselkurs erfasst. Gib den Kurs im Feld Kurs ein.');
    expect(rate).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(rate).toHaveFocus());
  });

  it('USD with no rate on file leaves the rate empty for the person to type', async () => {
    const { calls, dialog } = await openCapture({ ...BASE, record_expense: ok({ vendorBillId: 'vb_new' }) });
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    await pick(dialog, 'Währung', 'USD');
    const rate = (await waitFor(() => {
      const el = dialog.querySelector('#bill-fx-rate');
      if (el === null) throw new Error('no rate field');
      return el;
    })) as HTMLInputElement;
    await waitFor(() => expect(writesOf(calls, 'get_exchange_rate').at(-1)).toMatchObject({ currency: 'USD' }));
    expect(rate).toHaveValue('');
    expect(within(dialog).getByText('Kurs (CHF für 1 USD)')).toBeInTheDocument();
    await userEvent.type(rate, '0.8811');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'record_expense')).toHaveLength(1));
    expect(writesOf(calls, 'record_expense')[0]).toMatchObject({ currency: 'USD', fxRate: '0.8811' });
  });

  it('needs_fx_rate reads as the missing rate for that currency and date, in German', async () => {
    const { dialog } = await openCapture({
      ...BASE,
      record_expense: reject({ error: 'needs_fx_rate', currency: 'EUR', baseCurrency: 'CHF', date: '2026-07-01' }),
    });
    await fillBill(dialog, 'Lindenwerk GmbH');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(
      await within(dialog).findByText('Für EUR am 01.07.2026 ist kein Wechselkurs erfasst. Gib den Kurs im Feld Kurs ein.'),
    ).toBeInTheDocument();
  });
});

describe('kr-head-preview-ccy: the posting preview speaks the bill’s currency', () => {
  it('a EUR bill previews in EUR and says its CHF equivalent at the rate in the field', async () => {
    const { dialog } = await openCapture(BASE);
    await fillBill(dialog, 'Lindenwerk GmbH');
    await waitFor(() =>
      expect(dialog.querySelector('.bill-split')).toHaveTextContent("Netto EUR 1'000.00 · MWST EUR 81.00 · Brutto EUR 1'081.00 · Gegenwert CHF 1'026.95"),
    );
    expect(dialog.querySelector('.bill-split')).not.toHaveTextContent("CHF 1'000.00");
  });

  it('a CHF bill previews in CHF with no equivalent', async () => {
    const { dialog } = await openCapture(BASE);
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    await waitFor(() => expect(dialog.querySelector('.bill-split')).toHaveTextContent("Netto CHF 1'000.00 · MWST CHF 81.00 · Brutto CHF 1'081.00"));
    expect(dialog.querySelector('.bill-split')).not.toHaveTextContent('Gegenwert');
  });

  it('a booked EUR bill shows the base figure the engine stored, not a recomputation', async () => {
    const posted = listFixture.bills.find((b) => b.id === 'vbill_2');
    if (posted === undefined) throw new Error('the recording has no vbill_2');
    const eurBill = { ...posted, currency: 'EUR', fxRate: '0.9', baseGrossMinor: 97290, baseNetMinor: 90000, baseTaxMinor: 7290 };
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills: [eurBill] }) }, '/bills?bill=vbill_2');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.querySelector('.bill-split')).toHaveTextContent("Brutto EUR 1'081.00 · Gegenwert CHF 972.90"));
    expect(within(dialog).getByLabelText('Währung')).toHaveTextContent('EUR');
    expect(dialog.querySelector('#bill-fx-rate')).toHaveValue('0.9');
  });
});

describe('kr-list-errors: every refusal of the bill verbs explains itself', () => {
  const identity = (key: string) => key;
  // Every code `src/core/purchase/vendorBill.ts` returns, with the engine detail that picks the words.
  const cases: [Record<string, unknown>, string][] = [
    [{ error: 'already_posted' }, 'bills.error.alreadyPosted'],
    [{ error: 'already_settled' }, 'bills.error.alreadySettled'],
    [{ error: 'already_void' }, 'bills.error.alreadyVoid'],
    [{ error: 'idempotency_key_conflict' }, 'bills.error.alreadyCaptured'],
    [{ error: 'invalid_input', field: 'amountMinor' }, 'bills.error.invalidAmount'],
    [{ error: 'invalid_input', field: 'amountIsGross' }, 'bills.error.invalidAmountIs'],
    [{ error: 'invalid_input', field: 'taxCode' }, 'bills.error.invalidTaxCode'],
    [{ error: 'invalid_input', field: 'fxRate' }, 'bills.error.invalidFxRate'],
    [{ error: 'invalid_input', field: 'currency' }, 'bills.error.invalidCurrency'],
    [{ error: 'invalid_reference', field: 'costCenterId' }, 'bills.error.costCenterUnknown'],
    [{ error: 'invalid_reference', field: 'projectId' }, 'bills.error.projectUnknown'],
    [{ error: 'needs_account', field: 'expenseAccountId', reason: 'unknown' }, 'bills.error.needsAccount'],
    [{ error: 'needs_account', field: 'expenseAccountId', reason: 'archived' }, 'bills.error.accountArchived'],
    [{ error: 'needs_account', role: 'payable', reason: 'missing' }, 'bills.error.payableAccountMissing'],
    [{ error: 'needs_account', role: 'vatAccount', number: '1170' }, 'bills.error.vatAccountMissing'],
    [{ error: 'needs_input_tax_code' }, 'bills.error.needsInputTaxCode'],
    [{ error: 'needs_vendor', reason: 'missing' }, 'bills.error.needsVendor'],
    [{ error: 'needs_vendor', reason: 'unknown' }, 'bills.error.vendorUnknown'],
    [{ error: 'needs_vendor', reason: 'merged' }, 'bills.error.vendorMerged'],
    [{ error: 'needs_vendor', reason: 'archived' }, 'bills.error.vendorArchived'],
    [{ error: 'needs_vendor', reason: 'party_role' }, 'bills.error.vendorRole'],
    [{ error: 'not_found' }, 'bills.error.notFound'],
    [{ error: 'posting_verification_failed' }, 'bills.error.postingCheckFailed'],
    [{ error: 'vat_build_failed', reason: 'x' }, 'bills.error.vatBuildFailed'],
    [{ error: 'period_locked' }, 'bills.error.periodLocked'],
    [{ error: 'needs_fx_rate', currency: 'EUR', date: '2026-07-01' }, 'bills.error.needsFxRate'],
    [{ error: 'archived_tax_code' }, 'bills.error.archivedTaxCode'],
    [{ error: 'receipt_already_booked' }, 'bills.error.receiptAlreadyBooked'],
    [{ error: 'permission_denied' }, 'bills.error.permissionDenied.write'],
  ];
  it.each(cases)('%o reads as its own sentence', (refusal, key) => {
    expect(billErrorMessage(identity, { ok: false, ...refusal } as never)).toBe(key);
  });

  it('every one of those keys exists in German, so none renders as its dot path', () => {
    let words: (key: string, vars?: Record<string, string | number>) => string = (k) => k;
    function Probe() {
      words = useT();
      return null;
    }
    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    );
    for (const [refusal, key] of cases) {
      const sentence = billErrorMessage(words, { ok: false, ...refusal } as never);
      expect(sentence, key).not.toBe(key);
      expect(sentence, key).not.toMatch(/versuch es nochmals/i);
    }
  });

  it('a refusal the drawer has no words for shows its code, never the retry sentence (US-A17.11, Fehler)', async () => {
    const { dialog } = await openCapture({
      ...BASE,
      record_expense: reject({ error: 'brand_new_guard', hint: 'an English engine hint' }),
    });
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await within(dialog).findByText('TILL lehnt ab (brand_new_guard).')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Versuch es nochmals/)).not.toBeInTheDocument();
  });

  it('needs_tax_code names the MWST field and its fix in words (US-A17.7)', async () => {
    const { dialog } = await openCapture({
      ...BASE,
      record_expense: reject({ error: 'needs_tax_code', field: 'taxCode' }),
    });
    await fillBill(dialog, 'Bergholz Schreinerei AG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await within(dialog).findByText('Wähle einen MWST-Code oder «Keine MWST».')).toBeInTheDocument();
  });
});

describe('kr-list-void: Stornieren asks first, and takes a reason when the workspace wants one', () => {
  const route = '/bills?bill=vbill_2';

  it('asks before it voids; Abbrechen books nothing; the confirm sends no reason under audit.ask_reason = never', async () => {
    const calls = renderBills({ ...BASE, void_vendor_bill: ok({ vendorBillId: 'vbill_2' }) }, route);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stornieren' }));
    expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(0);
    expect(
      within(dialog).getByText('Rechnung stornieren? TILL bucht die Storno-Buchung, die Rechnung bleibt im Journal.'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByLabelText('Grund (freiwillig)')).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(0);
    expect(within(dialog).queryByText(/Rechnung stornieren\?/)).not.toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Stornieren' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stornieren' }));
    await waitFor(() => expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(1));
    const sent = writesOf(calls, 'void_vendor_bill')[0] ?? {};
    expect(sent).toMatchObject({ workspaceId: 'ws_test', vendorBillId: 'vbill_2' });
    expect(sent).not.toHaveProperty('reason');
    expect(typeof sent.idempotencyKey).toBe('string');
  });

  it('with audit.ask_reason = optional the reason field appears, and a typed reason is sent trimmed', async () => {
    const calls = renderBills(
      {
        ...BASE,
        settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'optional' } }),
        void_vendor_bill: ok({ vendorBillId: 'vbill_2' }),
      },
      route,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stornieren' }));
    const reason = await within(dialog).findByLabelText('Grund (freiwillig)');
    await userEvent.type(reason, '  Doppelt erfasst  ');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stornieren' }));
    await waitFor(() => expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'void_vendor_bill')[0]).toMatchObject({ vendorBillId: 'vbill_2', reason: 'Doppelt erfasst' });
  });

  it('the optional reason may stay empty: the act is never blocked and sends no reason', async () => {
    const calls = renderBills(
      {
        ...BASE,
        settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'optional' } }),
        void_vendor_bill: ok({ vendorBillId: 'vbill_2' }),
      },
      route,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stornieren' }));
    await within(dialog).findByLabelText('Grund (freiwillig)');
    const confirm = within(dialog).getByRole('button', { name: 'Stornieren' });
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'void_vendor_bill')[0]).not.toHaveProperty('reason');
  });

  it('a migrated bill voids by the Ausbuchung: offset account and reason, write_off_migrated_vendor_bill (US-A17.8)', async () => {
    const posted = listFixture.bills.find((b) => b.id === 'vbill_2');
    if (posted === undefined) throw new Error('the recording has no vbill_2');
    const calls = renderBills(
      {
        ...BASE,
        list_vendor_bills: ok({ ...listFixture, bills: [{ ...posted, origin: 'migrated' }] }),
        write_off_migrated_vendor_bill: ok({ vendorBillId: 'vbill_2' }),
      },
      route,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stornieren' }));
    expect(within(dialog).getByText(/Übernommene Rechnung ausbuchen\?/)).toBeInTheDocument();
    const act = within(dialog).getByRole('button', { name: 'Ausbuchen' });
    // The verb needs the offset and the reason: the act waits for both.
    expect(act).toBeDisabled();
    await pick(dialog, 'Gegenkonto', '2970 Gewinnvortrag oder Verlustvortrag');
    await userEvent.type(within(dialog).getByLabelText('Grund'), 'Doppelt übernommen');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ausbuchen' }));
    await waitFor(() => expect(writesOf(calls, 'write_off_migrated_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'write_off_migrated_vendor_bill')[0]).toMatchObject({
      vendorBillId: 'vbill_2',
      offsetAccountId: 'acc_29',
      reason: 'Doppelt übernommen',
    });
    expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(0);
  });

  it('a plain storno refused migrated_needs_writeoff turns into the Ausbuchung', async () => {
    renderBills({ ...BASE, void_vendor_bill: reject({ error: 'migrated_needs_writeoff', vendorBillId: 'vbill_2' }) }, route);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Stornieren' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stornieren' }));
    expect(await within(dialog).findByRole('button', { name: 'Ausbuchen' })).toBeInTheDocument();
    expect(within(dialog).getByText('Eine übernommene Rechnung wird ausgebucht, nicht storniert. Wähl das Gegenkonto.')).toBeInTheDocument();
  });

  it('a draft asks "Entwurf verwerfen?" and says nothing is booked', async () => {
    const calls = renderBills({ ...BASE, void_vendor_bill: ok({ vendorBillId: 'vbill_1' }) }, '/bills?bill=vbill_1');
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Entwurf verwerfen' }));
    expect(within(dialog).getByText('Entwurf verwerfen? Gebucht wird nichts.')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Verwerfen' }));
    await waitFor(() => expect(writesOf(calls, 'void_vendor_bill')[0]).toMatchObject({ vendorBillId: 'vbill_1' }));
  });
});

describe('kr-head-history: the bill’s chronicle from the engine', () => {
  it('lists each event with its date and word; a reversed payment never reads "bezahlt"', async () => {
    const calls = renderBills(
      {
        ...BASE,
        get_vendor_bill_history: ok({
          events: [
            { at: '2026-07-10T08:00:00.000Z', kind: 'create', label: 'erfasst', actor: 'studio' },
            { at: '2026-07-10T08:05:00.000Z', kind: 'post', label: 'gebucht', actor: 'studio' },
            { at: '2026-07-20', kind: 'paid', label: 'Zahlung storniert', actor: null, detail: { paymentStatus: 'reversed' } },
          ],
        }),
      },
      '/bills?bill=vbill_2',
    );
    const dialog = await screen.findByRole('dialog');
    const section = await waitFor(() => {
      const el = dialog.querySelector('.bill-history');
      if (el === null) throw new Error('no history');
      return el as HTMLElement;
    });
    expect(within(section).getByRole('heading', { name: 'Chronik' })).toBeInTheDocument();
    const lines = [...section.querySelectorAll('li')].map((li) => li.textContent);
    expect(lines).toEqual(['10.07.2026erfasst', '10.07.2026gebucht', '20.07.2026Zahlung storniert']);
    expect(writesOf(calls, 'get_vendor_bill_history')[0]).toMatchObject({ workspaceId: 'ws_test', vendorBillId: 'vbill_2' });
  });
});

describe('US-A18.13 (kr-pay-hold-bill): hold a bill with a reason from its detail', () => {
  const route = '/bills?bill=vbill_2';

  it('Zahlung sperren asks for the reason, then sends set_vendor_bill_hold with it', async () => {
    const calls = renderBills({ ...BASE, settings_get: (input: Record<string, unknown>) => ok({ setting: input.key === 'bills.hold_reason' ? { key: 'bills.hold_reason', value: 'typed' } : { key: 'audit.ask_reason', value: 'never' } }), set_vendor_bill_hold: ok({ vendorBillId: 'vbill_2', held: true }) }, route);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Zahlung sperren' }));
    const act = within(dialog).getByRole('button', { name: 'Sperren' });
    expect(act).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Sperrgrund'), '  Lieferung unvollständig ');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sperren' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: true, reason: 'Lieferung unvollständig' });
  });

  it('a held bill says why and releases with one click', async () => {
    const posted = listFixture.bills.find((b) => b.id === 'vbill_2');
    if (posted === undefined) throw new Error('the recording has no vbill_2');
    const calls = renderBills(
      {
        ...BASE,
        list_vendor_bills: ok({ ...listFixture, bills: [{ ...posted, holdReason: 'Lieferung unvollständig' }] }),
        get_vendor_bill: ok({ vendorBill: { ...posted, holdReason: 'Lieferung unvollständig' } }),
        set_vendor_bill_hold: ok({ vendorBillId: 'vbill_2', held: false }),
      },
      route,
    );
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Zahlung gesperrt: Lieferung unvollständig')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Zahlung sperren' })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: false });
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).not.toHaveProperty('reason');
  });
});
