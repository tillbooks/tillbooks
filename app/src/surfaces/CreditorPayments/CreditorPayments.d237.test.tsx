/**
 * Area 07 (D237), the payment run's Fehler and K2 rows, asserted on the VALUES the surface sends and
 * shows: US-A18.6 (a run opened from a link, a bill taken out of a run), US-A18.8 (the next banking
 * day as a hint, a past date as a refusal in words), US-A18.9 (a run from an account in another
 * currency only with the person's confirmation), US-A18.11 (a waiting IBAN confirmed here), US-A18.12
 * (a part payment) and US-A18.13 (a held bill stays out). Every vendor and IBAN here is invented; the
 * IBAN is the published sample `CH9300762011623852957`, the second one its documented sibling.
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
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { parsePart, type PayableItem } from './model';
import CreditorPayments from './index';

const ITEM: PayableItem = {
  billId: 'vb_1',
  vendorId: 'c_synth',
  vendorName: 'Synthetica AG',
  currency: 'CHF',
  amountMinor: 120000,
  dueDate: '2026-08-10',
  vendorReference: 'SY-1',
  hasCreditorProfile: true,
  creditorIban: 'CH9300762011623852957',
  creditorIbanMasked: '•••• 2957',
  isQrIban: false,
  referenceKind: 'free_text',
  referenceValid: true,
  batchable: true,
  alreadyBatchedInto: null,
  blockedBy: null,
};
const SECOND: PayableItem = { ...ITEM, billId: 'vb_2', vendorId: 'c_probe', vendorName: 'Probewerk GmbH', amountMinor: 35050 };
const PENDING: PayableItem = {
  ...ITEM,
  billId: 'vb_3',
  vendorId: 'c_neu',
  vendorName: 'Neuland Muster AG',
  batchable: false,
  blockedBy: 'iban_change_pending',
  ibanPending: 'CH5604835012345678009',
};
const HELD: PayableItem = { ...ITEM, billId: 'vb_4', vendorId: 'c_halt', vendorName: 'Haltestelle Test AG', batchable: false, blockedBy: 'bill_on_hold', holdReason: 'Lieferung unvollständig' };
const EUR_BILL: PayableItem = { ...ITEM, billId: 'vb_eur', vendorId: 'c_euro', vendorName: 'Eurofictiva SARL', currency: 'EUR', amountMinor: 99900 };

const CHF_ACCOUNT = { id: 'ba_chf', currency: 'CHF', name: 'Hauptkonto CHF', iban: 'CH9300762011623852957', receiveOnly: false, archived: false };

function batchOf(id: string, status: string, items: PayableItem[], executionDate = '2026-08-20') {
  return {
    id,
    bankAccountId: 'ba_chf',
    executionDate,
    status,
    ctrlSumMinor: status === 'draft' ? null : items.reduce((n, i) => n + i.amountMinor, 0),
    nbOfTxs: status === 'draft' ? null : items.length,
    msgId: null,
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    currency: items[0]?.currency ?? null,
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
      partial: false,
      newIban: false,
    })),
  };
}

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const refuse = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

type Call = { action: string; input: Record<string, unknown> };

function world(
  over: Record<string, (input: Record<string, unknown>) => RestResponse | undefined> = {},
  payable: PayableItem[] = [ITEM, SECOND],
) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    const i = input as Record<string, unknown>;
    calls.push({ action, input: i });
    const own = over[action]?.(i);
    if (own !== undefined) return own;
    if (action === 'list_payable') return ok({ items: payable, total: payable.length, baseCurrency: 'CHF' });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [CHF_ACCOUNT] });
    if (action === 'list_payment_batches') return ok({ batches: [], total: 0 });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, of: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function mount(transport: Transport, route = '/creditor-payments', held: readonly string[] = [CAP.pay, CAP.post, CAP.manageMasterData]) {
  render(
    <MemoryRouter initialEntries={[route]}>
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
  ok({ batchId: batch.id, xmlBase64: btoa('<Document/>'), filename: `pain001-${batch.id}.xml`, valid: true, transmitted: false, reason: 'no_channel', batch });

beforeEach(() => {
  installMemoryStorage();
});

describe('US-A18.6: the runs list (Fehler kr-pay-batches)', () => {
  it('an empty history says "Noch kein Zahlungslauf."', async () => {
    mount(world().transport);
    expect(await screen.findByText('Noch kein Zahlungslauf.')).toBeInTheDocument();
  });

  it('a run named on the link (from the Kreditoren row "im Lauf") opens in place after a reload', async () => {
    const run = batchOf('pb_gen', 'generated', [ITEM, SECOND]);
    mount(world({ list_payment_batches: () => ok({ batches: [run], total: 1 }) }).transport, '/creditor-payments?run=pb_gen');
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    // The name shows on the row and again as the remove glyph's context, so it is found at least once.
    expect(within(items).getAllByText('Synthetica AG').length).toBeGreaterThan(0);
    expect(within(items).getAllByText('Probewerk GmbH').length).toBeGreaterThan(0);
  });

  it('a bill comes out of a DRAFT run at once; the rest stays a run and opens in place', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_draft', 'draft', [ITEM, SECOND]);
    const rest = batchOf('pb_rest', 'draft', [SECOND]);
    let removed = false;
    const w = world({
      list_payment_batches: () => ok({ batches: removed ? [rest] : [run], total: 1 }),
      remove_payment_batch_item: () => {
        removed = true;
        return ok({ discardedBatchId: 'pb_draft', batchId: 'pb_rest', removedVendorBillId: 'vb_1', batch: rest });
      },
    });
    mount(w.transport, '/creditor-payments?run=pb_draft');
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    const [first] = within(items).getAllByRole('button', { name: /Aus dem Lauf nehmen/ });
    await user.click(first as HTMLElement);
    await waitFor(() => expect(w.of('remove_payment_batch_item')).toHaveLength(1));
    expect(w.of('remove_payment_batch_item')[0]).toMatchObject({ workspaceId: 'ws_test', batchId: 'pb_draft', vendorBillId: 'vb_1' });
    expect(w.of('remove_payment_batch_item')[0]).not.toHaveProperty('confirmation');
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Zahlungen im Lauf' })).queryByText('Synthetica AG')).not.toBeInTheDocument());
  });

  it('a bill the address once named stays unticked after it was taken out of its run', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_draft', 'draft', [ITEM, SECOND]);
    const rest = batchOf('pb_rest', 'draft', [SECOND]);
    let removed = false;
    const w = world({
      list_payable: () => {
        const items = [{ ...ITEM, alreadyBatchedInto: removed ? null : 'pb_draft' }, { ...SECOND, alreadyBatchedInto: 'pb_draft' }];
        return ok({ items, total: items.length, baseCurrency: 'CHF' });
      },
      list_payment_batches: () => ok({ batches: removed ? [rest] : [run], total: 1 }),
      remove_payment_batch_item: () => {
        removed = true;
        return ok({ discardedBatchId: 'pb_draft', batchId: 'pb_rest', removedVendorBillId: 'vb_1', batch: rest });
      },
    });
    mount(w.transport, '/creditor-payments?pick=vb_1');
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    const reads = w.of('list_payable').length;
    await user.click(within(items).getAllByRole('button', { name: /Aus dem Lauf nehmen/ })[0] as HTMLElement);
    await waitFor(() => expect(w.of('list_payable').length).toBeGreaterThan(reads));
    const box = await waitFor(() => within(screen.getAllByText('Synthetica AG').map((el) => el.closest('tr')).find((tr) => tr !== null) as HTMLElement).getByRole('checkbox'));
    expect(box).toBeEnabled();
    expect(box).not.toBeChecked();
  });

  it('a bill comes out of a GENERATED run only after the question, with confirmation', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_gen', 'generated', [ITEM, SECOND]);
    const w = world({
      list_payment_batches: () => ok({ batches: [run], total: 1 }),
      remove_payment_batch_item: () => ok({ discardedBatchId: 'pb_gen', batchId: 'pb_new', removedVendorBillId: 'vb_1' }),
    });
    mount(w.transport, '/creditor-payments?run=pb_gen');
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    const [first] = within(items).getAllByRole('button', { name: /Aus dem Lauf nehmen/ });
    await user.click(first as HTMLElement);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Die Datei dieses Laufs gilt danach nicht mehr. Lade nur die neue hoch.')).toBeInTheDocument();
    expect(w.of('remove_payment_batch_item')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Herausnehmen' }));
    await waitFor(() => expect(w.of('remove_payment_batch_item')).toHaveLength(1));
    expect(w.of('remove_payment_batch_item')[0]).toMatchObject({ batchId: 'pb_gen', vendorBillId: 'vb_1', confirmation: true });
  });
});

describe('US-A18.18: a run held for a second person', () => {
  it('needs_release is said in words and offers "Lauf freigeben"; release_by_creator reads as its own refusal', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_big', 'draft', [ITEM]);
    const w = world({
      list_payment_batches: () => ok({ batches: [run], total: 1 }),
      generate_pain001: () => refuse('needs_release', { batchId: 'pb_big' }),
      release_payment_batch: () => refuse('release_by_creator', { batchId: 'pb_big' }),
    });
    mount(w.transport, '/creditor-payments?run=pb_big');
    await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    await user.click(screen.getByRole('button', { name: 'Datei erzeugen' }));
    expect(await screen.findByText('Dieser Lauf braucht die Freigabe einer zweiten Person, bevor die Datei entsteht.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Lauf freigeben' }));
    await waitFor(() => expect(w.of('release_payment_batch')[0]).toMatchObject({ workspaceId: 'ws_test', batchId: 'pb_big' }));
    expect(
      await screen.findByText('Wer den Lauf erstellt hat, gibt ihn nicht selbst frei. Eine zweite Person gibt frei.'),
    ).toBeInTheDocument();
  });
});

describe('US-A18.8: the execution date (Fehler kr-pay-exec-date)', () => {
  it('a date the engine moved to the next banking day is said as a hint, never an error', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_1', 'generated', [ITEM], '2026-11-30');
    const w = world({
      create_payment_batch: () => ok({ batchId: 'pb_1', batch, executionDateMoved: { from: '2026-11-28', to: '2026-11-30', system: 'SIC' } }),
      generate_pain001: () => generated(batch),
    });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText('Nächster Bankwerktag: 30.11.2026')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('execution_date_past reads as a refusal in words, naming the date', async () => {
    const user = userEvent.setup();
    const w = world({ create_payment_batch: () => refuse('execution_date_past', { executionDate: '2026-01-05', today: '2026-11-25' }) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText('Das Ausführungsdatum 05.01.2026 liegt in der Vergangenheit. Wähl heute oder später.')).toBeInTheDocument();
  });
});

describe('US-A18.23: the open credit notes of the suppliers in a run', () => {
  const NOTES = [
    { vendorCreditId: 'vcred_1', vendorName: 'Synthetica AG', vendorReference: 'GS-17', creditDate: '2026-11-10', openMinor: 20000, currency: 'CHF' },
    { vendorCreditId: 'vcred_2', vendorName: 'Synthetica AG', vendorReference: null, creditDate: '2026-11-12', openMinor: 500, currency: 'CHF' },
  ];
  const said = /^Offene Gutschriften: Synthetica AG, GS-17 vom 10\.11\.2026, CHF\s200\.00; Synthetica AG, vom 12\.11\.2026, CHF\s5\.00$/;

  it('are named under the run just made and under an opened run', async () => {
    const user = userEvent.setup();
    const batch = { ...batchOf('pb_1', 'generated', [ITEM], '2026-11-30'), openCreditNotes: NOTES };
    const made = world({ create_payment_batch: () => ok({ batchId: 'pb_1', batch }), generate_pain001: () => generated(batch) });
    mount(made.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    cleanup();
    mount(world({ list_payment_batches: () => ok({ batches: [batch], total: 1 }) }).transport, '/creditor-payments?run=pb_1');
    expect(await screen.findByText(said)).toBeInTheDocument();
  });

  it('nothing is said when the run names none', async () => {
    const run = { ...batchOf('pb_2', 'generated', [ITEM], '2026-11-30'), openCreditNotes: [] };
    mount(world({ list_payment_batches: () => ok({ batches: [run], total: 1 }) }).transport, '/creditor-payments?run=pb_2');
    await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(screen.queryByText(/Offene Gutschriften/)).not.toBeInTheDocument();
  });
});

describe('US-A18.24: a run that set credit notes off', () => {
  const RUN = {
    ...batchOf('pb_1', 'generated', [{ ...ITEM, amountMinor: 88100 }], '2026-11-30'),
    setOffs: [
      { applicationId: 'a1', creditReference: 'GS-17', creditDate: '2026-11-10', vendorBillId: 'vb_1', vendorName: 'Synthetica AG', amountMinor: 20000 },
      { applicationId: 'a2', creditReference: null, creditDate: '2026-11-12', vendorBillId: 'vb_2', vendorName: 'Probewerk GmbH', amountMinor: 35050 },
      // Taken back, and of a voided credit: neither is said any more.
      { applicationId: 'a3', creditReference: 'GS-18', creditDate: '2026-11-12', vendorBillId: 'vb_1', vendorName: 'Synthetica AG', amountMinor: 100, releasedOn: '2026-11-20' },
      { applicationId: 'a4', creditReference: 'GS-19', creditDate: '2026-11-12', vendorBillId: 'vb_1', vendorName: 'Synthetica AG', amountMinor: 100, voidedOn: '2026-11-20' },
    ],
    coveredBills: [{ vendorBillId: 'vb_2', vendorName: 'Probewerk GmbH', vendorReference: 'PW-9', currency: 'CHF', amountMinor: 35050 }],
    skontoNotTaken: [{ vendorBillId: 'vb_1', skontoMinor: 2162, vendorReference: 'SY-1' }],
    openPrepayments: [{ prepaymentId: 'p1', vendorName: 'Synthetica AG', date: '2026-11-02', openMinor: 5000, currency: 'CHF' }],
  };

  it('says what was set off, what is covered, what Skonto fell away; the covered bill can be taken out', async () => {
    const user = userEvent.setup();
    const w = world({ list_payment_batches: () => ok({ batches: [{ ...RUN, status: 'draft' }], total: 1 }), remove_payment_batch_item: () => ok({}) });
    mount(w.transport, '/creditor-payments?run=pb_1');
    // Each credit stands on the line of its bill; one taken back or voided is not said.
    const lines = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(within(lines).getAllByRole('listitem').map((l) => [...l.children].slice(1, 3).map((part) => part.textContent?.replace(/\s+/g, ' ')))).toEqual([
      ['Synthetica AG GS-17 vom 10.11.2026 CHF -200.00 · •••• 2957', 'CHF 881.00'],
      ['Probewerk GmbH PW-9, Gutschrift ohne Nummer vom 12.11.2026 CHF -350.50', 'CHF 0.00'],
    ]);
    expect(screen.getByText(/^Skonto nicht abgezogen: SY-1, CHF\s21\.62$/)).toBeInTheDocument();
    expect(screen.getByText(/^Offene Anzahlungen: Synthetica AG, vom 02\.11\.2026, CHF\s50\.00$/)).toBeInTheDocument();
    const covered = within(lines).getAllByRole('listitem')[1] as HTMLElement;
    expect(within(covered).getByText(/^CHF\s0\.00$/)).toBeInTheDocument();
    await user.click(within(covered).getByRole('button'));
    await waitFor(() => expect(w.of('remove_payment_batch_item')).toEqual([expect.objectContaining({ batchId: 'pb_1', vendorBillId: 'vb_2' })]));
  });

  it('nothing to transfer is said in words, and nothing else is offered', async () => {
    const user = userEvent.setup();
    const w = world({ create_payment_batch: () => refuse('nothing_to_transfer', { setOffs: [], coveredBillIds: ['vb_1'] }) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText('Die offenen Gutschriften decken alle gewählten Rechnungen. Es gibt nichts zu überweisen.')).toBeInTheDocument();
  });
});

describe('US-A18.9: a run from an account in another currency (Fehler kr-pay-debit-ccy)', () => {
  it('debit_currency_mismatch is said in words and offers the confirm; the retry sends confirmConversion with a new key', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_eur', 'generated', [EUR_BILL]);
    const w = world(
      {
        create_payment_batch: (input) =>
          input.confirmConversion === true
            ? ok({ batchId: 'pb_eur', batch })
            : refuse('debit_currency_mismatch', { runCurrency: 'EUR', accountCurrency: 'CHF', bankAccountId: 'ba_chf' }),
        generate_pain001: () => generated(batch),
      },
      [EUR_BILL],
    );
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Eurofictiva SARL/ }));
    // No account in EUR: the person picks the CHF account on purpose.
    await user.click(screen.getByLabelText('Belastungskonto'));
    await user.click(await screen.findByRole('option', { name: 'Hauptkonto CHF' }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(
      await screen.findByText(
        'Ein Lauf in EUR von einem Konto in CHF: wähl ein Konto in EUR, oder bestätige, dass die Bank umrechnet.',
      ),
    ).toBeInTheDocument();
    expect(w.of('create_payment_batch')[0]).not.toHaveProperty('confirmConversion');
    await user.click(screen.getByRole('button', { name: 'Bank rechnet in EUR um: trotzdem erstellen' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(2));
    const [first, second] = w.of('create_payment_batch');
    expect(second).toMatchObject({ confirmConversion: true, itemIds: ['vb_eur'], bankAccountId: 'ba_chf' });
    expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
    expect(await screen.findByText('Noch nicht bezahlt')).toBeInTheDocument();
  });
});

describe('US-A18.12: a part payment in the run (kr-pay-partial)', () => {
  it('parsePart takes a part from one Rappen up to the open amount, and nothing else', () => {
    expect(parsePart('540.50', 120000)).toBe(54050);
    expect(parsePart("1'200", 120000)).toBe(120000);
    expect(parsePart('1200.01', 120000)).toBeNull();
    expect(parsePart('0', 120000)).toBeNull();
    expect(parsePart('abc', 120000)).toBeNull();
  });

  it('a typed part is sent as items with its amount, the full bill by id, and the total follows', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_1', 'generated', [ITEM, SECOND]);
    const w = world({ create_payment_batch: () => ok({ batchId: 'pb_1', batch }), generate_pain001: () => generated(batch) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    const part = screen.getByRole('textbox', { name: 'Betrag für Synthetica AG' });
    expect(part).toHaveValue('1200.00');
    await user.clear(part);
    await user.type(part, '500');
    expect(screen.getByText('Ausgewählter Betrag').parentElement).toHaveTextContent("CHF 850.50");
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(1));
    expect(w.of('create_payment_batch')[0]).toMatchObject({
      itemIds: ['vb_2'],
      items: [{ vendorBillId: 'vb_1', amountMinor: 50000 }],
    });
  });

  it('a part above the open amount holds the run', async () => {
    const user = userEvent.setup();
    mount(world().transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    const part = screen.getByRole('textbox', { name: 'Betrag für Synthetica AG' });
    await user.clear(part);
    await user.type(part, '5000');
    expect(part).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeDisabled();
  });
});

describe('US-A18.11 and US-A18.13: what keeps a bill out of the run, and its way back', () => {
  it('a held bill says "Gesperrt" and cannot be ticked', async () => {
    mount(world({}, [ITEM, HELD]).transport);
    const row = (await screen.findByText('Haltestelle Test AG')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Gesperrt')).toBeInTheDocument();
    expect(within(row).getByRole('checkbox')).toBeDisabled();
  });

  it('a waiting IBAN is shown beside the one runs pay, and Bestätigen sends confirm_creditor_iban', async () => {
    const user = userEvent.setup();
    const w = world(
      {
        get_creditor_bank_profile: () =>
          ok({ bankProfile: { vendorId: 'c_neu', iban: 'CH9300762011623852957', confirmed: true, pendingIban: 'CH5604835012345678009', history: [] } }),
        confirm_creditor_iban: () => ok({ vendorId: 'c_neu', confirmed: true }),
      },
      [ITEM, PENDING],
    );
    mount(w.transport);
    const row = (await screen.findByText('Neuland Muster AG')).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'IBAN prüfen' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('CH5604835012345678009')).toBeInTheDocument();
    expect(within(dialog).getByText('CH9300762011623852957')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Bestätigen' }));
    await waitFor(() => expect(w.of('confirm_creditor_iban')).toHaveLength(1));
    // The IBAN decided is the one the person saw (the waiting one), so another arriving meanwhile is refused.
    expect(w.of('confirm_creditor_iban')[0]).toMatchObject({
      workspaceId: 'ws_test',
      vendorId: 'c_neu',
      iban: 'CH5604835012345678009',
      confirm: true,
    });
  });

  it('iban_changed (another IBAN arrived meanwhile) reads as a refusal in words', async () => {
    const user = userEvent.setup();
    const w = world(
      {
        get_creditor_bank_profile: () =>
          ok({ bankProfile: { vendorId: 'c_neu', iban: 'CH9300762011623852957', confirmed: true, pendingIban: 'CH5604835012345678009', history: [] } }),
        confirm_creditor_iban: () => refuse('iban_changed', { vendorId: 'c_neu' }),
      },
      [PENDING],
    );
    mount(w.transport);
    const row = (await screen.findByText('Neuland Muster AG')).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'IBAN prüfen' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('CH5604835012345678009');
    await user.click(within(dialog).getByRole('button', { name: 'Bestätigen' }));
    expect(await within(dialog).findByText('Inzwischen wartet eine andere IBAN. Schliess und prüf sie neu.')).toBeInTheDocument();
  });

  it('Verwerfen keeps the old IBAN (confirm:false)', async () => {
    const user = userEvent.setup();
    const w = world(
      {
        get_creditor_bank_profile: () =>
          ok({ bankProfile: { vendorId: 'c_neu', iban: 'CH9300762011623852957', confirmed: true, pendingIban: 'CH5604835012345678009', history: [] } }),
        confirm_creditor_iban: () => ok({ vendorId: 'c_neu', confirmed: false }),
      },
      [PENDING],
    );
    mount(w.transport);
    const row = (await screen.findByText('Neuland Muster AG')).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'IBAN prüfen' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('CH5604835012345678009');
    await user.click(within(dialog).getByRole('button', { name: 'Verwerfen' }));
    await waitFor(() =>
      expect(w.of('confirm_creditor_iban')[0]).toMatchObject({ vendorId: 'c_neu', iban: 'CH5604835012345678009', confirm: false }),
    );
  });
});
