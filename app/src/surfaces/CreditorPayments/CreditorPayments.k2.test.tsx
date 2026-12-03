/**
 * Area 07, the payment run rows (K2): kr-pay-mixed-total (one run per currency, never a CHF plus EUR
 * figure) and kr-pay-batches (the earlier runs: open, download again, mark paid, discard), asserted on
 * the VALUES the surface sends and shows. Every vendor and IBAN here is invented (the IBAN is the
 * published sample `CH9300762011623852957`).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { passesPayableFilter, selectedTotalMinor, selectionByCurrency, type PayableItem } from './model';
import CreditorPayments from './index';

const ITEM: PayableItem = {
  billId: 'vb_chf_1',
  vendorId: 'c_holz',
  vendorName: 'Holzwerk Probe AG',
  currency: 'CHF',
  amountMinor: 120000,
  dueDate: '2026-08-10',
  vendorReference: 'HP-1',
  hasCreditorProfile: true,
  creditorIban: 'CH9300762011623852957',
  creditorIbanMasked: '•••• 2957',
  isQrIban: false,
  referenceKind: 'free_text',
  referenceValid: true,
  batchable: true,
  alreadyBatchedInto: null,
};
const CHF_2: PayableItem = { ...ITEM, billId: 'vb_chf_2', vendorId: 'c_glas', vendorName: 'Glaserei Probe GmbH', amountMinor: 35050 };
const EUR_1: PayableItem = { ...ITEM, billId: 'vb_eur_1', vendorId: 'c_euro', vendorName: 'Euro Probe SARL', currency: 'EUR', amountMinor: 99900 };

const CHF_ACCOUNT = { id: 'ba_chf', currency: 'CHF', name: 'Hauptkonto CHF', iban: 'CH9300762011623852957', receiveOnly: false, archived: false };
const EUR_ACCOUNT = { id: 'ba_eur', currency: 'EUR', name: 'Euro-Konto', iban: 'CH9300762011623852957', receiveOnly: false, archived: false };

function batchOf(id: string, status: string, items: PayableItem[], account: string, executionDate = '2026-08-20') {
  return {
    id,
    bankAccountId: account,
    executionDate,
    status,
    ctrlSumMinor: status === 'draft' ? null : items.reduce((n, i) => n + i.amountMinor, 0),
    nbOfTxs: status === 'draft' ? null : items.length,
    msgId: null,
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    items: items.map((i, n) => ({
      id: `${id}_item_${n}`,
      vendorBillId: i.billId,
      vendorId: i.vendorId,
      vendorName: i.vendorName,
      amountMinor: i.amountMinor,
      currency: i.currency,
      creditorIban: 'CH9300762011623852957',
      creditorIbanMasked: '•••• 2957',
      isQrIban: false,
      referenceKind: 'none',
      postedPaymentId: null,
    })),
  };
}

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const refuse = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

type Call = { action: string; input: Record<string, unknown> };

function world(over: Record<string, (input: Record<string, unknown>) => RestResponse | undefined> = {}) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    const i = input as Record<string, unknown>;
    calls.push({ action, input: i });
    const own = over[action]?.(i);
    if (own !== undefined) return own;
    if (action === 'list_payable') return ok({ items: [ITEM, CHF_2, EUR_1], total: 3, baseCurrency: 'CHF' });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [EUR_ACCOUNT, CHF_ACCOUNT] });
    if (action === 'list_payment_batches') return ok({ batches: [], total: 0 });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, calls, of: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function mount(transport: Transport, held: readonly string[] = [CAP.pay, CAP.post]) {
  render(
    <MemoryRouter initialEntries={['/creditor-payments']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps(held)}>
              <Routes>
                <Route path="/creditor-payments" element={<CreditorPayments />} />
              </Routes>
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

const generated = (batch: ReturnType<typeof batchOf>) =>
  ok({
    batchId: batch.id,
    xmlBase64: btoa('<Document/>'),
    filename: `pain001-${batch.id}.xml`,
    valid: true,
    warnings: [],
    ctrlSumMinor: batch.ctrlSumMinor,
    nbOfTxs: batch.nbOfTxs,
    transmitted: false,
    reason: 'no_channel',
    batch,
  });

beforeEach(() => {
  installMemoryStorage();
});

describe('kr-pay-mixed-total, the model: a total is one currency', () => {
  it('selectedTotalMinor never adds a EUR amount into a CHF total', () => {
    const all = new Set([ITEM.billId, CHF_2.billId, EUR_1.billId]);
    expect(selectedTotalMinor([ITEM, CHF_2, EUR_1], all, 'CHF')).toBe(155050);
    expect(selectedTotalMinor([ITEM, CHF_2, EUR_1], all, 'EUR')).toBe(99900);
  });

  it('selectionByCurrency makes one group per currency, the book’s currency first', () => {
    const groups = selectionByCurrency([EUR_1, ITEM, CHF_2], new Set([ITEM.billId, CHF_2.billId, EUR_1.billId]), 'CHF');
    expect(groups).toEqual([
      { currency: 'CHF', ids: ['vb_chf_1', 'vb_chf_2'], totalMinor: 155050 },
      { currency: 'EUR', ids: ['vb_eur_1'], totalMinor: 99900 },
    ]);
    expect(selectionByCurrency([ITEM], new Set(), 'CHF')).toEqual([]);
  });
});

describe('kr-pay-mixed-total: a CHF and EUR selection becomes one run per currency', () => {
  it('shows a total and an account per currency, and never one mixed figure', async () => {
    const user = userEvent.setup();
    const w = world();
    mount(w.transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Glaserei Probe GmbH/ }));
    await user.click(screen.getByRole('checkbox', { name: /Euro Probe SARL/ }));

    const chf = document.querySelector('.pay-cp-group[data-currency="CHF"]') as HTMLElement;
    const eur = document.querySelector('.pay-cp-group[data-currency="EUR"]') as HTMLElement;
    expect(chf).toHaveTextContent("CHF, 2 ausgewählt");
    expect(chf).toHaveTextContent("CHF 1'550.50");
    expect(eur).toHaveTextContent('EUR, 1 ausgewählt');
    expect(eur).toHaveTextContent('EUR 999.00');
    // The figure a mixed sum would make (155050 + 99900 = 254950) appears nowhere.
    expect(screen.queryByText(/2'549\.50/)).toBeNull();
    expect(screen.queryByText('Ausgewählter Betrag')).toBeNull();
    // Each currency debits the account in its own currency by default.
    await waitFor(() => expect(within(chf).getByLabelText('Belastungskonto CHF')).toHaveTextContent('Hauptkonto CHF'));
    expect(within(eur).getByLabelText('Belastungskonto EUR')).toHaveTextContent('Euro-Konto');
    expect(screen.getByRole('button', { name: '2 pain.001 generieren' })).toBeEnabled();
  });

  it('Generate makes one create_payment_batch per currency, each with only its bills and its account', async () => {
    const user = userEvent.setup();
    const chfRun = batchOf('pb_chf', 'generated', [ITEM, CHF_2], 'ba_chf');
    const eurRun = batchOf('pb_eur', 'generated', [EUR_1], 'ba_eur');
    const w = world({
      create_payment_batch: (input) =>
        ok({ batchId: input.bankAccountId === 'ba_chf' ? 'pb_chf' : 'pb_eur', batch: { ...chfRun, status: 'draft' } }),
      generate_pain001: (input) => generated(input.batchId === 'pb_chf' ? chfRun : eurRun),
    });
    mount(w.transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Glaserei Probe GmbH/ }));
    await user.click(screen.getByRole('checkbox', { name: /Euro Probe SARL/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '2 pain.001 generieren' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '2 pain.001 generieren' }));

    await waitFor(() => expect(screen.getAllByText('Datei ist gültig')).toHaveLength(2));
    const creates = w.of('create_payment_batch');
    expect(creates).toHaveLength(2);
    expect(creates[0]).toMatchObject({ bankAccountId: 'ba_chf', itemIds: ['vb_chf_1', 'vb_chf_2'] });
    expect(creates[1]).toMatchObject({ bankAccountId: 'ba_eur', itemIds: ['vb_eur_1'] });
    expect(creates[0]?.idempotencyKey).not.toBe(creates[1]?.idempotencyKey);
    expect(w.of('generate_pain001').map((g) => g.batchId)).toEqual(['pb_chf', 'pb_eur']);
    // Each run says its own total in its own currency.
    expect(screen.getByText("CHF 1'550.50")).toBeInTheDocument();
    expect(screen.getByText('EUR 999.00')).toBeInTheDocument();
  });

  it('a refused EUR run keeps the CHF run made, says which currency failed, and keeps only EUR ticked', async () => {
    const user = userEvent.setup();
    const chfRun = batchOf('pb_chf', 'generated', [ITEM], 'ba_chf');
    const w = world({
      create_payment_batch: (input) =>
        input.bankAccountId === 'ba_chf' ? ok({ batchId: 'pb_chf' }) : refuse('unsupported_currency', { currency: 'EUR' }),
      generate_pain001: () => generated(chfRun),
    });
    mount(w.transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Euro Probe SARL/ }));
    await user.click(await screen.findByRole('button', { name: '2 pain.001 generieren' }));
    // The currency that failed, then why, in words (US-A18.9 and the shared refusal path).
    expect(await screen.findByText(/^Der Lauf in EUR wurde nicht erstellt\. Die anderen Läufe stehen unten\. \S/)).toBeInTheDocument();
    expect(screen.getAllByText('Datei ist gültig')).toHaveLength(1);
    // Back to the list: the CHF bill left the selection, the EUR one is still ticked for a retry.
    await user.click(screen.getByRole('button', { name: 'Neuer Zahlungslauf' }));
    expect(await screen.findByRole('checkbox', { name: /Euro Probe SARL/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ })).not.toBeChecked();
  });

  it('a one-currency selection keeps the one bar: one Belastungskonto, one total', async () => {
    const user = userEvent.setup();
    mount(world().transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Glaserei Probe GmbH/ }));
    expect(screen.getByText('Ausgewählter Betrag').parentElement).toHaveTextContent("CHF 1'550.50");
    expect(screen.getByLabelText('Belastungskonto')).toBeInTheDocument();
    expect(document.querySelector('.pay-cp-group')).toBeNull();
    expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeInTheDocument();
  });
});

describe('kr-pay-batches: the earlier runs, opened in place', () => {
  const GEN = batchOf('pb_gen', 'generated', [ITEM, CHF_2], 'ba_chf', '2026-08-20');
  const DRAFT = batchOf('pb_draft', 'draft', [EUR_1], 'ba_eur', '2026-08-18');
  const PAID = batchOf('pb_paid', 'paid', [ITEM], 'ba_chf', '2026-07-31');
  const runsWorld = (over: Parameters<typeof world>[0] = {}) =>
    world({ list_payment_batches: () => ok({ batches: [GEN, DRAFT, PAID], total: 3 }), ...over });

  it('lists every run with its date, account, count, amount and state', async () => {
    mount(runsWorld().transport);
    const section = (await screen.findByRole('heading', { name: /Zahlungsläufe/ })).closest('section') as HTMLElement;
    expect(within(section).getByRole('heading')).toHaveTextContent('Zahlungsläufe3');
    const rows = within(section).getAllByRole('row').slice(1);
    const text = rows.map((r) => r.textContent);
    expect(text[0]).toContain('20.08.2026');
    expect(text[0]).toContain('Hauptkonto CHF');
    expect(text[0]).toContain("CHF 1'550.50");
    expect(text[0]).toContain('Generiert');
    expect(text[1]).toContain('Euro-Konto');
    expect(text[1]).toContain('Entwurf');
    expect(text[2]).toContain('Bezahlt');
  });

  it('a generated run opens to its payments, gives its file again, and is marked paid through the confirm', async () => {
    const user = userEvent.setup();
    const w = runsWorld({
      generate_pain001: (input) => (input.batchId === 'pb_gen' ? generated(GEN) : undefined),
      mark_batch_paid: (input) => ok({ batchId: input.batchId, paymentIds: ['p1', 'p2'], batch: { ...GEN, status: 'paid' } }),
    });
    mount(w.transport);
    await user.click(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ }));
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(items).toHaveTextContent('Holzwerk Probe AG');
    expect(items).toHaveTextContent("CHF 1'200.00");
    expect(items).toHaveTextContent('Glaserei Probe GmbH');

    await user.click(screen.getByRole('button', { name: 'Datei erzeugen' }));
    await waitFor(() => expect(w.of('generate_pain001')).toEqual([expect.objectContaining({ batchId: 'pb_gen' })]));
    const link = await screen.findByRole('link', { name: 'Datei herunterladen' });
    expect(link).toHaveAttribute('download', 'pain001-pb_gen.xml');

    const before = w.of('list_payment_batches').length;
    await user.click(screen.getByRole('button', { name: 'Als bezahlt markieren' }));
    const confirm = screen.getByRole('button', { name: 'Bestätigen' });
    expect(confirm).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /bestätige/ }));
    await user.click(confirm);
    await waitFor(() => expect(w.of('mark_batch_paid')).toHaveLength(1));
    expect(w.of('mark_batch_paid')[0]).toMatchObject({ batchId: 'pb_gen', confirmation: true, valueDate: '2026-08-20' });
    // The runs and the payable list are read again, so the bills leave "in a run".
    await waitFor(() => expect(w.of('list_payment_batches').length).toBeGreaterThan(before));
  });

  it('discarding a generated run asks about the bank first and sends confirmation', async () => {
    const user = userEvent.setup();
    const w = runsWorld({ discard_payment_batch: (input) => ok({ batchId: input.batchId, batch: { ...GEN, status: 'discarded' } }) });
    mount(w.transport);
    await user.click(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ }));
    await user.click(await screen.findByRole('button', { name: 'Verwerfen' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Zahlungslauf verwerfen?');
    expect(dialog).toHaveTextContent('Ist sie schon bei der Bank hochgeladen, verwirf den Lauf nicht');
    const confirm = within(dialog).getByRole('button', { name: 'Verwerfen' });
    expect(confirm).toBeDisabled();
    expect(w.of('discard_payment_batch')).toHaveLength(0);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Die Datei ist nicht bei der Bank hochgeladen.' }));
    await user.click(confirm);
    await waitFor(() => expect(w.of('discard_payment_batch')).toHaveLength(1));
    const sent = w.of('discard_payment_batch')[0] ?? {};
    expect(sent).toMatchObject({ workspaceId: 'ws_test', batchId: 'pb_gen', confirmation: true });
    expect(typeof sent.idempotencyKey).toBe('string');
    // The bills are payable again: the payable list is read once more.
    await waitFor(() => expect(w.of('list_payable').length).toBeGreaterThan(1));
  });

  it('a draft run discards without the bank question; a paid run offers no act at all', async () => {
    const user = userEvent.setup();
    const w = runsWorld({ discard_payment_batch: (input) => ok({ batchId: input.batchId, batch: { ...DRAFT, status: 'discarded' } }) });
    mount(w.transport);
    await user.click(await screen.findByRole('button', { name: /^Lauf vom 18\.08\.2026/ }));
    await user.click(await screen.findByRole('button', { name: 'Verwerfen' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Der Entwurf wird verworfen, seine Rechnungen sind wieder zahlbar.');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Verwerfen' }));
    await waitFor(() => expect(w.of('discard_payment_batch')[0]).toMatchObject({ batchId: 'pb_draft' }));

    await user.click(await screen.findByRole('button', { name: /^Lauf vom 31\.07\.2026/ }));
    const paidItems = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    const detail = paidItems.parentElement as HTMLElement;
    expect(within(detail).queryByRole('button', { name: 'Verwerfen' })).toBeNull();
    expect(within(detail).queryByRole('button', { name: 'Als bezahlt markieren' })).toBeNull();
  });

  it('a failed runs read says so in one quiet line with a retry, never an empty list', async () => {
    const user = userEvent.setup();
    let reads = 0;
    const w = world({
      list_payment_batches: () => {
        reads += 1;
        return reads === 1 ? refuse('store_busy') : ok({ batches: [GEN], total: 1 });
      },
    });
    mount(w.transport);
    expect(await screen.findByText('Die Zahlungsläufe konnten nicht geladen werden.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Erneut laden' }));
    expect(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ })).toBeInTheDocument();
  });
});

describe('kr-list-pay-filter: the payable list narrows by due date, vendor and currency', () => {
  it('the model: a due window counts from today, and an undated bill is in none', () => {
    const today = '2026-08-10';
    const at = (dueDate: string | null) => ({ ...ITEM, dueDate });
    const none = { due: null, vendorId: null, currency: null };
    expect(passesPayableFilter(at('2026-08-09'), { ...none, due: 'overdue' }, today)).toBe(true);
    expect(passesPayableFilter(at('2026-08-10'), { ...none, due: 'overdue' }, today)).toBe(false);
    expect(passesPayableFilter(at('2026-08-10'), { ...none, due: 'today' }, today)).toBe(true);
    expect(passesPayableFilter(at('2026-08-17'), { ...none, due: 'days7' }, today)).toBe(true);
    expect(passesPayableFilter(at('2026-08-18'), { ...none, due: 'days7' }, today)).toBe(false);
    expect(passesPayableFilter(at('2026-09-09'), { ...none, due: 'days30' }, today)).toBe(true);
    expect(passesPayableFilter(at(null), { ...none, due: 'days30' }, today)).toBe(false);
    expect(passesPayableFilter(at(null), none, today)).toBe(true);
    expect(passesPayableFilter(EUR_1, { ...none, currency: 'CHF' }, today)).toBe(false);
    expect(passesPayableFilter(CHF_2, { ...none, vendorId: 'c_holz' }, today)).toBe(false);
  });

  it('the currency facet shows only that currency, and drops a tick the filter hides', async () => {
    const user = userEvent.setup();
    mount(world().transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('checkbox', { name: /Euro Probe SARL/ }));
    await user.click(screen.getByRole('checkbox', { name: /Holzwerk Probe AG/ }));
    await user.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await user.click(screen.getByRole('menuitem', { name: /^Währung: CHF/ }));
    await waitFor(() => expect(screen.queryByText('Euro Probe SARL')).toBeNull());
    expect(screen.getByText('Holzwerk Probe AG')).toBeInTheDocument();
    expect(screen.getByText('Glaserei Probe GmbH')).toBeInTheDocument();
    // The hidden EUR tick is gone: the run is CHF alone, one bar, one total.
    expect(screen.getByText('Ausgewählter Betrag').parentElement).toHaveTextContent("CHF 1'200.00");
    expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeInTheDocument();
  });

  it('the vendor facet and the search narrow to one vendor; resetting brings every bill back', async () => {
    const user = userEvent.setup();
    mount(world().transport);
    await screen.findByText('Holzwerk Probe AG');
    await user.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await user.click(screen.getByRole('menuitem', { name: /^Lieferant: Glaserei Probe GmbH/ }));
    await waitFor(() => expect(screen.queryByText('Holzwerk Probe AG')).toBeNull());
    expect(screen.getByRole('checkbox', { name: /Glaserei Probe GmbH/ })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Euro Probe SARL/ })).toBeNull();
    await user.type(screen.getByRole('searchbox'), 'holz');
    expect(await screen.findByText('Keine Zahlung passt zu diesem Filter.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(await screen.findByText('Holzwerk Probe AG')).toBeInTheDocument();
    expect(screen.getByText('Euro Probe SARL')).toBeInTheDocument();
  });

  it('the due window "Überfällig" keeps only bills due before today', async () => {
    const user = userEvent.setup();
    const past = { ...ITEM, billId: 'vb_old', vendorName: 'Altlast Probe AG', dueDate: '2020-01-31' };
    const future = { ...CHF_2, dueDate: '2999-12-31' };
    mount(world({ list_payable: () => ok({ items: [past, future], total: 2, baseCurrency: 'CHF' }) }).transport);
    await screen.findByText('Altlast Probe AG');
    await user.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await user.click(screen.getByRole('menuitem', { name: /^Fällig: Überfällig/ }));
    await waitFor(() => expect(screen.queryByText('Glaserei Probe GmbH')).toBeNull());
    expect(screen.getByText('Altlast Probe AG')).toBeInTheDocument();
  });
});
