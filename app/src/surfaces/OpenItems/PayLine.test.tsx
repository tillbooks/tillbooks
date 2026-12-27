/**
 * The payment line in an opened row (`open-items-2`).
 *
 * The engine here is a small stand-in that keeps what the real one is asserted to keep in
 * `test/payments/settlement-proposal.test.mjs`: one key books at most once, a second amount under the same key is
 * `idempotency_key_conflict`, `list_payments { idempotencyKey }` tells what a key booked, and an open amount that is not
 * the one the screen showed books nothing (`test/payments/seen-open.test.mjs`). The cases that matter are the lost answers: whatever the person does afterwards, `ledger` never holds two entries for one intent.
 */
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { WorkspaceProvider } from '../../app/workspace';
import { PayLine, type PayLineProps } from './PayLine';
import { amountText } from './paySelection';
import listAccounts from '../Accounts/list-accounts.fixture.json';

type Input = Record<string, unknown>;
interface Booked { id: string; key: string; amountMinor: number; currency: string; status: string }

const ok = (data: Input): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, extra: Input = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });
/** A row of the recorded chart under this suite's own id. */
const chart = (number: string, id: string) => ({ ...listAccounts.accounts.find((a) => a.number === number), id });
const SILENCE: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };

/** `lose`: the next `record_payment` books (or not) and its answer never arrives. `offline`: every read fails too. */
function engine(open = 108100) {
  const old = (input: Input) => {
    const [seen] = input.seenOpen as { documentId: string; seenOpenMinor: number }[];
    return seen!.seenOpenMinor === state.open ? null : { documents: [{ ...seen!, number: 'R-1', openMinor: state.open }] };
  };
  const state = { ledger: [] as Booked[], calls: [] as { action: string; input: Input }[], open, lose: null as 'booked' | 'nothing' | null, offline: false, refuse: null as string | null, start: { id: 'a1020', reason: 'only' } as { id: string; reason: string } | null, closed: null as Input[] | null };
  const handle: Transport = async (action, input) => {
    state.calls.push({ action, input });
    if (state.offline) return SILENCE;
    if (action === 'list_accounts') return ok({ accounts: [chart('1000', 'a1000'), chart('1020', 'a1020'), { ...chart('1020', 'a1021'), number: '1021', name: 'Bank EUR' }] });
    if (action === 'list_money_accounts') return ok({ accounts: [{ id: 'a1000' }, { id: 'a1020' }, { id: 'a1021' }] });
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [{ id: 'b1', name: 'Hausbank', currency: 'CHF', ledgerAccountId: 'a1020', receiveOnly: false, archived: false }] });
    if (action === 'get_company_profile') return ok({ profile: { baseCurrency: 'CHF' } });
    if (action === 'suggest_payment_matches' && input.documentIds === undefined) return ok({ candidates: [], bankAccount: input.currency === 'CHF' ? state.start : null });
    if (action === 'suggest_payment_matches') {
      if (state.closed !== null) return no('documents_not_payable', { documents: state.closed });
      const amount = input.amountMinor as number;
      const take = Math.min(amount, state.open);
      const restMinor = state.open - take;
      const rest = restMinor > 0 ? input.rest : 'open';
      return ok({ settlement: { allocations: [{ targetKind: 'document', targetId: (input.documentIds as string[])[0], amountMinor: take, ...(rest === 'skonto' ? { skontoMinor: 2000 } : {}) }], dueMinor: state.open, onAccountMinor: amount - take, restMinor, rest, restOptions: restMinor > 0 ? ['open', 'skonto', 'bank_fee', 'write_off'] : [] } });
    }
    if (action === 'preview_payment') {
      const row = (input.allocations as Input[])[0]!;
      const taken = row.amountMinor as number;
      const settled = taken + (row.skontoMinor === undefined ? 0 : state.open - taken);
      const surplusMinor = row.paymentAmountMinor === undefined ? (input.amountMinor as number) - taken : 0;
      const after = { missingMinor: state.open - taken, surplusMinor, owedMinor: state.open - settled };
      const moved = old(input);
      return ok({ after, ...(moved === null ? {} : { error: { code: 'open_amount_changed', ...moved } }), currency: input.currency, amountMinor: input.amountMinor, onAccountMinor: input.currency === 'CHF' && row.paymentAmountMinor === undefined ? (input.amountMinor as number) - taken : 0, rows: [{ skontoVatMinor: row.skontoMinor === undefined ? 0 : 162, resultingOpenMinor: 0 }], legs: [], fx: null, ...(moved === null ? { error: null } : {}) });
    }
    if (action === 'list_payments') return ok({ payments: state.ledger.filter((p) => p.key === input.idempotencyKey) });
    if (action === 'record_payment') {
      if (state.refuse !== null) return no(state.refuse);
      const held = state.ledger.find((p) => p.key === input.idempotencyKey);
      if (held !== undefined && held.amountMinor !== input.amountMinor) return no('idempotency_key_conflict', { paymentId: held.id });
      const moved = held === undefined ? old(input) : null;
      if (moved !== null) return no('open_amount_changed', moved);
      const lose = state.lose;
      state.lose = null;
      if (lose === 'nothing') return SILENCE;
      const payment = held ?? { id: `p${state.ledger.length + 1}`, key: input.idempotencyKey as string, amountMinor: input.amountMinor as number, currency: input.currency as string, status: 'posted' };
      if (held === undefined) {
        state.ledger.push(payment);
        state.open -= payment.amountMinor;
      }
      return lose === 'booked' ? SILENCE : ok({ paymentId: payment.id, after: { missingMinor: state.open, surplusMinor: Math.max(0, -state.open), owedMinor: Math.max(0, state.open) } });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const sent = (action: string) => state.calls.filter((c) => c.action === action).map((c) => c.input);
  return { state, transport: vi.fn(handle), sent };
}

/** The amount is the opened row's (`PayBlock`); here one field holds it. */
function Line({ start, ...props }: Omit<PayLineProps, 'amount' | 'onAmountChange'> & { start: string }) {
  const [amount, setAmount] = useState(start);
  const [seen] = useState(props.seen);
  return <PayLine {...props} seen={seen} amount={amount} onAmountChange={setAmount} />;
}

function show(e: ReturnType<typeof engine>, props: Partial<PayLineProps> & { start?: string } = {}, caps?: Capabilities, prefs: Record<string, string> = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries({ 'open_items.pay_in_row': form, ...prefs })) store.seed(key, value);
  const onBooked = vi.fn();
  const onStale = vi.fn();
  const line = (
    <TillClientProvider client={new TillClient(e.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws">
          <PrefsProvider store={store}>
            <MemoryRouter>
              <Line workspaceId="ws" documentIds={['d1']} customerId="c1" currency="CHF" start={amountText(e.state.open)} seen={[{ documentId: 'd1', seenOpenMinor: e.state.open }]} onBooked={onBooked} onStale={onStale} {...props} />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(caps === undefined ? line : <CapabilitiesContext.Provider value={caps}>{line}</CapabilitiesContext.Provider>);
  return { ...view, onBooked, onStale };
}

const button = () => screen.getByRole('button', { name: 'Zahlung buchen' });
const ready = () => waitFor(() => expect(button()).toBeEnabled());
const type = async (name: RegExp, value: string) => {
  const field = screen.getByRole('textbox', { name });
  await userEvent.clear(field);
  await userEvent.type(field, value);
};

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

/**
 * EVERY CASE RUNS ON BOTH FORMS of the opened row (`open_items.pay_in_row`): the one line (`line`) and the lines on the
 * list's columns (`lines`, the default since D362). They send the same and guard the same. Two differences are meant and
 * said where they are: as lines the letter is a line of the row (`PayBlock`), not a button of the payment; and the words
 * «Kunde schuldet danach» always stand, their amount only while there is one.
 */
let form: 'line' | 'lines' = 'line';
describe.each(['line', 'lines'] as const)('the opened row as %s', (shape) => {
beforeEach(() => {
  form = shape;
});

describe('what is seen before anything is booked', () => {
  it('prefills what is owed, today and the one account, and books exactly what was previewed', async () => {
    const e = engine();
    const { container, onBooked } = show(e);
    await ready();
    expect(screen.getByRole('textbox', { name: 'Betrag CHF' })).toHaveValue("1'081.00");
    expect(screen.getByRole('combobox', { name: 'Konto' })).toHaveTextContent('1020 Bankkonto');
    expect(screen.getByText('Kunde schuldet danach 0.00')).toBeInTheDocument();
    expect(e.sent('record_payment')).toHaveLength(0);
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(button());
    await waitFor(() => expect(onBooked).toHaveBeenCalledWith({ paymentId: 'p1', amountMinor: 108100, currency: 'CHF', late: false, owedAfterMinor: 0, creditMinor: 0 }));
    const { idempotencyKey, intent, ...request } = e.sent('record_payment')[0]!;
    expect(idempotencyKey).toEqual(expect.any(String));
    expect(intent).toBe('post_payment');
    expect(request).toEqual(e.sent('preview_payment').at(-1));
    expect(window.localStorage.getItem('till-pay-intent:ws')).toBeNull();
  });

  it('part of it says what stays open, and Skonto closes it with the net the engine named', async () => {
    const e = engine();
    show(e);
    await ready();
    await type(/^Betrag/, '1059.38');
    await screen.findByText('Kunde schuldet danach 21.62');
    await userEvent.click(screen.getByRole('combobox', { name: 'Es fehlen CHF 21.62' }));
    await userEvent.click(screen.getByRole('option', { name: 'Skonto' }));
    await screen.findByText('Kunde schuldet danach 0.00');
    expect(screen.getByText('MWST CHF 1.62 korrigiert')).toBeInTheDocument();
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.sent('record_payment')[0]!.allocations).toEqual([{ targetKind: 'document', targetId: 'd1', amountMinor: 105938, skontoMinor: 2000 }]);
  });

  it('more than is open says the credit', async () => {
    const e = engine();
    show(e);
    await ready();
    await type(/^Betrag/, '1131.00');
    expect(await screen.findByText('Guthaben 50.00')).toBeInTheDocument();
  });

  it('a EUR invoice on a CHF account asks what arrived and sends both figures', async () => {
    const e = engine();
    show(e, { currency: 'EUR' });
    // No account in euros is known: none is guessed, and the button says what is missing.
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Konto' })).toBeEnabled());
    await userEvent.hover(button());
    expect(await screen.findByText('Konto wählen', { selector: '[role=tooltip], [role=tooltip] *' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('combobox', { name: 'Konto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bankkonto' }));
    await screen.findByRole('textbox', { name: 'Eingang CHF' });
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    await type(/^Eingang/, '1010.00');
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.sent('record_payment')[0]).toMatchObject({ currency: 'CHF', amountMinor: 101000, allocations: [{ amountMinor: 108100, paymentAmountMinor: 101000 }] });
  });

  it('«Zuerst fragen» asks in the line; a double click and a changed amount are no answer', async () => {
    const e = engine();
    show(e, {}, undefined, { 'open_items.post_mode': 'ask' });
    await ready();
    await userEvent.dblClick(button());
    expect(screen.getByText('Buchen?')).toBeInTheDocument();
    expect(e.sent('record_payment')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByText('Buchen?')).not.toBeInTheDocument();
    await userEvent.click(button());
    await type(/^Betrag/, '500.00');
    expect(screen.queryByText('Buchen?')).not.toBeInTheDocument();
    await screen.findByText('Kunde schuldet danach 581.00');
    await ready();
    await userEvent.click(button());
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.state.ledger[0]!.amountMinor).toBe(50000);
  });

  it('what is missing is on the button, and nothing is asked or booked', async () => {
    const e = engine();
    show(e, { documentIds: [], start: '' });
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(button());
    expect(await screen.findByText('Rechnung wählen')).toBeInTheDocument();
    await userEvent.click(button());
    cleanup();
    show(e, { start: '' });
    await userEvent.hover(button());
    expect(await screen.findByText('Betrag fehlt')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 260));
    expect(e.sent('preview_payment')).toHaveLength(0);
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('a split typed per invoice is asked invoice by invoice and booked as one payment', async () => {
    const e = engine();
    show(e, { documentIds: ['d1', 'd2'], start: '700.00', split: { d1: 50000, d2: 20000 } });
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.sent('suggest_payment_matches').slice(-2).map((c) => [c.documentIds, c.amountMinor])).toEqual([[['d1'], 50000], [['d2'], 20000]]);
    expect(e.sent('record_payment')[0]).toMatchObject({ amountMinor: 70000, allocations: [{ targetId: 'd1', amountMinor: 50000 }, { targetId: 'd2', amountMinor: 20000 }] });
  });

  it('without the right there are no fields and nothing is asked: the letter and a padlock with its cause', async () => {
    const e = engine();
    const onLetter = vi.fn();
    const caps = { role: 'reader', can: (c: string) => c !== CAP.post } as unknown as Capabilities;
    show(e, { onLetter }, caps);
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(button());
    expect(await screen.findByText('Kein Recht: Zahlungen buchen')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(button());
    // As lines the letter is a line of the row, not of the payment.
    if (form === 'lines') expect(screen.queryByRole('button', { name: 'Mahnbrief' })).not.toBeInTheDocument();
    else {
      await userEvent.click(screen.getByRole('button', { name: 'Mahnbrief' }));
      expect(onLetter).toHaveBeenCalledTimes(1);
    }
    await new Promise((r) => setTimeout(r, 260));
    expect(e.sent('preview_payment')).toHaveLength(0);
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('a refusal is said, books nothing and leaves the way open', async () => {
    const e = engine();
    show(e);
    await ready();
    e.state.refuse = 'period_locked';
    await userEvent.click(button());
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'period_locked');
    expect(e.state.ledger).toHaveLength(0);
    await ready();
  });
});

describe('a lost answer never books twice', () => {
  it('booked: the payment is found by its key and said, nothing is sent again', async () => {
    const e = engine();
    const { onBooked } = show(e);
    await ready();
    e.state.lose = 'booked';
    await userEvent.click(button());
    await waitFor(() => expect(onBooked).toHaveBeenCalledWith({ paymentId: 'p1', amountMinor: 108100, currency: 'CHF', late: true }));
    expect(e.sent('record_payment')).toHaveLength(1);
    expect(e.state.ledger).toHaveLength(1);
  });

  it('nothing booked: the figures are read again before the button works, and a changed amount keeps the key', async () => {
    const e = engine();
    const { onStale } = show(e);
    await ready();
    e.state.lose = 'nothing';
    const previews = e.sent('preview_payment').length;
    await userEvent.click(button());
    await screen.findByText('Keine Antwort. Es ist nichts gebucht, die Zahlen sind neu gelesen.');
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(button()).toBeDisabled();
    await ready();
    expect(e.sent('preview_payment').length).toBeGreaterThan(previews);
    await type(/^Betrag/, '500.00');
    await screen.findByText('Kunde schuldet danach 581.00');
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    const keys = e.sent('record_payment').map((r) => r.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('the first request arrives late: the same key is refused for another amount, and what was booked is said', async () => {
    const e = engine();
    const { onBooked } = show(e);
    await ready();
    e.state.lose = 'nothing';
    await userEvent.click(button());
    await screen.findByText(/Es ist nichts gebucht/);
    await ready();
    const key = e.sent('record_payment')[0]!.idempotencyKey as string;
    e.state.ledger.push({ id: 'late', key, amountMinor: 108100, currency: 'CHF', status: 'posted' });
    await type(/^Betrag/, '500.00');
    await screen.findByText('Kunde schuldet danach 581.00');
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(onBooked).toHaveBeenCalledWith({ paymentId: 'late', amountMinor: 108100, currency: 'CHF', late: true, earlier: true }));
    expect(e.state.ledger).toHaveLength(1);
  });

  it('no answer to the check either: nothing can be pressed until it is known', async () => {
    const e = engine();
    const { onBooked } = show(e);
    await ready();
    e.state.lose = 'booked';
    const record = e.transport.getMockImplementation()!;
    e.transport.mockImplementation(async (action, input) => {
      const answer = await record(action, input);
      if (action === 'record_payment') e.state.offline = true;
      return answer;
    });
    await userEvent.click(button());
    await screen.findByText('Keine Antwort. Ob die Zahlung gebucht ist, steht noch nicht fest.');
    expect(button()).toBeDisabled();
    e.state.offline = false;
    await userEvent.click(screen.getByRole('button', { name: 'Nochmals prüfen' }));
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.state.ledger).toHaveLength(1);
  });

  it('the row was closed over the silence: opening it, or the customer\'s row with nothing ticked, asks the engine first', async () => {
    const e = engine();
    window.localStorage.setItem('till-pay-intent:ws', JSON.stringify([{ key: 'k-old', documentIds: ['d1'], pending: true }]));
    e.state.ledger.push({ id: 'p9', key: 'k-old', amountMinor: 50000, currency: 'CHF', status: 'posted' });
    const { onBooked } = show(e, { documentIds: [], watchIds: ['d1', 'd2'], start: '' });
    await waitFor(() => expect(onBooked).toHaveBeenCalledWith({ paymentId: 'p9', amountMinor: 50000, currency: 'CHF', late: true, earlier: true }));
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('booked without an answer and reversed since: said as reversed, never as booked, and the next payment can be made', async () => {
    const e = engine();
    window.localStorage.setItem('till-pay-intent:ws', JSON.stringify([{ key: 'k-old', documentIds: ['d1'], pending: true }]));
    e.state.ledger.push({ id: 'p9', key: 'k-old', amountMinor: 40000, currency: 'CHF', status: 'reversed' });
    const { onBooked, onStale } = show(e);
    await waitFor(() => expect(onStale).toHaveBeenCalledWith('Die Zahlung ohne Antwort war gebucht und ist storniert: CHF 400.00'));
    expect(onBooked).not.toHaveBeenCalled();
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.sent('record_payment')[0]!.idempotencyKey).not.toBe('k-old');
  });

  it('found after the page was loaded again, its figures already the new ones: the next payment can be made', async () => {
    const e = engine();
    window.localStorage.setItem('till-pay-intent:ws', JSON.stringify([{ key: 'k-old', documentIds: ['d1'], pending: true }]));
    e.state.ledger.push({ id: 'p9', key: 'k-old', amountMinor: 40000, currency: 'CHF', status: 'posted' });
    const { onBooked } = show(e);
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(2));
  });

  it('two presses before the screen answers are one request, and nothing has to be asked afterwards', async () => {
    const e = engine();
    show(e);
    await ready();
    const [pay, before] = [button(), e.sent('list_payments').length];
    // Both in one task: the second meets the same enabled button, only the guard knows of the first.
    act(() => {
      fireEvent.click(pay);
      fireEvent.click(pay);
    });
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.sent('record_payment')).toHaveLength(1);
    expect(e.sent('list_payments')).toHaveLength(before);
  });

  it('a booked line never sends again while the list behind it is still the old one', async () => {
    const e = engine();
    const { onBooked } = show(e);
    await ready();
    await userEvent.click(button());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    e.state.open = 108100;
    await new Promise((r) => setTimeout(r, 260));
    expect(button()).toBeDisabled();
    await userEvent.click(button());
    fireEvent.submit(screen.getByRole('form'));
    await new Promise((r) => setTimeout(r, 20));
    expect(e.sent('record_payment')).toHaveLength(1);
  });

  it('a double click is one request', async () => {
    const e = engine();
    show(e);
    await ready();
    await userEvent.dblClick(button());
    await waitFor(() => expect(e.state.ledger).toHaveLength(1));
    expect(e.sent('record_payment')).toHaveLength(1);
  });
});

describe('money never becomes a Guthaben by itself', () => {
  const PAID = [{ documentId: 'd1', number: 'R-1', reason: 'paid', paidOn: '2026-12-22', paymentId: 'p7' }];

  it('paid elsewhere meanwhile: named with its day, handed back, and nothing can be pressed', async () => {
    const e = engine();
    e.state.closed = PAID;
    const onClosed = vi.fn();
    const { onStale } = show(e, { onClosed });
    await waitFor(() => expect(onClosed).toHaveBeenCalledWith(PAID, false));
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(onStale).toHaveBeenCalledWith('R-1: bezahlt am 22.12.');
    expect(screen.getByRole('alert')).toHaveTextContent('R-1: bezahlt am 22.12.');
    expect(button()).toBeDisabled();
    expect(e.sent('preview_payment')).toHaveLength(0);
  });

  it('two tabs: the refused press books nothing, and the second press has nothing to book', async () => {
    const e = engine();
    const { onStale } = show(e);
    await ready();
    e.state.refuse = 'document_already_settled';
    e.state.closed = PAID;
    await userEvent.click(button());
    await waitFor(() => expect(onStale).toHaveBeenCalledWith('Nichts gebucht. R-1: bezahlt am 22.12.'));
    e.state.refuse = null;
    expect(button()).toBeDisabled();
    await userEvent.click(button());
    fireEvent.submit(screen.getByRole('form'));
    await new Promise((r) => setTimeout(r, 260));
    expect(e.sent('record_payment')).toHaveLength(1);
    expect(e.state.ledger).toHaveLength(0);
  });

  it('400.00 booked elsewhere: the preview hands the change back and nothing can be pressed on the old figure', async () => {
    const e = engine(100000);
    const onMoved = vi.fn();
    const { onStale } = show(e, { start: '400.00', onMoved, seen: [{ documentId: 'd1', seenOpenMinor: 140000 }] });
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith([{ documentId: 'd1', number: 'R-1', seenOpenMinor: 140000, openMinor: 100000 }], false));
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(button()).toBeDisabled();
    // As lines the words stay in their place; no amount stands beside them.
    if (form === 'lines') expect(screen.getByText('Kunde schuldet danach').closest('.row-line')!.querySelector('.row-line-amount')).toBeEmptyDOMElement();
    else expect(screen.queryByText(/schuldet danach/)).not.toBeInTheDocument();
    fireEvent.submit(screen.getByRole('form'));
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('booked between the preview and the press: the press books nothing and is not repeated by itself', async () => {
    const e = engine(100000);
    const onMoved = vi.fn();
    const { onStale, onBooked } = show(e, { start: '400.00', onMoved });
    await screen.findByText('Kunde schuldet danach 600.00');
    await ready();
    e.state.open = 60000;
    await userEvent.click(button());
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith([{ documentId: 'd1', number: 'R-1', seenOpenMinor: 100000, openMinor: 60000 }], true));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(e.sent('record_payment')).toHaveLength(1);
    expect(e.sent('record_payment')[0]).toMatchObject({ seenOpen: [{ documentId: 'd1', seenOpenMinor: 100000 }] });
    expect(e.state.ledger).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: 'Betrag CHF' })).toHaveValue('400.00');
    expect(button()).toBeDisabled();
    expect(onStale).toHaveBeenCalled();
    expect(onBooked).not.toHaveBeenCalled();
  });

  it('«Es fehlen» and «schuldet danach» are one answer; more than is open is the person\'s own Guthaben', async () => {
    const e = engine(100000);
    show(e, { start: '400.00' });
    expect(await screen.findByText('Kunde schuldet danach 600.00')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Es fehlen CHF 600.00' })).toBeInTheDocument();
    await type(/^Betrag/, '1100.00');
    expect(await screen.findByText('Guthaben 100.00')).toBeInTheDocument();
    await ready();
  });
});

describe('the account it starts with', () => {
  it('is the engine\'s offer; two accounts and no last one: the person says it', async () => {
    const e = engine();
    e.state.start = { id: 'a1000', reason: 'last_used' };
    show(e);
    await ready();
    expect(screen.getByRole('combobox', { name: 'Konto' })).toHaveTextContent('1000 Kassenbestand');
    cleanup();
    e.state.start = null;
    show(e);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Konto' })).toBeEnabled());
    expect(button()).toHaveAttribute('aria-disabled', 'true');
  });

  it('«Immer fragen» offers none', async () => {
    const e = engine();
    show(e, {}, undefined, { 'open_items.pay_account': 'ask' });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Konto' })).toBeEnabled());
    expect(screen.getByRole('combobox', { name: 'Konto' })).toHaveTextContent('Konto wählen');
    expect(button()).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('a press belongs to the line it began on', () => {
  it('the second click of a double click and a press that began elsewhere book nothing; a click of its own does', async () => {
    const e = engine();
    show(e);
    await ready();
    fireEvent.click(button(), { detail: 2 });
    fireEvent.click(button(), { detail: 1 }); // the pointer went down before this line stood here
    await new Promise((r) => setTimeout(r, 20));
    expect(e.sent('record_payment')).toHaveLength(0);
    fireEvent.pointerDown(button());
    fireEvent.click(button(), { detail: 1 });
    await waitFor(() => expect(e.sent('record_payment')).toHaveLength(1));
  });

  it('Enter held down is one press', async () => {
    const e = engine();
    show(e);
    await ready();
    expect(fireEvent.keyDown(button(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button(), { key: 'Enter' })).toBe(true);
  });
});
});
