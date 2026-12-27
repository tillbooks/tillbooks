/**
 * What an opened customer holds (`open-items-2`): ticks, one payment line, credits, and the message with its way back.
 *
 * The engine is a stand-in that keeps one rule of the real one: a key acts once. Every figure is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { WorkspaceProvider } from '../../app/workspace';
import { PayBlock } from './PayBlock';
import { useMoneyToast } from './useMoneyToast';
import type { OpenItem, ReminderState } from './model';
import type { Credits, InvoiceRow } from './views';
import listAccounts from '../Accounts/list-accounts.fixture.json';

type Input = Record<string, unknown>;
const ok = (data: Input): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const item = (over: Partial<OpenItem>): OpenItem => ({
  kind: 'document', direction: 'incoming', documentId: null, paymentId: null, number: null, customerId: 'c1', customerName: 'Muster Holzbau AG', issueDate: '2026-08-05', dueDate: '2026-09-04',
  currency: 'CHF', grossMinor: 0, paidMinor: 0, openMinor: 0, baseOpenMinor: 0, daysOverdue: 0, overdue: false, bucket: 'd0_30', dunningLevel: 0, dunningFeeMinor: 0, creditedDocumentId: null, creditedOpenMinor: 0, ...over,
});
const invoice = (id: string, openMinor: number, dueDate: string, overdue = true) => item({ documentId: id, number: `R-${id}`, openMinor, grossMinor: openMinor, dueDate, overdue, daysOverdue: overdue ? 20 : 0 });
const ITEMS = [invoice('1', 100000, '2026-09-04'), invoice('2', 50000, '2026-10-04'), invoice('3', 25000, '2027-01-08', false)];
const CREDIT = item({ kind: 'on_account', paymentId: 'p-credit', openMinor: -30000, issueDate: '2026-11-03' });

function engine() {
  const calls: { action: string; input: Input }[] = [];
  const answers: Record<string, (input: Input) => RestResponse> = {
    list_accounts: () => ok({ accounts: [{ ...listAccounts.accounts.find((a) => a.number === '1020'), id: 'a1020' }] }),
    list_money_accounts: () => ok({ accounts: [{ id: 'a1020' }] }),
    list_bank_accounts: () => ok({ bankAccounts: [] }),
    get_company_profile: () => ok({ profile: { baseCurrency: 'CHF' } }),
    suggest_payment_matches: (i) => i.documentIds === undefined ? ok({ candidates: [], bankAccount: { id: 'a1020', reason: 'only' } }) : ok({ settlement: { allocations: [{ targetKind: 'document', targetId: (i.documentIds as string[])[0], amountMinor: i.amountMinor }], dueMinor: i.amountMinor, onAccountMinor: 0, restMinor: 0, rest: 'open', restOptions: [] } }),
    preview_payment: (i) => ok({ after: { missingMinor: 0, surplusMinor: 0, owedMinor: 125000 }, currency: 'CHF', amountMinor: i.amountMinor, onAccountMinor: 0, rows: [], legs: [], fx: null, error: null }),
    list_payments: () => ok({ payments: [] }),
    record_payment: () => ok({ paymentId: 'p1' }),
    allocate_payment: () => ok({ paymentId: 'p-credit', after: { missingMinor: 0, surplusMinor: 0, owedMinor: 150000 } }),
    reverse_payment: () => ok({ paymentId: 'p1' }),
  };
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    return answers[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  return { client, calls, answers, sent: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

/**
 * The form of the opened row this suite stands in (`open_items.pay_in_row`). `line` is the form these cases were written
 * for and keeps; the default, `lines`, has its own cases at the end, which set it.
 */
let shape: 'line' | 'lines' = 'line';

const around = (e: ReturnType<typeof engine>, caps?: Capabilities) => {
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('open_items.pay_in_row', shape);
  return function Around({ children }: { children: ReactNode }) {
    const tree = (
      <TillClientProvider client={e.client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws">
            <PrefsProvider store={store}>
              <MemoryRouter>{children}</MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    );
    return caps === undefined ? tree : <CapabilitiesContext.Provider value={caps}>{tree}</CapabilitiesContext.Provider>;
  };
};

function show(e: ReturnType<typeof engine>, items: OpenItem[], caps?: Capabilities, invoiceId?: string, startEmpty = false, unassigned: Credits = [], phone = false, reminders?: readonly InvoiceRow[]) {
  const [onBooked, onAssigned, onStale] = [vi.fn(), vi.fn(), vi.fn()];
  const block = (of: OpenItem[], have: Credits) => <PayBlock workspaceId="ws" customerId="c1" items={of} unassigned={have} base="CHF" invoiceId={invoiceId} startEmpty={startEmpty} phone={phone} reminders={reminders} onBooked={onBooked} onAssigned={onAssigned} onStale={onStale} />;
  const view = render(block(items, unassigned), { wrapper: around(e, caps) });
  /** The list read again. */
  const reread = (of: OpenItem[], have: Credits = unassigned) => view.rerender(block(of, have));
  return { ...view, reread, onBooked, onAssigned, onStale };
}
const pay = () => screen.getByRole('button', { name: 'Zahlung buchen' });
const amount = () => screen.getByRole('textbox', { name: 'Betrag CHF' });
const tick = (id: string) => screen.getByRole('checkbox', { name: `R-${id} bezahlen` });

beforeEach(() => {
  window.localStorage.clear();
  shape = 'line';
});
afterEach(cleanup);

describe('the opened customer', () => {
  it('nothing is chosen for the person; the suggestion ticks what is late', async () => {
    const e = engine();
    const { container } = show(e, ITEMS);
    expect(amount()).toHaveValue('');
    expect(screen.queryByRole('textbox', { name: 'Zahlung an R-1' })).not.toBeInTheDocument();
    expect(screen.getByText(/Vorschlag: 2 fällige, 1'500.00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'auswählen' }));
    expect(tick('1')).toBeChecked();
    expect(tick('2')).toBeChecked();
    expect(tick('3')).not.toBeChecked();
    expect(amount()).toHaveValue("1'500.00");
    await waitFor(() => expect(pay()).toBeEnabled());
    expect(await axe(container)).toHaveNoViolations();
  });

  it('an earlier payment found after the page was loaded again takes nothing away that was typed since', async () => {
    window.localStorage.setItem('till-pay-intent:ws', JSON.stringify([{ key: 'k-old', documentIds: ['1'], pending: true }]));
    const e = engine();
    e.answers.list_payments = () => ok({ payments: [{ id: 'p9', amountMinor: 40000, currency: 'CHF', status: 'posted' }] });
    const { onBooked, reread } = show(e, ITEMS);
    await waitFor(() => expect(onBooked).toHaveBeenCalledWith({ paymentId: 'p9', amountMinor: 40000, currency: 'CHF', late: true, earlier: true }));
    await userEvent.type(amount(), '500');
    reread([{ ...ITEMS[0]!, openMinor: 60000, paidMinor: 40000 }, ITEMS[1]!, ITEMS[2]!]);
    expect(amount()).toHaveValue('500');
    await waitFor(() => expect(pay()).toBeEnabled());
  });

  it('a typed amount ticks from the oldest, and an amount beside an invoice is sent as typed', async () => {
    const e = engine();
    const { onBooked } = show(e, ITEMS);
    await userEvent.type(amount(), '1200');
    expect(tick('2')).toBeChecked();
    const second = screen.getByRole('textbox', { name: 'Zahlung an R-2' });
    expect(second).toHaveValue('200.00');
    await userEvent.clear(second);
    // Emptied, its tick goes and its field stays until it is left.
    await userEvent.type(screen.getByRole('textbox', { name: 'Zahlung an R-2' }), '300');
    expect(amount()).toHaveValue("1'300.00");
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.sent('record_payment')[0]).toMatchObject({ amountMinor: 130000, allocations: [{ targetId: '1', amountMinor: 100000 }, { targetId: '2', amountMinor: 30000 }] });
  });

  it('one invoice of the customer: ticked already, no table, and the customer\'s whole debt in the effect', async () => {
    const e = engine();
    show(e, ITEMS, undefined, '2');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(amount()).toHaveValue('500.00');
    expect(await screen.findByText("Kunde schuldet danach 1'250.00")).toBeInTheDocument();
  });

  it('a credit goes to the ticked invoices, once, and never more than they owe', async () => {
    const e = engine();
    const { onAssigned } = show(e, [...ITEMS, CREDIT]);
    expect(screen.getByText('Guthaben 300.00 vom 03.11.2026')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Guthaben zuweisen' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(tick('3'));
    await userEvent.dblClick(screen.getByRole('button', { name: '250.00 zuweisen' }));
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ amountMinor: 25000, currency: 'CHF', owedAfterMinor: 150000 }));
    expect(e.sent('allocate_payment')).toHaveLength(1);
    expect(e.sent('allocate_payment')[0]).toMatchObject({ paymentId: 'p-credit', intent: 'allocate_payment', allocations: [{ targetId: '3', amountMinor: 25000 }] });
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('a credit whose answer was lost is asked again under the same key, and the list is read again', async () => {
    const e = engine();
    const { onStale } = show(e, [...ITEMS, CREDIT]);
    await userEvent.click(tick('1'));
    e.answers.allocate_payment = () => ({ status: 0, body: { ok: false, error: 'transport_error' } });
    await userEvent.click(screen.getByRole('button', { name: '300.00 zuweisen' }));
    await screen.findByRole('alert');
    expect(onStale).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: '300.00 zuweisen' }));
    await waitFor(() => expect(e.sent('allocate_payment')).toHaveLength(2));
    const keys = e.sent('allocate_payment').map((c) => c.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it('without the right: the invoices, no tick, no field, and padlocks with their cause', () => {
    const e = engine();
    show(e, [...ITEMS, CREDIT], { role: 'reader', can: (c: string) => c !== CAP.pay } as unknown as Capabilities);
    expect(screen.getByRole('link', { name: 'R-1' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    for (const name of ['Zahlung buchen', 'Guthaben zuweisen']) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('the funnel on «Mahnung»', () => {
  const level = (name: RegExp) => screen.getByRole('checkbox', { name });
  const REMINDED = [{ ...ITEMS[0]!, dunningLevel: 2 }, { ...ITEMS[1]!, dunningLevel: 1 }, ITEMS[2]!];
  const funnel = () => screen.getByRole('button', { name: /Filter Mahnung/ });

  it('narrows the rows, says the hidden ones the booking takes, and the booking still sends them all', async () => {
    const e = engine();
    const { onBooked } = show(e, REMINDED);
    await userEvent.click(tick('1'));
    await userEvent.click(tick('2'));
    expect(screen.queryByText(/ausgeblendete/)).not.toBeInTheDocument();
    await userEvent.click(funnel());
    await userEvent.click(level(/Stufe 1/));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('link', { name: 'R-1' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'R-2' })).toBeInTheDocument();
    expect(screen.getByText('Angehakt: 1 ausgeblendete inklusive')).toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    // What the booking was asked about and what it names as seen: both ticked invoices, the hidden one too.
    expect(e.sent('suggest_payment_matches').at(-1)).toMatchObject({ amountMinor: 150000, documentIds: ['1', '2'] });
    expect(e.sent('record_payment')[0]).toMatchObject({ amountMinor: 150000 });
  });

  it('shows the level that went out or nothing, keeps the full words on hover and focus, and files each row under what its cell shows', async () => {
    const five = ['1', '2', '3', '4', '5'].map((id) => invoice(id, 10000, '2026-09-04'));
    const says: Record<string, ReminderState | null> = {
      1: { level: 0, on: null, drafted: 1, next: null },
      2: { level: 1, on: '2026-10-23', drafted: 2, next: null },
      3: { level: 1, on: '2026-10-23', drafted: null, next: { level: 2, from: '2026-11-02' } },
      4: { level: 0, on: null, drafted: null, next: { level: 1, from: '2026-12-30' } },
      5: null,
    };
    show(engine(), five, undefined, undefined, false, [], false, five.map((i) => ({ documentId: i.documentId, reminder: says[i.documentId!] }) as InvoiceRow));
    // The bubble's words are in the DOM beside the trigger: what is SHOWN is the trigger's own text, or the bare cell's.
    const shown = (cell: Element | null) => (cell?.querySelector('.oi-level') ?? cell)?.textContent;
    const level1 = () => screen.getAllByRole('row').slice(1).map((r) => [within(r).getByRole('link').textContent, shown(r.querySelector('[data-col=level]'))]);
    expect(level1()).toEqual([['R-1', ''], ['R-2', 'Stufe 1'], ['R-3', 'Stufe 1'], ['R-4', ''], ['R-5', '']]);
    const said = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('[data-col=level] [role=tooltip]')?.textContent ?? null);
    expect(said).toEqual(['Stufe 1 bereit', 'Stufe 2 bereit', 'Stufe 1 am 23.10.', 'möglich ab 30.12.', null]);
    // An empty cell is reached by keyboard and says why by name.
    expect(screen.getByLabelText('möglich ab 30.12.')).toHaveAttribute('tabindex', '0');
    const only = async (name: RegExp) => {
      await userEvent.click(funnel());
      await userEvent.click(level(name));
      await userEvent.keyboard('{Escape}');
      const left = level1().map(([number]) => number);
      await userEvent.click(screen.getByRole('button', { name: 'Filter Mahnung löschen' }));
      return left;
    };
    expect(await only(/Stufe 1/)).toEqual(['R-2', 'R-3']);
    expect(screen.queryByRole('checkbox', { name: /Stufe 2/ })).not.toBeInTheDocument();
    expect(await only(/Leer/)).toEqual(['R-1', 'R-4', 'R-5']);
  });

  it('belongs to the customer it was set in: the next one opened shows all its invoices', async () => {
    show(engine(), REMINDED);
    await userEvent.click(funnel());
    await userEvent.click(level(/Stufe 1/));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('link', { name: 'R-1' })).not.toBeInTheDocument();
    cleanup();
    show(engine(), REMINDED);
    expect(screen.getByRole('link', { name: 'R-1' })).toBeInTheDocument();
    expect(screen.queryByText(/ausgeblendete/)).not.toBeInTheDocument();
    await act(async () => {});
  });

  it('on a phone the opened row says the reminder in full', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      const one = [invoice('1', 10000, '2026-09-04')];
      show(engine(), one, undefined, undefined, false, [], true, [{ documentId: '1', reminder: { level: 0, on: null, drafted: null, next: { level: 1, from: '2026-12-30' } } } as InvoiceRow]);
      expect(screen.getByText('möglich ab 30.12.')).toBeVisible();
      await waitFor(() => expect(pay()).toBeInTheDocument());
      await act(async () => {});
    } finally {
      window.matchMedia = real;
    }
  });

  it('says what the suggestion holds of hidden rows, and nothing once the filter is cleared', async () => {
    show(engine(), REMINDED);
    await userEvent.click(funnel());
    await userEvent.click(level(/Stufe 1/));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText('Vorschlag: 1 ausgeblendete inklusive')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Filter Mahnung löschen' }));
    expect(screen.queryByText(/ausgeblendete/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'R-1' })).toBeInTheDocument();
  });
});

describe('an invoice that takes no money', () => {
  const closed = (id: string) => ({ status: 422, body: { ok: false, error: 'documents_not_payable', documents: [{ documentId: id, number: `R-${id}`, reason: 'paid', paidOn: '2026-12-22', paymentId: 'p7' }] } }) as RestResponse;

  it('paid meanwhile: its tick goes, its row says the day, the others stay', async () => {
    const e = engine();
    const { onStale } = show(e, ITEMS);
    const named = e.answers.suggest_payment_matches!;
    e.answers.suggest_payment_matches = (i) => ((i.documentIds as string[] | undefined)?.includes('1') ? closed('1') : named(i));
    await userEvent.click(tick('1'));
    await userEvent.click(tick('2'));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'R-1 bezahlen' })).not.toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'R-1' }).closest('tr')).toHaveTextContent('bezahlt am 22.12.');
    expect(tick('2')).toBeChecked();
    expect(amount()).toHaveValue('500.00');
    expect(onStale).toHaveBeenCalledWith('R-1: bezahlt am 22.12.');
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('paid with a day ahead: the row says it, it has no tick, and the suggestion leaves it out', async () => {
    const e = engine();
    show(e, [{ ...ITEMS[0]!, paidAhead: { minor: 100000, date: '2026-12-28', paymentId: 'p7' } }, { ...ITEMS[1]!, paidAhead: { minor: 20000, date: '2026-12-29', paymentId: 'p8' } }, ITEMS[2]!]);
    expect(screen.queryByRole('checkbox', { name: 'R-1 bezahlen' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'R-1' }).closest('tr')).toHaveTextContent('bezahlt am 28.12.');
    expect(screen.getByRole('link', { name: 'R-2' }).closest('tr')).toHaveTextContent('200.00 bezahlt am 29.12.');
    expect(screen.getByText(/Vorschlag: 1 fällige, 300.00/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Konto' })).toBeEnabled());
  });

  it('that one invoice opened: the day and the payment, and no line to pay it again', () => {
    const e = engine();
    show(e, [{ ...ITEMS[0]!, paidAhead: { minor: 100000, date: '2026-12-28', paymentId: 'p7' } }], undefined, '1');
    expect(screen.getByRole('link', { name: 'bezahlt am 28.12.' })).toHaveAttribute('href', '/payments?payment=p7');
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).not.toBeInTheDocument();
  });

  it('a credit for an invoice paid meanwhile is not given', async () => {
    const e = engine();
    const { onStale, onAssigned } = show(e, [...ITEMS, CREDIT]);
    await userEvent.click(tick('3'));
    e.answers.suggest_payment_matches = () => closed('3');
    await userEvent.click(screen.getByRole('button', { name: '250.00 zuweisen' }));
    await waitFor(() => expect(onStale).toHaveBeenCalledWith('R-3: bezahlt am 22.12.'));
    expect(e.sent('allocate_payment')).toHaveLength(0);
    expect(onAssigned).not.toHaveBeenCalled();
  });
});

describe('the Kundenakte moves on by itself, so nothing is chosen in it', () => {
  it('a single invoice waits unticked with an empty amount: a press books nothing until the person chose', async () => {
    const e = engine();
    show(e, [ITEMS[0]!], undefined, undefined, true);
    expect(tick('1')).not.toBeChecked();
    expect(amount()).toHaveValue('');
    await userEvent.click(pay());
    await new Promise((r) => setTimeout(r, 260));
    expect(e.sent('record_payment')).toHaveLength(0);
    await userEvent.type(amount(), '400');
    expect(tick('1')).toBeChecked();
    await waitFor(() => expect(pay()).toBeEnabled());
  });
});

describe('a credit note no open invoice uses up', () => {
  // 1'081.00 invoiced, 600.00 paid, all of it credited: 600.00 of theirs is left of the note.
  const PART = item({ documentId: 'd', number: 'R-d', openMinor: 48100, creditedOpenMinor: 108100, grossMinor: 108100, paidMinor: 60000 });
  const NOTE = item({ documentId: 'g', number: 'G-1', direction: 'outgoing', openMinor: -108100, creditedDocumentId: 'd' });

  it('is shown, and paid out on the payments page, with the customer and the amount filled in', () => {
    const e = engine();
    show(e, [PART, NOTE]);
    expect(screen.getByText('Guthaben 600.00')).toBeInTheDocument();
    const out = new URL(screen.getByRole('link', { name: 'Auszahlen' }).getAttribute('href')!, 'http://x');
    expect([out.pathname, Object.fromEntries(out.searchParams)]).toEqual(['/payments/new', { direction: 'outgoing', counterparty: 'c1', amount: '600.00' }]);
    expect(screen.queryByRole('button', { name: /buchen/ })).not.toBeInTheDocument();
    expect(e.sent('preview_payment')).toHaveLength(0);
  });

  it('in another currency leaves the amount to the payments page, which has no currency in its address', () => {
    show(engine(), [item({ documentId: 'g', number: 'G-1', direction: 'outgoing', openMinor: -5000, currency: 'EUR' })]);
    expect(screen.getByText('Guthaben EUR 50.00')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Auszahlen' }).getAttribute('href')).not.toContain('amount');
  });

  it('wears the padlock without the right, and is not offered while its invoice still needs it', async () => {
    const none = { role: 'reader', can: (c: string) => c !== CAP.pay } as unknown as Capabilities;
    const { unmount } = show(engine(), [NOTE], none);
    expect(screen.queryByRole('link', { name: 'Auszahlen' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Auszahlen/ })).toHaveAttribute('aria-disabled', 'true');
    unmount();
    show(engine(), [item({ documentId: 'd', number: 'R-d', openMinor: 108100, creditedOpenMinor: 20000 }), item({ documentId: 'g', number: 'G-1', direction: 'outgoing', openMinor: -20000, creditedDocumentId: 'd' })]);
    await waitFor(() => expect(pay()).toBeEnabled());
    expect(screen.queryByRole('link', { name: 'Auszahlen' })).not.toBeInTheDocument();
  });
});

describe('the figures change under an open row', () => {
  const paid = (id: string, before: number, now: number, due: string): OpenItem => ({ ...invoice(id, now, due), grossMinor: before, paidMinor: before - now });
  /** The engine's judgement, over what is open now. */
  const judge = (e: ReturnType<typeof engine>, open: Record<string, number>) => {
    const moved = (i: Input) => (i.seenOpen as { documentId: string; seenOpenMinor: number }[]).filter((s) => open[s.documentId] !== s.seenOpenMinor).map((s) => ({ ...s, number: `R-${s.documentId}`, openMinor: open[s.documentId]! }));
    const judged = (act: (i: Input) => RestResponse, preview: boolean) => (i: Input) => {
      const documents = moved(i);
      if (documents.length === 0) return act(i);
      return preview ? ok({ ...(act(i).body as Input), error: { code: 'open_amount_changed', documents } }) : { status: 422, body: { ok: false, error: 'open_amount_changed', documents } };
    };
    e.answers.preview_payment = judged(e.answers.preview_payment!, true);
    e.answers.record_payment = judged(e.answers.record_payment!, false);
    e.answers.allocate_payment = judged(e.answers.allocate_payment!, false);
  };

  it('a refused press: the row says what changed, the typed amount stays, and only a new press books', async () => {
    const e = engine();
    const open: Record<string, number> = { 1: 100000 };
    judge(e, open);
    const { reread, onStale, onBooked } = show(e, [ITEMS[0]!], undefined, '1');
    await userEvent.clear(amount());
    await userEvent.type(amount(), '400');
    await waitFor(() => expect(pay()).toBeEnabled());
    open['1'] = 60000;
    await userEvent.click(pay());
    expect(await screen.findByText('Nichts gebucht. R-1: inzwischen 400.00 beglichen, offen 600.00')).toBeInTheDocument();
    expect(onStale).toHaveBeenCalled();
    reread([paid('1', 100000, 60000, '2026-09-04')]);
    expect(amount()).toHaveValue('400');
    expect(screen.getByText('Nichts gebucht. R-1: inzwischen 400.00 beglichen, offen 600.00')).toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
    expect(e.sent('record_payment')).toHaveLength(1);
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.sent('record_payment')[1]).toMatchObject({ amountMinor: 40000, seenOpen: [{ documentId: '1', seenOpenMinor: 60000 }] });
    expect(screen.queryByText(/inzwischen/)).not.toBeInTheDocument();
  });

  it('the list read again by itself says it too; an amount nobody typed is the new sum', async () => {
    const e = engine();
    const { reread } = show(e, ITEMS);
    await userEvent.click(tick('1'));
    await userEvent.click(tick('2'));
    reread([paid('1', 100000, 60000, '2026-09-04'), ITEMS[1]!, ITEMS[2]!]);
    expect(amount()).toHaveValue("1'100.00");
    expect(screen.getByText('R-1: inzwischen 400.00 beglichen, offen 600.00')).toBeInTheDocument();
    await userEvent.click(tick('2'));
    expect(screen.queryByText(/inzwischen/)).not.toBeInTheDocument();
    await waitFor(() => expect(e.sent('preview_payment').at(-1)).toMatchObject({ seenOpen: [{ documentId: '1', seenOpenMinor: 60000 }] }));
  });

  it('after a booking of its own the row starts afresh, with what is open now and no note', async () => {
    const e = engine();
    const { reread, onBooked } = show(e, [ITEMS[0]!], undefined, '1');
    await userEvent.clear(amount());
    await userEvent.type(amount(), '400');
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(onBooked).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'p1' }));
    expect(pay()).toBeDisabled();
    reread([paid('1', 100000, 60000, '2026-09-04')]);
    expect(amount()).toHaveValue('600.00');
    expect(screen.queryByText(/inzwischen/)).not.toBeInTheDocument();
    // The legitimate second equal part: a new press, on what stands there now.
    await userEvent.clear(amount());
    await userEvent.type(amount(), '400');
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(2));
    const keys = e.sent('record_payment').map((c) => c.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a credit is given only to an invoice that still stands as shown', async () => {
    const e = engine();
    judge(e, { 1: 60000 });
    const { onStale, onAssigned } = show(e, [...ITEMS, CREDIT], undefined, undefined, false, [{ currency: 'CHF', amountMinor: 30000 }]);
    await userEvent.click(tick('1'));
    await userEvent.click(screen.getByRole('button', { name: '300.00 zuweisen' }));
    expect(await screen.findByText('Nichts gebucht. R-1: inzwischen 400.00 beglichen, offen 600.00')).toBeInTheDocument();
    expect(onStale).toHaveBeenCalled();
    expect(onAssigned).not.toHaveBeenCalled();
    // The money without an invoice goes along as shown: the engine refuses if it has moved.
    expect(e.sent('allocate_payment')).toEqual([expect.objectContaining({ seenOpen: [expect.objectContaining({ documentId: '1', seenUnassignedMinor: 30000 })] })]);
  });

  it('a refused press never changes the amount, also when nobody typed it', async () => {
    const e = engine();
    const open: Record<string, number> = { 1: 100000 };
    judge(e, open);
    const { reread } = show(e, [ITEMS[0]!], undefined, '1');
    expect(amount()).toHaveValue("1'000.00");
    await waitFor(() => expect(pay()).toBeEnabled());
    open['1'] = 60000;
    await userEvent.click(pay());
    expect(await screen.findByText('Nichts gebucht. R-1: inzwischen 400.00 beglichen, offen 600.00')).toBeInTheDocument();
    reread([paid('1', 100000, 60000, '2026-09-04')]);
    expect(amount()).toHaveValue("1'000.00");
    // And read once more, by whatever makes the page read: it still stands.
    reread([paid('1', 100000, 50000, '2026-09-04')]);
    expect(amount()).toHaveValue("1'000.00");
  });

  it('money that came in without an invoice is said once: by its own line, or beside the amount where that line is not shown', async () => {
    const credit = { ...ITEMS[0]!, kind: 'on_account' as const, documentId: null, paymentId: 'p9', number: null, openMinor: -60000 };
    const have = [{ currency: 'CHF', amountMinor: 60000 }];
    const e = engine();
    const { reread, unmount } = show(e, [ITEMS[0]!, credit], undefined, undefined, false, have);
    expect(await screen.findByText(/^Guthaben 600\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/Nicht zugeordnet/)).not.toBeInTheDocument();
    // The engine is told all the same what the person saw.
    await waitFor(() => expect(e.sent('preview_payment').at(-1)).toMatchObject({ seenOpen: [{ documentId: '1', seenUnassignedMinor: 60000 }] }));
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(e.sent('record_payment')[0]).toMatchObject({ seenOpen: [{ documentId: '1', seenUnassignedMinor: 60000 }] }));
    // A second receipt the rows do not hold yet: the amount beside it says the whole.
    reread([ITEMS[0]!, credit], [{ currency: 'CHF', amountMinor: 90000 }]);
    expect(screen.getByText('Nicht zugeordnet: 900.00')).toBeInTheDocument();
    unmount();
    // On a phone the credit's line may stand below the button: the amount keeps its word.
    show(engine(), [ITEMS[0]!, credit], undefined, undefined, false, have, true);
    expect(await screen.findByText('Nicht zugeordnet: 600.00')).toBeInTheDocument();
  });

  // The table of `docs/planning/lane-rulings/ui-paid-back-states.md`: what waits and what was paid back, never netted.
  describe.each(['line', 'lines'] as const)('money that waits and money paid back stand side by side, and what waits is exactly what is sent (as %s)', (form) => {
    beforeEach(() => {
      shape = form;
    });
    const line = (key: string, minor: number, over: Partial<OpenItem> = {}) => item({ kind: 'on_account', paymentId: key, openMinor: -minor, issueDate: '2026-11-03', ...over });
    const back = (minor: number) => line('p-back', -minor, { direction: 'outgoing' });
    const chf = (amountMinor: number) => ({ currency: 'CHF', amountMinor });
    const eur = { currency: 'EUR', amountMinor: 30000 };
    const waits = (amount: string) => `Nicht zugeordnet: ${amount}`;
    const gone = 'Zurückbezahlt, ohne Gutschrift: 300.00';
    it.each<[row: string, items: OpenItem[], unassigned: Credits, desktop: string[], phone: string[], sent: number]>([
      ['1 nothing', [], [], [], [], 0],
      ['2 a receipt waits', [line('a', 30000)], [chf(30000)], [], [waits('300.00')], 30000],
      ['3 partly assigned', [line('a', 10000)], [chf(10000)], [], [waits('100.00')], 10000],
      ['4 all assigned', [], [chf(0)], [], [], 0],
      ['5 a refund alone', [back(30000)], [], [], [], 0],
      ['6 a receipt dated ahead', [], [chf(30000)], [waits('300.00')], [waits('300.00')], 30000],
      ['7 received and paid back', [line('a', 30000), back(30000)], [chf(30000)], [], [waits('300.00'), gone], 30000],
      ['8 paid back, and a receipt dated ahead', [back(30000)], [chf(30000)], [waits('300.00'), gone], [waits('300.00'), gone], 30000],
      ['9 more paid back than received', [line('a', 10000), back(30000)], [chf(10000)], [], [waits('100.00'), gone], 10000],
      ['10 one with a line, one dated ahead', [line('a', 30000)], [chf(50000)], [waits('500.00')], [waits('500.00')], 50000],
      ['12 in euros, with its line', [line('a', 30000, { currency: 'EUR' })], [eur], [], [], 0],
      ['12b in euros, dated ahead', [], [eur], [waits('EUR 300.00')], [waits('EUR 300.00')], 0],
      ['12c in euros with its line, in francs dated ahead', [line('a', 30000, { currency: 'EUR' })], [eur, chf(30000)], [waits('300.00')], [waits('300.00')], 30000],
      ['13 its reversal is dated ahead', [line('a', 30000)], [], [], [], 0],
      ['a Mahngebühr without a payment is not one of the lines', [line('a', 30000), line('x', 500, { paymentId: null })], [chf(30000)], [], [waits('300.00')], 30000],
    ])('%s', async (_row, items, unassigned, desktop, phone, sent) => {
      const said = (of: HTMLElement) => [...of.querySelectorAll('.pay-line-unassigned')].map((s) => s.textContent?.replace(/\s/g, ' '));
      const e = engine();
      const wide = show(e, [ITEMS[0]!, ...items], undefined, undefined, false, unassigned);
      expect(said(wide.container)).toEqual(desktop);
      await waitFor(() => expect(e.sent('preview_payment').at(-1)).toMatchObject({ seenOpen: [{ documentId: '1', seenUnassignedMinor: sent }] }));
      wide.unmount();
      expect(said(show(engine(), [ITEMS[0]!, ...items], undefined, undefined, false, unassigned, true).container)).toEqual(phone);
      await waitFor(() => expect(pay()).toBeEnabled());
    });
  });

  it('a credit in another currency names it', async () => {
    const credit = { ...ITEMS[0]!, kind: 'on_account' as const, documentId: null, paymentId: 'p8', number: null, currency: 'EUR', openMinor: -60000 };
    show(engine(), [ITEMS[0]!, credit]);
    expect(await screen.findByText(/^Guthaben EUR 600\.00/)).toBeInTheDocument();
  });

  it('a receipt without an invoice stands beside the amount before the press, and one that came in meanwhile refuses it', async () => {
    const e = engine();
    let parked = 0;
    e.answers.record_payment = (i) => {
      const [s] = i.seenOpen as { documentId: string; seenOpenMinor: number; seenUnassignedMinor: number }[];
      return s!.seenUnassignedMinor === parked ? ok({ paymentId: 'p1' }) : { status: 422, body: { ok: false, error: 'open_amount_changed', documents: [{ ...s!, number: 'R-1', openMinor: s!.seenOpenMinor, unassignedMinor: parked }] } };
    };
    const { reread, onBooked } = show(e, [ITEMS[0]!], undefined, '1');
    expect(screen.queryByText(/Nicht zugeordnet/)).not.toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
    parked = 60000;
    await userEvent.click(pay());
    expect(await screen.findByText('Nichts gebucht. Nicht zugeordnet: inzwischen 600.00')).toBeInTheDocument();
    reread([ITEMS[0]!], [{ currency: 'CHF', amountMinor: 60000 }]);
    expect(screen.getByText('Nicht zugeordnet: 600.00')).toBeInTheDocument();
    expect(amount()).toHaveValue("1'000.00");
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.sent('record_payment').map((i) => i.seenOpen)).toEqual([
      [{ documentId: '1', seenOpenMinor: 100000, seenUnassignedMinor: 0 }],
      [{ documentId: '1', seenOpenMinor: 100000, seenUnassignedMinor: 60000 }],
    ]);
  });
});

describe('the message after it', () => {
  const booked = { paymentId: 'p1', amountMinor: 130000, currency: 'CHF', late: false, owedAfterMinor: 45000, creditMinor: 0 };

  it('says what was booked and what is left, and reverses it once however often it is pressed', async () => {
    const e = engine();
    const onChanged = vi.fn();
    const { result } = renderHook(() => useMoneyToast('ws', onChanged), { wrapper: around(e) });
    act(() => result.current.booked(booked));
    expect(result.current.toast).toMatchObject({ tone: 'success', message: "Zahlung gebucht: CHF 1'300.00, noch offen 450.00", undo: { label: 'Stornieren' } });
    const undo = result.current.toast!.undo!;
    act(() => { undo.run(); undo.run(); });
    await waitFor(() => expect(result.current.toast?.message).toBe('Storniert'));
    expect(e.sent('reverse_payment')).toEqual([{ workspaceId: 'ws', paymentId: 'p1', idempotencyKey: expect.any(String), intent: 'reverse_payment' }]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a lost answer keeps the way back under the same key; a refusal says it is still booked', async () => {
    const e = engine();
    e.answers.reverse_payment = () => ({ status: 0, body: { ok: false, error: 'transport_error' } });
    const { result } = renderHook(() => useMoneyToast('ws', vi.fn()), { wrapper: around(e) });
    act(() => result.current.booked(booked));
    act(() => result.current.toast!.undo!.run());
    await waitFor(() => expect(result.current.toast?.message).toMatch(/^Keine Antwort/));
    e.answers.reverse_payment = () => ({ status: 422, body: { ok: false, error: 'period_locked' } });
    act(() => result.current.toast!.undo!.run());
    await waitFor(() => expect(result.current.toast?.message).toMatch(/^Nicht storniert/));
    const keys = e.sent('reverse_payment').map((c) => c.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a payment a bank line holds says where it is undone, and offers no second try', async () => {
    const e = engine();
    e.answers.reverse_payment = () => ({ status: 422, body: { ok: false, error: 'owned_by', owner: 'bank_line' } });
    const { result } = renderHook(() => useMoneyToast('ws', vi.fn()), { wrapper: around(e) });
    act(() => result.current.booked(booked));
    act(() => result.current.toast!.undo!.run());
    await waitFor(() => expect(result.current.toast?.message).toBe('Nicht storniert. Die Zahlung hängt an einer Bankzeile, löse sie zuerst dort.'));
    expect(result.current.toast!.undo).toBeUndefined();
  });

  it('an assigned credit offers no way back, because there is none', () => {
    const e = engine();
    const { result } = renderHook(() => useMoneyToast('ws', vi.fn()), { wrapper: around(e) });
    act(() => result.current.assigned({ amountMinor: 25000, currency: 'CHF', owedAfterMinor: 0 }));
    expect(result.current.toast).toMatchObject({ message: 'Guthaben zugewiesen: CHF 250.00' });
    expect(result.current.toast!.undo).toBeUndefined();
  });
});

/**
 * THE DEFAULT FORM (`open_items.pay_in_row = lines`, the owner's pick of 24.12.2026, «Lines on the list's columns»):
 * payment, what remains, every credit and the reminder are one line each. What is sent is what the other forms send.
 */
describe('as lines on the list\'s columns', () => {
  beforeEach(() => {
    shape = 'lines';
  });
  const lineOf = (text: string) => screen.getByText(text).closest('.row-line') as HTMLElement;

  it('the payment is the first line, and what the customer owes after it stands under the amounts, as its own line', async () => {
    const e = engine();
    const { container } = show(e, ITEMS, undefined, '2');
    const all = [...container.querySelectorAll('.row-line')];
    expect(within(all[0] as HTMLElement).getByText('Zahlung')).toBeInTheDocument();
    expect(within(all[0] as HTMLElement).getByRole('textbox', { name: 'Betrag CHF' })).toHaveValue('500.00');
    expect(within(all[0] as HTMLElement).getByRole('button', { name: 'Zahlung buchen' })).toBeInTheDocument();
    const sum = lineOf('Kunde schuldet danach');
    expect(all[1]).toBe(sum);
    await waitFor(() => expect(sum.querySelector('.row-line-amount')).toHaveTextContent("1'250.00"));
  });

  it('books what the line shows, once: the same request as the other forms', async () => {
    const e = engine();
    const { onBooked } = show(e, ITEMS, undefined, '2');
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.dblClick(pay());
    await waitFor(() => expect(onBooked).toHaveBeenCalledTimes(1));
    expect(e.sent('record_payment')).toHaveLength(1);
    const previewed = e.sent('preview_payment').at(-1)!;
    expect(e.sent('record_payment')[0]).toMatchObject({ amountMinor: 50000, currency: 'CHF', allocations: previewed.allocations, seenOpen: [{ documentId: '2', seenOpenMinor: 50000 }] });
  });

  it('a credit is a line with its day and its amount, and one word on its button; a press gives it once, and never more than is owed', async () => {
    const e = engine();
    const { onAssigned } = show(e, [...ITEMS, CREDIT]);
    const credit = lineOf('Guthaben');
    expect(credit.querySelector('.row-line-date')).toHaveTextContent('03.11.2026');
    expect(credit.querySelector('.row-line-amount')).toHaveTextContent('300.00');
    // Nothing ticked: the button stands where it will be, and says why it does nothing.
    expect(within(credit).getByRole('button', { name: 'Zuweisen' })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(tick('3'));
    // 250.00 are owed on it: the line says how much of the 300.00 goes, the button keeps its one word.
    expect(within(credit).getByText('davon 250.00')).toBeInTheDocument();
    const give = within(credit).getByRole('button', { name: '250.00 zuweisen' });
    expect(give).toHaveTextContent(/^Zuweisen$/);
    await userEvent.dblClick(give);
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ amountMinor: 25000, currency: 'CHF', owedAfterMinor: 150000 }));
    expect(e.sent('allocate_payment')).toHaveLength(1);
    expect(e.sent('allocate_payment')[0]).toMatchObject({ paymentId: 'p-credit', intent: 'allocate_payment', allocations: [{ targetId: '3', amountMinor: 25000 }] });
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('a credit whose answer was lost is asked again under the same key', async () => {
    const e = engine();
    const { onStale } = show(e, [...ITEMS, CREDIT]);
    await userEvent.click(tick('1'));
    e.answers.allocate_payment = () => ({ status: 0, body: { ok: false, error: 'transport_error' } });
    await userEvent.click(screen.getByRole('button', { name: '300.00 zuweisen' }));
    await screen.findByRole('alert');
    expect(onStale).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: '300.00 zuweisen' }));
    await waitFor(() => expect(e.sent('allocate_payment')).toHaveLength(2));
    const keys = e.sent('allocate_payment').map((c) => c.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it('every act of the lines is a button of the same kind, each in the act place of its line', async () => {
    const e = engine();
    const onLetter = vi.fn();
    const { container } = render(<PayBlock workspaceId="ws" customerId="c1" items={[...ITEMS, CREDIT]} unassigned={[]} base="CHF" onLetter={onLetter} onBooked={vi.fn()} onAssigned={vi.fn()} onStale={vi.fn()} />, { wrapper: around(e) });
    await userEvent.click(tick('1'));
    const acts = [...container.querySelectorAll('.row-line-act')].flatMap((cell) => [...cell.querySelectorAll('button, a')]);
    expect(acts.map((b) => b.textContent)).toEqual(['Zahlung buchen', 'Zuweisen', 'Mahnbrief']);
    for (const b of acts) expect(b.className).not.toContain('btn--sm');
    // One main act (S3): the payment. The others are secondary.
    expect(acts.filter((b) => b.className.includes('btn--primary'))).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Mahnbrief' }));
    expect(onLetter).toHaveBeenCalledTimes(1);
  });

  it('the reminder is the last line and says how far it is', async () => {
    const e = engine();
    const { container } = render(<PayBlock workspaceId="ws" customerId="c1" items={[item({ documentId: '9', number: 'R-9', openMinor: 10000, dunningLevel: 2 })]} unassigned={[]} base="CHF" invoiceId="9" onLetter={vi.fn()} onBooked={vi.fn()} onAssigned={vi.fn()} onStale={vi.fn()} />, { wrapper: around(e) });
    const last = [...container.querySelectorAll('.row-line')].at(-1) as HTMLElement;
    expect(within(last).getByText('Mahnung')).toBeInTheDocument();
    expect(within(last).getByText('Stufe 2')).toBeInTheDocument();
    expect(within(last).getByRole('button', { name: 'Mahnbrief' })).toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
  });

  it('a credit note nobody uses up is a line that leads to the payments page, filled in', () => {
    const PART = item({ documentId: 'd', number: 'R-d', openMinor: 48100, creditedOpenMinor: 108100, grossMinor: 108100, paidMinor: 60000 });
    const NOTE = item({ documentId: 'g', number: 'G-1', direction: 'outgoing', openMinor: -108100, creditedDocumentId: 'd' });
    show(engine(), [PART, NOTE]);
    const note = lineOf('Gutschrift');
    expect(note.querySelector('.row-line-amount')).toHaveTextContent('600.00');
    const out = new URL(within(note).getByRole('link', { name: 'Auszahlen' }).getAttribute('href')!, 'http://x');
    expect([out.pathname, Object.fromEntries(out.searchParams)]).toEqual(['/payments/new', { direction: 'outgoing', counterparty: 'c1', amount: '600.00' }]);
  });

  it('without the right: no field and nothing to press, padlocks where the buttons will be', () => {
    const e = engine();
    show(e, [...ITEMS, CREDIT], { role: 'reader', can: (c: string) => c !== CAP.pay } as unknown as Capabilities);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    for (const name of ['Zahlung buchen', 'Zuweisen']) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    expect(e.sent('record_payment')).toHaveLength(0);
  });

  it('several invoices: the reminder line says the furthest step, a letter that waits before a day from which one is due', async () => {
    const rows = [
      { documentId: '1', reminder: { level: 0, on: null, drafted: null, next: { level: 1, from: '2027-01-12' } } },
      { documentId: '2', reminder: { level: 0, on: null, drafted: 1, next: null } },
    ] as unknown as InvoiceRow[];
    const { container } = render(<PayBlock workspaceId="ws" customerId="c1" items={ITEMS} reminders={rows} unassigned={[]} base="CHF" onLetter={vi.fn()} onBooked={vi.fn()} onAssigned={vi.fn()} onStale={vi.fn()} />, { wrapper: around(engine()) });
    const last = [...container.querySelectorAll('.row-line')].at(-1) as HTMLElement;
    expect(within(last).getByText('Mahnung')).toBeInTheDocument();
    expect(last.querySelector('.row-line-detail')!.textContent).toMatch(/bereit/);
    expect(last.querySelector('.row-line-detail')!.textContent).not.toMatch(/12\.01/);
    await screen.findByRole('button', { name: /auswählen/ });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  });

  it.each<[string, unknown[], RegExp]>([
    ['a letter that waits speaks before a higher step sent, as the engine orders it', [{ level: 3, on: '2026-11-02', drafted: null, next: null }, { level: 0, on: null, drafted: 1, next: null }], /Stufe 1 bereit/],
    ['a state with nothing to say never hides a day from which one is due', [{ level: 0, on: null, drafted: null, next: null }, { level: 0, on: null, drafted: null, next: { level: 1, from: '2027-01-12' } }], /möglich ab 12\.01/],
  ])('the reminder line of several invoices: %s', async (_name, states, says) => {
    const rows = states.map((reminder, i) => ({ documentId: String(i + 1), reminder })) as unknown as InvoiceRow[];
    const { container } = render(<PayBlock workspaceId="ws" customerId="c1" items={ITEMS} reminders={rows} unassigned={[]} base="CHF" onLetter={vi.fn()} onBooked={vi.fn()} onAssigned={vi.fn()} onStale={vi.fn()} />, { wrapper: around(engine()) });
    expect(([...container.querySelectorAll('.row-line')].at(-1) as HTMLElement).querySelector('.row-line-detail')!.textContent).toMatch(says);
    await screen.findByRole('button', { name: /auswählen/ });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  });

  it('an emptied amount says no figure for what they owe after it, and the button is off', async () => {
    show(engine(), ITEMS, undefined, '2');
    const sum = () => lineOf('Kunde schuldet danach').querySelector('.row-line-amount') as HTMLElement;
    await waitFor(() => expect(sum()).toHaveTextContent("1'250.00"));
    await userEvent.clear(amount());
    await waitFor(() => expect(sum()).toBeEmptyDOMElement());
    expect(pay()).toHaveAttribute('aria-disabled', 'true');
  });

  it('on a phone the fields carry their names beside them', async () => {
    show(engine(), ITEMS, undefined, '2', false, [], true);
    for (const name of ['Konto', 'Datum', 'Betrag CHF']) expect(screen.getByText(name, { selector: '.pay-lines-name' })).toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
  });

  it('has no accessibility violation', async () => {
    const { container } = show(engine(), [...ITEMS, CREDIT]);
    await userEvent.click(tick('1'));
    expect(await axe(container)).toHaveNoViolations();
  });
});
