/**
 * US-A18.22 (walk of 23.12.2026, «Geld 3»): the proposal says what is due in EVERY currency, each with its own sum, and
 * names what it leaves out with its cause. Before, «CHF 3'080.00» hid EUR 20'000.00 and USD 1'500.00. Invented data only.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import CreditorPayments from './index';
import type { DraftBill, PayableItem } from './model';

vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date(2026, 11, 23, 12, 0, 0));

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });

const bill = (billId: string, currency: string, amountMinor: number, over: Partial<PayableItem> = {}): PayableItem => ({
  billId,
  vendorId: `c_${billId}`,
  vendorName: `Muster ${billId}`,
  currency,
  amountMinor,
  dueDate: '2026-05-01',
  vendorReference: null,
  hasCreditorProfile: true,
  creditorIban: 'CH9300762011623852957',
  creditorIbanMasked: '•••• 5295',
  isQrIban: false,
  referenceKind: 'none',
  referenceValid: true,
  batchable: true,
  alreadyBatchedInto: null,
  blockedBy: null,
  runRefusal: null,
  ...over,
});

const BILLS = [
  bill('chf1', 'CHF', 108000),
  bill('chf2', 'CHF', 200000),
  bill('eur1', 'EUR', 500000),
  bill('eur2', 'EUR', 1500000),
  bill('usd1', 'USD', 150000, { batchable: false, runRefusal: 'unsupported_currency' }),
];
const DRAFT: DraftBill = {
  billId: 'draft1', vendorId: 'c_draft1', vendorName: 'Muster Entwurf', vendorReference: null,
  currency: 'CHF', amountMinor: 900000, dueDate: '2026-12-01', notBooked: 'not_approved',
};

const caps: Capabilities = {
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: [CAP.pay, CAP.post] },
  can: () => true,
  refresh: () => undefined,
};

function mount(body: Record<string, unknown>, more: { accounts?: unknown[]; onBatch?: (input: Record<string, unknown>) => void } = {}) {
  const transport = async (action: string, input: unknown): Promise<RestResponse> => {
    if (action === 'list_payable') return ok({ baseCurrency: 'CHF', ...body });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: more.accounts ?? [] });
    if (action === 'create_payment_batch') {
      more.onBatch?.(input as Record<string, unknown>);
      return ok({ batchId: `pb_${String((input as Record<string, unknown>).bankAccountId)}` });
    }
    if (action === 'generate_pain001') {
      const id = String((input as Record<string, unknown>).batchId);
      return ok({ batchId: id, filename: `${id}.xml`, xmlBase64: 'PGEvPg==', batch: { id, status: 'generated', executionDate: '2026-12-23', items: [] } });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps}>
              <CreditorPayments />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

const leftList = () => within(screen.getByRole('list', { name: 'Nicht im Vorschlag:' })).getAllByRole('listitem').map((li) => li.textContent);

beforeEach(() => installMemoryStorage());

describe('US-A18.22: what is due is said whole', () => {
  it('names every currency with its own sum, and the USD bill with its cause', async () => {
    const user = userEvent.setup();
    mount({ items: BILLS });
    expect(await screen.findByText(/^Vorschlag: 4 Zahlungen fällig bis 23\.12\.2026, CHF 3.080\.00, EUR 20.000\.00\.$/)).toBeTruthy();
    expect(leftList()).toEqual([expect.stringMatching(/^USD 1.500\.00 Währung nicht unterstützt$/)]);
    await user.click(screen.getByRole('button', { name: 'Fällige auswählen' }));
    for (const id of ['chf1', 'chf2', 'eur1', 'eur2']) expect(screen.getByRole('checkbox', { name: new RegExp(id) })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /usd1/ })).not.toBeChecked();
  });

  it('groups one cause over currencies without adding them, and names drafts, held bills and bills in a run', async () => {
    mount({
      items: [
        bill('a', 'CHF', 10000, { hasCreditorProfile: false, runRefusal: 'needs_creditor_iban' }),
        bill('b', 'EUR', 20000, { hasCreditorProfile: false, runRefusal: 'needs_creditor_iban' }),
        bill('c', 'CHF', 30000, { alreadyBatchedInto: 'pbatch_1', runRefusal: 'already_batched' }),
        bill('d', 'CHF', 40000, { runRefusal: 'needs_qrr_reference' }),
        bill('e', 'CHF', 50000, { dueDate: null }),
      ],
      drafts: [DRAFT],
    });
    await screen.findByText('Muster a');
    expect(screen.queryByText(/^Vorschlag:/)).toBeNull();
    expect(leftList()).toEqual([
      'CHF 300.00 Bereits in einem Zahlungslauf',
      'CHF 100.00, EUR 200.00 IBAN des Lieferanten fehlt (2)',
      'CHF 400.00 QR-Referenz fehlt',
      expect.stringMatching(/^CHF 9.000\.00 Wartet auf Freigabe$/),
      'CHF 500.00 Ohne Fälligkeitsdatum',
    ]);
    // A bill the run would refuse says why in its row and takes no tick.
    const row = screen.getByText('Muster d').closest('tr') as HTMLElement;
    expect(within(row).getByText('QR-Referenz fehlt')).toBeTruthy();
    expect(within(row).getByRole('checkbox')).toBeDisabled();
  });

  it('base currency only (the setting): the other currency stays named', async () => {
    mount({ items: BILLS, dueCurrencies: 'base' });
    expect(await screen.findByText(/^Vorschlag: 2 Zahlungen fällig bis 23\.12\.2026, CHF 3.080\.00\.$/)).toBeTruthy();
    expect(leftList()[0]).toMatch(/^EUR 20.000\.00 Andere Währung \(2\)$/);
  });

  it('the search narrows the proposal and what it leaves out alike', async () => {
    mount({ items: BILLS, drafts: [DRAFT] });
    await screen.findByText('Muster chf1');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'eur' } });
    expect(screen.getByText(/^Vorschlag: 2 Zahlungen fällig bis 23\.12\.2026, EUR 20.000\.00\.$/)).toBeTruthy();
    expect(screen.queryByText('Nicht im Vorschlag:')).toBeNull();
  });

  it.each([
    ['no bill is open', []],
    ['every open bill is in a run', [bill('c', 'CHF', 30000, { alreadyBatchedInto: 'pbatch_1', runRefusal: 'already_batched' })]],
  ])('names a due draft also when there is nothing to tick: %s', async (_, items) => {
    mount({ items, drafts: [DRAFT] });
    await screen.findByText('Nichts zu bezahlen.');
    expect(leftList().at(-1)).toMatch(/^CHF 9.000\.00 Wartet auf Freigabe$/);
  });

  it.each([['with no search', ''], ['with a search the page no longer shows', 'muster a']])('names a due draft beside the finished run, %s', async (_, search) => {
    const user = userEvent.setup();
    const item = bill('a', 'CHF', 10000);
    const draft = { ...DRAFT, vendorName: 'Zimmerei Entwurf' };
    const account = { id: 'ba_chf', name: 'Kontokorrent', currency: 'CHF', iban: 'CH9300762011623852957', archived: false, receiveOnly: false, isQrIban: false };
    const body = { items: [item], drafts: [draft] };
    mount(body, { accounts: [account], onBatch: () => (body.items = [{ ...item, alreadyBatchedInto: 'pb_ba_chf', runRefusal: 'already_batched' }]) });
    await screen.findByText('Muster a');
    if (search !== '') fireEvent.change(screen.getByRole('searchbox'), { target: { value: search } });
    await user.click(screen.getByRole('button', { name: 'Fällige auswählen' }));
    await user.click(screen.getAllByRole('button').filter((b) => /generieren/.test(b.textContent ?? '')).at(-1) as HTMLElement);
    const confirm = screen.queryByRole('dialog');
    if (confirm !== null) await user.click(within(confirm).getAllByRole('button').at(-1) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('searchbox')).toBeNull());
    expect(leftList()).toEqual(['CHF 100.00 Bereits in einem Zahlungslauf', expect.stringMatching(/^CHF 9.000\.00 Wartet auf Freigabe$/)]);
  });

  it('makes one run per currency, each from its own account with its own bills', async () => {
    const user = userEvent.setup();
    const calls: Record<string, unknown>[] = [];
    const account = (id: string, currency: string, iban: string) => ({ id, name: id, currency, iban, archived: false, receiveOnly: false, isQrIban: false });
    mount({ items: BILLS }, { accounts: [account('ba_eur', 'EUR', 'CH5604835012345678009'), account('ba_chf', 'CHF', 'CH9300762011623852957')], onBatch: (input) => calls.push(input) });
    await user.click(await screen.findByRole('button', { name: 'Fällige auswählen' }));
    await user.click(screen.getAllByRole('button').filter((b) => /generieren/.test(b.textContent ?? '')).at(-1) as HTMLElement);
    const confirm = screen.queryByRole('dialog');
    if (confirm !== null) await user.click(within(confirm).getAllByRole('button').at(-1) as HTMLElement);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((c) => [c.bankAccountId, [...(c.itemIds as string[])].sort()]).sort()).toEqual([['ba_chf', ['chf1', 'chf2']], ['ba_eur', ['eur1', 'eur2']]]);
  });
});
