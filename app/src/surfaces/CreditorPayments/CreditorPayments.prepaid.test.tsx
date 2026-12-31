// A47 US-A47.9: a run that would pay a bill beside an open Anzahlung asks a person first. All names invented.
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
import { type PayableItem } from './model';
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

const PREPAID = {
  batchId: 'pb_1',
  bills: [
    {
      vendorBillId: 'vb_1',
      vendorReference: 'SY-1',
      vendorName: 'Synthetica AG',
      amountMinor: 120000,
      currency: 'CHF',
      prepayments: [{ supplierPrepaymentId: 'sp_1', date: '2026-07-03', openMinor: 45000, currency: 'CHF' }],
    },
  ],
  prepaymentIds: ['sp_1'],
};
const WORDS = /Synthetica AG \(CHF 450\.00, 03\.07\.2026\)/;

/** The engine's answer: the question until the Anzahlung is named as seen. */
const asked = (batch: ReturnType<typeof batchOf>) => (input: Record<string, unknown>) =>
  input.seenPrepaymentIds === undefined ? refuse('prepayment_open', PREPAID) : generated(batch);

describe('US-A47.9: a bill with an open Anzahlung in the run', () => {
  it('making the run opens it with the question; the file is made only once a person goes on', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_1', 'draft', [ITEM]);
    let made = false;
    const w = world({
      list_payment_batches: () => ok({ batches: made ? [run] : [], total: made ? 1 : 0 }),
      create_payment_batch: () => {
        made = true;
        return ok({ batchId: 'pb_1', batch: run });
      },
      generate_pain001: asked(run),
    }, [ITEM]);
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(w.of('generate_pain001')).toHaveLength(1);
    expect(w.of('generate_pain001')[0]).not.toHaveProperty('seenPrepaymentIds');

    await user.click(screen.getByRole('button', { name: 'Trotzdem bezahlen' }));
    await waitFor(() => expect(w.of('generate_pain001')).toHaveLength(2));
    expect(w.of('generate_pain001')[1]).toMatchObject({ batchId: 'pb_1', seenPrepaymentIds: ['sp_1'] });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Trotzdem bezahlen' })).not.toBeInTheDocument());
    expect(w.of('create_payment_batch')).toHaveLength(1);
  });

  it('a draft run asks when its file is wanted, and offers no way on before', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_1', 'draft', [ITEM]);
    const w = world({ list_payment_batches: () => ok({ batches: [run], total: 1 }), generate_pain001: asked(run) });
    mount(w.transport, '/creditor-payments?run=pb_1');
    await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(screen.queryByRole('button', { name: 'Trotzdem bezahlen' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Datei erzeugen' }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Trotzdem bezahlen' }));
    await waitFor(() => expect(w.of('generate_pain001')[1]).toMatchObject({ seenPrepaymentIds: ['sp_1'] }));
  });

  it('the bill taken out of the run takes the question and the way on with it', async () => {
    const user = userEvent.setup();
    const run = batchOf('pb_1', 'draft', [ITEM, SECOND]);
    const rest = batchOf('pb_2', 'draft', [SECOND]);
    let removed = false;
    const w = world({
      list_payment_batches: () => ok({ batches: [removed ? rest : run], total: 1 }),
      generate_pain001: asked(run),
      remove_payment_batch_item: () => {
        removed = true;
        return ok({ discardedBatchId: 'pb_1', batchId: 'pb_2', removedVendorBillId: 'vb_1', batch: rest });
      },
    });
    mount(w.transport, '/creditor-payments?run=pb_1');
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    await user.click(screen.getByRole('button', { name: 'Datei erzeugen' }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    await user.click(within(items).getAllByRole('button', { name: /Aus dem Lauf nehmen/ })[0] as HTMLElement);
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Zahlungen im Lauf' })).queryByText('Synthetica AG')).not.toBeInTheDocument());
    expect(screen.queryByText(WORDS)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Trotzdem bezahlen' })).not.toBeInTheDocument();
  });

  it('one press, two runs: the one that waits for a word stands open, not the one that is made', async () => {
    const user = userEvent.setup();
    const EURO: PayableItem = { ...ITEM, billId: 'vb_eur', vendorName: 'Eurofictiva SARL', currency: 'EUR' };
    const chf = batchOf('pb_chf', 'generated', [SECOND]);
    const eur = batchOf('pb_1', 'draft', [EURO]);
    let made = false;
    const w = world({
      list_payable: () => ok({ items: [SECOND, EURO], total: 2, baseCurrency: 'CHF' }),
      list_bank_accounts: () => ok({ bankAccounts: [CHF_ACCOUNT, { ...CHF_ACCOUNT, id: 'ba_eur', currency: 'EUR', name: 'Konto EUR' }] }),
      list_payment_batches: () => ok({ batches: made ? [chf, eur] : [], total: made ? 2 : 0 }),
      create_payment_batch: (input) => {
        made = true;
        return input.bankAccountId === 'ba_chf' ? ok({ batchId: 'pb_chf', batch: { ...chf, status: 'draft' } }) : ok({ batchId: 'pb_1', batch: eur });
      },
      generate_pain001: (input) => (input.batchId === 'pb_chf' ? generated(chf) : asked(eur)(input)),
    });
    mount(w.transport);
    for (const name of [/Probewerk GmbH/, /Eurofictiva SARL/]) await user.click(await screen.findByRole('checkbox', { name }));
    await user.click(await screen.findByRole('button', { name: '2 pain.001 generieren' }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Trotzdem bezahlen' }));
    await waitFor(() => expect(w.of('generate_pain001').at(-1)).toMatchObject({ batchId: 'pb_1', seenPrepaymentIds: ['sp_1'] }));
  });

  it('a discarded run takes its question with it', async () => {
    const user = userEvent.setup();
    let status = 'draft';
    const w = world({
      list_payment_batches: () => ok({ batches: [batchOf('pb_1', status, [ITEM])], total: 1 }),
      generate_pain001: asked(batchOf('pb_1', 'draft', [ITEM])),
      discard_payment_batch: () => {
        status = 'discarded';
        return ok({ batchId: 'pb_1', status });
      },
    });
    mount(w.transport, '/creditor-payments?run=pb_1');
    await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    await user.click(screen.getByRole('button', { name: 'Datei erzeugen' }));
    expect(await screen.findByText(WORDS)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Verwerfen' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Verwerfen' }));
    await waitFor(() => expect(w.of('discard_payment_batch')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(WORDS)).not.toBeInTheDocument());
  });
});
