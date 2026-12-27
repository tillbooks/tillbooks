/**
 * D237 round 2 on the payment run: the run item's net Skonto (A48, kr-pay-skonto) and the bank's
 * pain.002 status report (US-A18.16). Asserted on the values sent and the words shown. Every supplier
 * and IBAN is invented; the IBAN is the published sample `CH9300762011623852957`.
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
import { parseStatusAnswer } from './StatusReport';
import type { PayableItem } from './model';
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

function batchOf(id: string, status: string, items: (PayableItem & { skontoMinor?: number })[]) {
  return {
    id,
    bankAccountId: 'ba_chf',
    executionDate: '2026-08-20',
    status,
    ctrlSumMinor: items.reduce((n, i) => n + i.amountMinor, 0),
    nbOfTxs: items.length,
    msgId: 'MSG-TEST-1',
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    currency: 'CHF',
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
      skontoMinor: i.skontoMinor ?? 0,
    })),
  };
}

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
const refuse = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

function world(over: Record<string, (input: Record<string, unknown>) => RestResponse | undefined> = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    const i = input as Record<string, unknown>;
    calls.push({ action, input: i });
    const own = over[action]?.(i);
    if (own !== undefined) return own;
    if (action === 'list_payable') return ok({ items: [ITEM, SECOND], total: 2, baseCurrency: 'CHF' });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [CHF_ACCOUNT] });
    if (action === 'list_payment_batches') return ok({ batches: [], total: 0 });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, of: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

const CAPS: Capabilities = {
  whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: [CAP.pay, CAP.post] },
  can: (c) => c === CAP.pay || c === CAP.post || c === CAP.manageMasterData,
  refresh: () => undefined,
};

function mount(transport: Transport) {
  render(
    <MemoryRouter initialEntries={['/creditor-payments']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={CAPS}>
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

describe('A48: the run item’s net Skonto', () => {
  it('a typed Skonto travels as items with skontoMinor and no amount, the other bill by id', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_1', 'generated', [ITEM, SECOND]);
    const w = world({ create_payment_batch: () => ok({ batchId: 'pb_1', batch }), generate_pain001: () => generated(batch) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    await user.type(screen.getByRole('textbox', { name: 'Skonto netto für Synthetica AG' }), '24');
    // The total is before Skonto, and says so behind its (i).
    expect(screen.getByRole('button', { name: 'Skonto' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(1));
    const sent = w.of('create_payment_batch')[0] ?? {};
    expect(sent).toMatchObject({ itemIds: ['vb_2'], items: [{ vendorBillId: 'vb_1', skontoMinor: 2400 }] });
    expect((sent.items as Record<string, unknown>[])[0]).not.toHaveProperty('amountMinor');
  });

  it('a closed window reads in words and offers the reason field; the next Generate sends skontoReason', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_2', 'generated', [ITEM]);
    let creates = 0;
    const w = world({
      create_payment_batch: () =>
        ++creates === 1
          ? refuse('skonto_window_closed', { field: 'skontoMinor', vendorBillId: 'vb_1', untilDate: '2026-07-20', paymentDate: '2026-08-20' })
          : ok({ batchId: 'pb_2', batch }),
      generate_pain001: () => generated(batch),
    });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.type(screen.getByRole('textbox', { name: 'Skonto netto für Synthetica AG' }), '24');
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText(/Skonto-Frist ist am 20\.07\.2026 abgelaufen/)).toBeInTheDocument();
    const reason = screen.getByLabelText(/Grund für den Skonto nach Ablauf der Frist \(Synthetica AG\)/);
    await user.type(reason, 'Lieferant gewährt ihn schriftlich');
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(2));
    expect(w.of('create_payment_batch')[1]).toMatchObject({
      items: [{ vendorBillId: 'vb_1', skontoMinor: 2400, skontoReason: 'Lieferant gewährt ihn schriftlich' }],
    });
    // A new question, so a new key.
    expect(w.of('create_payment_batch')[1]?.idempotencyKey).not.toBe(w.of('create_payment_batch')[0]?.idempotencyKey);
  });

  it.each([
    ['skonto_above_terms', /höher, als die Skonto-Bedingung/],
    ['skonto_needs_full_settlement', /Ein Skonto schliesst die Rechnung/],
  ])('invalid_input %s reads in words', async (reason, words) => {
    const user = userEvent.setup();
    const w = world({ create_payment_batch: () => refuse('invalid_input', { field: 'allocations[0].skontoMinor', reason }) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.type(screen.getByRole('textbox', { name: 'Skonto netto für Synthetica AG' }), '500');
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('a Skonto above the open amount holds the run', async () => {
    const user = userEvent.setup();
    mount(world().transport);
    await user.click(await screen.findByRole('checkbox', { name: /Probewerk GmbH/ }));
    await user.type(screen.getByRole('textbox', { name: 'Skonto netto für Probewerk GmbH' }), '999');
    expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeDisabled();
  });

  it('a run item shows the Skonto it takes', async () => {
    const run = batchOf('pb_s', 'generated', [{ ...ITEM, amountMinor: 117406, skontoMinor: 2400 }]);
    mount(world({ list_payment_batches: () => ok({ batches: [run], total: 1 }) }).transport);
    await userEvent.click(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ }));
    const items = await screen.findByRole('list', { name: 'Zahlungen im Lauf' });
    expect(within(items).getByText(/Skonto CHF 24\.00/)).toBeInTheDocument();
  });
});

describe('US-A18.16: Statusbericht einlesen', () => {
  const run = batchOf('pb_gen', 'generated', [ITEM, SECOND]);

  it('sends the file as contentBase64 and says per bill what happened and the bank’s reason', async () => {
    const w = world({
      list_payment_batches: () => ok({ batches: [run], total: 1 }),
      import_pain002: () =>
        ok({
          reportId: 'pstr_1',
          batchId: 'pb_gen',
          groupStatus: 'PART',
          rejected: 1,
          actions: [{ vendorBillId: 'vb_2', action: 'taken_out_of_run', reason: 'AC01', newBatchId: 'pb_new' }],
        }),
    });
    mount(w.transport);
    const input = await screen.findByLabelText('Statusbericht einlesen');
    await userEvent.upload(input, new File(['<Document>pain.002</Document>'], 'status.xml', { type: 'application/xml' }));
    await waitFor(() => expect(w.of('import_pain002')).toHaveLength(1));
    const sent = w.of('import_pain002')[0] ?? {};
    expect(atob(String(sent.contentBase64))).toBe('<Document>pain.002</Document>');
    expect(typeof sent.idempotencyKey).toBe('string');
    expect(await screen.findByText('Die Bank hat 1 Zahlungen abgelehnt.')).toBeInTheDocument();
    const actions = screen.getByRole('list', { name: 'Was TILL mit den abgelehnten Zahlungen gemacht hat' });
    expect(within(actions).getByText('Probewerk GmbH')).toBeInTheDocument();
    expect(within(actions).getByText('aus dem Lauf genommen')).toBeInTheDocument();
    expect(within(actions).getByText('Kontonummer falsch (AC01)')).toBeInTheDocument();
  });

  it('already_imported reads in words', async () => {
    const w = world({
      list_payment_batches: () => ok({ batches: [run], total: 1 }),
      import_pain002: () => refuse('already_imported', { reportId: 'pstr_1', batchId: 'pb_gen' }),
    });
    mount(w.transport);
    const input = await screen.findByLabelText('Statusbericht einlesen');
    await userEvent.upload(input, new File(['<Document/>'], 'status.xml', { type: 'application/xml' }));
    expect(await screen.findByText('Dieser Statusbericht ist schon eingelesen.')).toBeInTheDocument();
  });

  it('parseStatusAnswer keeps the engine’s actions and drops what it cannot read', () => {
    expect(parseStatusAnswer({ rejected: 0, actions: [] })).toEqual({ groupStatus: null, rejected: 0, actions: [] });
    expect(parseStatusAnswer({ rejected: 1, actions: [{ vendorBillId: 'vb_1', action: 'run_discarded', reason: null }, { action: 'x' }] })?.actions).toEqual([
      { vendorBillId: 'vb_1', action: 'run_discarded', reason: null },
    ]);
    expect(parseStatusAnswer({ actions: [] })).toBeNull();
  });
});

describe('kr-pay-remittance: das Zahlungsavis eines Laufs', () => {
  it('a generated run reads payment_batch_remittance and shows each supplier\'s total and text', async () => {
    const run = batchOf('pb_gen', 'generated', [ITEM]);
    const w = world({
      list_payment_batches: () => ok({ batches: [run], total: 1 }),
      payment_batch_remittance: () =>
        ok({
          batchId: 'pb_gen',
          status: 'generated',
          advices: [{ vendorId: 'c_synth', creditorName: 'Synthetica AG', currency: 'CHF', totalMinor: 120000, text: 'Guten Tag\n\nRechnung SY-1: CHF 1\'200.00' }],
        }),
    });
    mount(w.transport);
    await userEvent.click(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Mehr zum Lauf vom/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Zahlungsavis' }));
    await waitFor(() => expect(w.of('payment_batch_remittance')).toHaveLength(1));
    expect(w.of('payment_batch_remittance')[0]).toMatchObject({ batchId: 'pb_gen' });
    const list = await screen.findByRole('list', { name: 'Zahlungsavis' });
    expect(within(list).getAllByText('Synthetica AG').length).toBeGreaterThan(0);
    expect(within(list).getByText(/Rechnung SY-1/)).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Avis kopieren' })).toBeInTheDocument();
  });

  it('a draft run offers no advice', async () => {
    const w = world({ list_payment_batches: () => ok({ batches: [batchOf('pb_d', 'draft', [ITEM])], total: 1 }) });
    mount(w.transport);
    await userEvent.click(await screen.findByRole('button', { name: /^Lauf vom 20\.08\.2026/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Mehr zum Lauf vom/ }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Lauf verwerfen']);
  });
});

describe('kr-pay-date-per-bill: ein Ausführungsdatum pro Rechnung', () => {
  const setting = (value: string) => () => ok({ setting: { key: 'creditor_payments.date_per_bill', value } });

  it('on: a typed date travels as items with executionDate, the other bill by id', async () => {
    const user = userEvent.setup();
    const batch = batchOf('pb_1', 'generated', [ITEM, SECOND]);
    const w = world({ settings_get: setting('on'), create_payment_batch: () => ok({ batchId: 'pb_1', batch }), generate_pain001: () => generated(batch) });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    const date = await screen.findByLabelText('Ausführungsdatum für Synthetica AG');
    await user.type(date, '2026-08-27');
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(1));
    expect(w.of('create_payment_batch')[0]).toMatchObject({ itemIds: ['vb_2'], items: [{ vendorBillId: 'vb_1', executionDate: '2026-08-27' }] });
  });

  it('off: no date column', async () => {
    const user = userEvent.setup();
    const w = world({ settings_get: setting('off') });
    mount(w.transport);
    await user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
    await waitFor(() => expect(w.of('settings_get').filter((call) => call.key === 'creditor_payments.date_per_bill')).toHaveLength(1));
    expect(screen.queryByLabelText('Ausführungsdatum für Synthetica AG')).not.toBeInTheDocument();
  });
});
