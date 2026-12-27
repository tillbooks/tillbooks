/**
 * US-A18.25 («In the bar») and US-A18.26 («A step of the run»), the owner's picks of 25.12.2026, asserted on what the page
 * sends and shows. Every supplier and amount is invented; the IBAN is a published sample.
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

beforeEach(() => {
  installMemoryStorage();
});


/** The engine's receipt for what the bar shows. */
const SEEN = 'a1'.repeat(32);
const read = (over: Record<string, unknown> = {}) =>
  ok({
    currency: 'CHF', openCredits: 'apply', selectedMinor: 120000, setOffMinor: 120000, transferMinor: 0, coversAll: true,
    setOffs: [{ vendorCreditId: 'vc_1', vendorBillId: 'vb_1', amountMinor: 120000, vendorName: 'Synthetica AG', billReference: 'SY-1', creditReference: 'GS-17', creditDate: '2026-08-02' }],
    coveredBillIds: ['vb_1'], skontoNotTaken: [], creditsLeft: [{ vendorCreditId: 'vc_1', creditReference: 'GS-17', openMinor: 9470 }], previewSha256: SEEN, ...over,
  });
const SET_OFF = { applicationId: 'a1', vendorCreditId: 'vc_1', creditReference: 'GS-17', creditDate: '2026-08-02', vendorBillId: 'vb_1', vendorId: 'c_synth', vendorName: 'Synthetica AG', amountMinor: 120000, releasedOn: null, voidedOn: null };
const SETTLED = {
  ...batchOf('pb_s', 'set_off', []), currency: 'CHF', ctrlSumMinor: 0, nbOfTxs: 0, setOffMinor: 120000, setOffs: [SET_OFF],
  coveredBills: [{ vendorBillId: 'vb_1', vendorName: 'Synthetica AG', vendorReference: 'SY-1', currency: 'CHF', amountMinor: 120000 }],
  advice: { toSend: true, sentAt: null, sentBy: null },
};
const PART = { ...batchOf('pb_p', 'generated', [SECOND]), setOffMinor: 120000, setOffs: [SET_OFF], coveredBills: SETTLED.coveredBills, advice: SETTLED.advice, generatedAt: '2026-08-20T10:00:00.000Z' };
const runs = (...batches: unknown[]) => () => ok({ batches, total: batches.length });
const texts = () => ok({ batchId: 'pb_s', status: 'set_off', advices: [{ vendorId: 'c_synth', creditorName: 'Synthetica AG', currency: 'CHF', totalMinor: 0, text: 'Guten Tag, verrechnet mit Gutschrift GS-17' }] });
const tickOne = async (user: ReturnType<typeof userEvent.setup>) => user.click(await screen.findByRole('checkbox', { name: /Synthetica AG/ }));
const plain = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ');

describe('US-A18.25: the credits in the bar', () => {
  it('covered whole: the figures, the lines behind them, and «Verrechnen» sends setOffOnly and makes no file', async () => {
    const user = userEvent.setup();
    let settled = false;
    const w = world({
      preview_payment_batch: () => read(),
      create_payment_batch: () => { settled = true; return ok({ batchId: 'pb_s', batch: SETTLED }); },
      list_payment_batches: () => runs(...(settled ? [SETTLED] : []))(),
      discard_payment_batch: () => ok({ batchId: 'pb_s', batch: { ...SETTLED, status: 'discarded' } }),
    });
    mount(w.transport);
    await tickOne(user);
    const act = await screen.findByRole('button', { name: 'Verrechnen' });
    expect(w.of('preview_payment_batch')[0]).toMatchObject({ itemIds: ['vb_1'], bankAccountId: 'ba_chf' });
    expect(screen.queryByRole('button', { name: 'pain.001 generieren' })).toBeNull();
    expect([...document.querySelectorAll('.pay-cp-total')].map(plain)).toEqual(["Ausgewählter BetragCHF 1'200.00", "GutschriftenCHF -1'200.00", 'Zu überweisenCHF 0.00']);
    await user.click(screen.getByRole('button', { name: /^Gutschriften/ }));
    const card = await screen.findByRole('dialog', { name: 'Gutschriften' });
    expect(within(card).getAllByRole('listitem').map(plain)).toEqual(["Synthetica AG GS-17 an SY-1CHF 1'200.00", 'GS-17, noch offenCHF 94.70']);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(act);
    expect(await screen.findByText('1 Rechnung mit 1 Gutschrift verrechnet.')).toBeInTheDocument();
    // The run names the account the reading named, and sends the reading's receipt back.
    expect(w.of('create_payment_batch')).toEqual([expect.objectContaining({ itemIds: ['vb_1'], bankAccountId: 'ba_chf', setOffOnly: true, expectPreviewSha256: SEEN })]);
    expect(w.of('generate_pain001')).toHaveLength(0);
    expect(document.querySelector('.pay-cp-result')).toBeNull();
    // The list names it without an account, a count or a transfer.
    const row = (await screen.findByText('Verrechnet')).closest('tr') as HTMLElement;
    expect(plain(row)).not.toContain('Hauptkonto CHF');
    expect(plain(row)).toContain("CHF 1'200.00");
    // The undo takes the run back and puts the tick back.
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(w.of('discard_payment_batch')).toEqual([expect.objectContaining({ batchId: 'pb_s' })]));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Synthetica AG/ })).toBeChecked());
  });

  it('covered in part: the rest is transferred, by a file as before', async () => {
    const user = userEvent.setup();
    const w = world({ preview_payment_batch: () => read({ setOffMinor: 20000, transferMinor: 100000, coversAll: false }), create_payment_batch: () => refuse('period_locked') });
    mount(w.transport);
    await tickOne(user);
    expect(await screen.findByText('Zu überweisen')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    await waitFor(() => expect(w.of('create_payment_batch')).toHaveLength(1));
    expect(w.of('create_payment_batch')[0]).not.toHaveProperty('setOffOnly');
    expect(await screen.findByText('Der Monat ist gesperrt. Es wurde nichts geändert.')).toBeInTheDocument();
  });

  it('no credit, or a refused reading: the bar is the one of a run without credits', async () => {
    for (const answer of [() => read({ setOffMinor: 0, transferMinor: 120000, coversAll: false, setOffs: [] }), () => refuse('bill_on_hold')]) {
      const user = userEvent.setup();
      const w = world({ preview_payment_batch: answer });
      mount(w.transport);
      await tickOne(user);
      await waitFor(() => expect(w.of('preview_payment_batch').length).toBeGreaterThan(0));
      expect(screen.queryByText('Zu überweisen')).toBeNull();
      expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeEnabled();
      cleanup();
    }
  });

  it('a credit used meanwhile: nothing is written, the page says so and reads the credits again', async () => {
    const user = userEvent.setup();
    let moved = false;
    const w = world({
      preview_payment_batch: () => (moved ? read({ setOffMinor: 50000, transferMinor: 70000, coversAll: false }) : read()),
      create_payment_batch: () => { moved = true; return refuse('credits_do_not_cover'); },
    });
    mount(w.transport);
    await tickOne(user);
    await user.click(await screen.findByRole('button', { name: 'Verrechnen' }));
    expect(await screen.findByText('Die Gutschriften decken nicht mehr alle gewählten Rechnungen. Es wurde nichts verrechnet.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'pain.001 generieren' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: /Synthetica AG/ })).toBeChecked();
  });

  it('anything moved since the bar was read: the engine refuses the receipt, the page says so and reads again', async () => {
    const user = userEvent.setup();
    let moved = false;
    const w = world({
      preview_payment_batch: () => (moved ? read({ setOffMinor: 50000, transferMinor: 70000, coversAll: false, previewSha256: 'b2'.repeat(32) }) : read({ setOffMinor: 20000, transferMinor: 100000, coversAll: false })),
      create_payment_batch: () => { moved = true; return refuse('preview_stale'); },
    });
    mount(w.transport);
    await tickOne(user);
    await user.click(await screen.findByRole('button', { name: 'pain.001 generieren' }));
    expect(await screen.findByText('Seit der Anzeige hat sich etwas geändert. Es wurde nichts geschrieben, die Beträge sind neu gelesen.')).toBeInTheDocument();
    expect(w.of('create_payment_batch')[0]).toMatchObject({ expectPreviewSha256: SEEN });
    expect(w.of('create_payment_batch')[0]).not.toHaveProperty('setOffOnly');
    expect(w.of('generate_pain001')).toHaveLength(0);
    await waitFor(() => expect([...document.querySelectorAll('.pay-cp-total')].map(plain)).toContain("GutschriftenCHF -500.00"));
    expect(screen.getByRole('checkbox', { name: /Synthetica AG/ })).toBeChecked();
  });

  it('before the first reading is in, and when no reading comes at all, nothing is made unseen', async () => {
    const user = userEvent.setup();
    const w = world();
    // The first reading is still on its way: the button waits, a click makes nothing.
    mount((action, input) => (action === 'preview_payment_batch' ? new Promise(() => undefined) : w.transport(action, input)));
    await tickOne(user);
    const act = screen.getByRole('button', { name: 'pain.001 generieren' });
    expect(act).toBeDisabled();
    await user.click(act);
    expect(w.of('create_payment_batch')).toHaveLength(0);
    cleanup();
    // From a selection without credits to one whose reading is on its way: the same.
    const v = world({ preview_payment_batch: () => read({ setOffMinor: 0, transferMinor: 120000, coversAll: false, setOffs: [] }) });
    mount((action, input) => (action === 'preview_payment_batch' && (input as { itemIds: string[] }).itemIds.length === 2 ? new Promise(() => undefined) : v.transport(action, input)));
    await tickOne(user);
    await waitFor(() => expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeEnabled());
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeDisabled();
    cleanup();
    // The reading never arrives: the bar is the one without credits, and the run judges by itself.
    const d = world();
    mount((action, input) => (action === 'preview_payment_batch' ? Promise.reject(new Error('down')) : d.transport(action, input)));
    await tickOne(user);
    await waitFor(() => expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeEnabled());
    expect(screen.queryByText('Zu überweisen')).toBeNull();
  });

  it('«Bank rechnet um» waits for the reading as the main button does', async () => {
    const user = userEvent.setup();
    const w = world({ create_payment_batch: () => refuse('debit_currency_mismatch', { currency: 'CHF' }) });
    mount((action, input) =>
      action === 'preview_payment_batch' && (input as { itemIds: string[] }).itemIds.length === 2
        ? new Promise(() => undefined)
        : action === 'preview_payment_batch'
          ? Promise.resolve(read({ setOffMinor: 20000, transferMinor: 100000, coversAll: false }))
          : w.transport(action, input),
    );
    await tickOne(user);
    await waitFor(() => expect(screen.getByRole('button', { name: 'pain.001 generieren' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'pain.001 generieren' }));
    const confirm = await screen.findByRole('button', { name: /trotzdem erstellen/ });
    expect(confirm).toBeEnabled();
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(w.of('create_payment_batch')).toHaveLength(1);
  });

  it('while the next selection is read, nothing can be settled from the figures of the one before', async () => {
    const user = userEvent.setup();
    let release: (r: RestResponse) => void = () => undefined;
    const w = world({ preview_payment_batch: () => read() });
    mount((action, input) => (action === 'preview_payment_batch' && (input as { itemIds: string[] }).itemIds.length === 2 ? new Promise((resolve) => { release = resolve; }) : w.transport(action, input)));
    await tickOne(user);
    await screen.findByRole('button', { name: 'Verrechnen' });
    await user.click(screen.getByRole('checkbox', { name: /Probewerk GmbH/ }));
    expect(screen.getByRole('button', { name: 'Verrechnen' })).toBeDisabled();
    release(read({ setOffMinor: 120000, selectedMinor: 155050, transferMinor: 35050, coversAll: false }));
    expect(await screen.findByRole('button', { name: 'pain.001 generieren' })).toBeEnabled();
  });
});

describe('US-A18.26: the advice, a step of the run', () => {
  it('an envelope on the run, the text behind the supplier, told by one click and undone', async () => {
    const user = userEvent.setup();
    let told = false;
    const now = () => ({ ...SETTLED, advice: told ? { toSend: false, sentAt: '2026-08-21T10:00:00.000Z', sentBy: null } : SETTLED.advice });
    const w = world({ list_payment_batches: () => runs(now())(), payment_batch_remittance: texts, mark_payment_advice_sent: (i) => { told = i.sent !== false; return ok({ batchId: 'pb_s', batch: now() }); } });
    mount(w.transport, '/creditor-payments?run=pb_s');
    expect(await screen.findByRole('img', { name: 'Avis offen: 1 Lieferant' })).toBeInTheDocument();
    const steps = await screen.findByRole('list', { name: 'Schritte' });
    expect([...steps.querySelectorAll('.pay-cp-step-name')].map(plain)).toEqual(['Verrechnet', 'Avis']);
    const name = within(steps).getByRole('button', { name: 'Synthetica AG' });
    await waitFor(() => expect(name).toBeEnabled());
    await user.click(name);
    expect(within(steps).getByText(/verrechnet mit Gutschrift GS-17/)).toBeInTheDocument();
    await user.click(within(steps).getByRole('button', { name: 'Als verschickt markieren' }));
    expect(await screen.findByText('1 Lieferant informiert.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('img', { name: /Avis offen/ })).toBeNull());
    expect(within(steps).getByText('21.08.2026')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(w.of('mark_payment_advice_sent').map((c) => c.sent)).toEqual([undefined, false]));
    expect(await screen.findByRole('img', { name: 'Avis offen: 1 Lieferant' })).toBeInTheDocument();
  });

  it('«Verrechnung aufheben» takes the run back; a refusal is said and changes nothing', async () => {
    const user = userEvent.setup();
    const w = world({ list_payment_batches: runs(SETTLED), payment_batch_remittance: texts, discard_payment_batch: () => refuse('period_locked') });
    mount(w.transport, '/creditor-payments?run=pb_s');
    await user.click(await screen.findByRole('button', { name: 'Verrechnung aufheben' }));
    expect(await screen.findByText('Der Monat ist gesperrt. Es wurde nichts geändert.')).toBeInTheDocument();
    expect(screen.queryByText('Verrechnung aufgehoben.')).toBeNull();
  });

  it('three steps with a transfer, two without a set-off, and the advice waits for the file', async () => {
    const names = async () => [...(await screen.findByRole('list', { name: 'Schritte' })).querySelectorAll('.pay-cp-step-name')].map(plain);
    mount(world({ list_payment_batches: runs(PART), payment_batch_remittance: texts }).transport, '/creditor-payments?run=pb_p');
    expect(await names()).toEqual(['Datei', 'Avis', 'Bezahlt']);
    cleanup();
    mount(world({ list_payment_batches: runs(batchOf('pb_n', 'generated', [SECOND])) }).transport, '/creditor-payments?run=pb_n');
    expect(await names()).toEqual(['Datei', 'Bezahlt']);
    cleanup();
    const w = world({ list_payment_batches: runs({ ...PART, status: 'draft' }) });
    mount(w.transport, '/creditor-payments?run=pb_p');
    expect(await names()).toEqual(['Datei', 'Avis', 'Bezahlt']);
    expect(screen.queryByRole('button', { name: 'Als verschickt markieren' })).toBeNull();
    expect(screen.queryByRole('img', { name: /Avis offen/ })).toBeNull();
    expect(w.of('payment_batch_remittance')).toHaveLength(0);
  });

  it('switched off: no envelope and no steps, the acts stand in one row', async () => {
    mount(world({ settings_get: (i) => ok({ setting: { key: i.key, value: 'off' } }), list_payment_batches: runs(SETTLED, PART) }).transport, '/creditor-payments?run=pb_p');
    expect(await screen.findByRole('button', { name: 'Zahlungsavis' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verwerfen' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Schritte' })).toBeNull();
    expect(screen.queryByRole('img', { name: /Avis offen/ })).toBeNull();
  });

  it('reading only: the acts stay and are off', async () => {
    mount(world({ list_payment_batches: runs(SETTLED), payment_batch_remittance: texts }).transport, '/creditor-payments?run=pb_s', []);
    expect(await screen.findByRole('button', { name: 'Verrechnung aufheben' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Als verschickt markieren' })).toBeDisabled();
  });
});
