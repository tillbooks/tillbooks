/**
 * The values of Offene Posten that are changed where they stand (the owner's pick «In der Tabelle», 25.12.2026): what each
 * choice sends, what a refusal says, what the way back sends, and what a person without the right sees.
 *
 * The engine is a stand-in that records every call. Every name and figure is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type RestResponse } from '../../../lib/client';
import { addDays } from '../../../lib/bookDay';
import { CapabilitiesContext, CAP, type Capabilities } from '../../../lib/capabilities';
import { I18nProvider, formatDate } from '../../../i18n';
import type { ToastState } from '../../Agent/DecisionToast';
import type { OpenItem } from '../model';
import { ChangesProvider } from './Changes';
import { DueCell, HeldCell, InvoiceMenu, PaidCell } from './cells';
import { PhoneInvoices } from './PhoneInvoices';
import { CustomerLine, pauseDefault } from './CustomerLine';
import { blockScopeOf, blockScopeToSend, moreDaysOf, pauseUntilOf } from './offers';

const TODAY = '2026-11-20';
vi.mock('../../../lib/bookDay', async (original) => ({ ...(await original<Record<string, unknown>>()), bookToday: () => TODAY }));

type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, more: Input = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...more } });

const PRINTED = addDays(TODAY, -20);

const invoice = (over: Partial<OpenItem> = {}): OpenItem => ({
  kind: 'document', direction: 'incoming', documentId: 'd1', paymentId: null, number: 'R-1', customerId: 'c1', customerName: 'Muster Holzbau AG', issueDate: addDays(PRINTED, -30), dueDate: PRINTED, originalDueDate: PRINTED,
  currency: 'CHF', grossMinor: 100000, paidMinor: 15000, openMinor: 85000, baseOpenMinor: 85000, daysOverdue: 20, overdue: true, bucket: 'd0_30', dunningLevel: 0, dunningFeeMinor: 0, creditedDocumentId: null, creditedOpenMinor: 0, heldBackMinor: 0, ...over,
});

function engine() {
  const calls: { action: string; input: Input }[] = [];
  const standing = { state: 'active', block: null, pausedFrom: null, pausedTo: null, activeUntil: null, creditLimitMinor: 500000 };
  const answers: Record<string, (input: Input) => RestResponse> = {
    extend_invoice_due_date: () => ok(),
    list_payments: () => ok({ payments: [{ id: 'p1', date: '2026-07-15', status: 'posted', allocations: [{ id: 'a1', targetKind: 'document', targetId: 'd1', amountMinor: 15000 }] }] }),
    release_payment_allocation: () => ok(),
    allocate_payment: () => ok(),
    list_held_back: () => ok({ heldBack: [], reasons: ['goods_damaged', 'price_disagreed'], openMinor: 85000 }),
    record_held_back: () => ok({ heldBack: {} }),
    settle_held_back: () => ok({ heldBack: {} }),
    contacts_standing: () => ok(standing),
    contacts_exposure: () => ok({ totalMinor: 620000, complete: true }),
    get_contact: () => ok({ contact: { id: 'c1', kind: 'company', name: 'Muster Holzbau AG' }, headOffice: null }),
    contacts_set_standing: () => ok(),
    contacts_set_credit_limit: () => ok(),
    contacts_set_head_office: () => ok(),
    list_contacts: () => ok({ contacts: [{ id: 'c1', kind: 'company', name: 'Muster Holzbau AG' }, { id: 'c2', kind: 'company', name: 'Beispiel Holding AG' }, { id: 'c3', kind: 'person', name: 'Erika Beispiel' }] }),
  };
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    return answers[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  return { client, calls, answers, standing, sent: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

function show(e: ReturnType<typeof engine>, children: ReactNode, caps?: Capabilities, provider = true) {
  const says: Omit<ToastState, 'id'>[] = [];
  const reread = vi.fn();
  const done = vi.fn();
  const inner = provider ? <ChangesProvider workspaceId="ws" say={(toast) => says.push(toast)} done={done} reread={reread}>{children}</ChangesProvider> : children;
  const tree = (
    <TillClientProvider client={e.client}>
      <I18nProvider>
        <MemoryRouter>{inner}</MemoryRouter>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(caps === undefined ? tree : <CapabilitiesContext.Provider value={caps}>{tree}</CapabilitiesContext.Provider>);
  return { ...view, says, reread, done };
}
const without = (...missing: string[]) => ({ role: 'reader', can: (c: string) => !missing.includes(c) }) as unknown as Capabilities;
const pick = (name: string | RegExp) => userEvent.click(screen.getByRole('radio', { name }));

afterEach(cleanup);

describe('the due day, changed where it stands', () => {
  it('a choice sends the day once, says it, and the way back takes the extension back', async () => {
    const e = engine();
    const { says, reread, done } = show(e, <DueCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Fällig, R-1' }));
    expect(screen.getByRole('radio', { name: /Wie gedruckt/ })).toBeChecked();
    expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations();
    await pick(/In 30 Tagen/);
    await waitFor(() => expect(says).toHaveLength(1));
    const sent = e.sent('extend_invoice_due_date');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ workspaceId: 'ws', documentId: 'd1', newDueDate: addDays(TODAY, 30) });
    expect(sent[0]?.takeBack).toBeUndefined();
    expect(typeof sent[0]?.idempotencyKey).toBe('string');
    expect(reread).toHaveBeenCalledTimes(1);
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('extend_invoice_due_date')).toHaveLength(2));
    expect(e.sent('extend_invoice_due_date')[1]).toMatchObject({ documentId: 'd1', takeBack: true });
    expect(e.sent('extend_invoice_due_date')[1]?.idempotencyKey).not.toBe(sent[0]?.idempotencyKey);
    // Taken back: the message goes, and nothing new is said.
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(says).toHaveLength(1);
    expect(says[0]?.message).toBe(`Mehr Zeit bis ${formatDate(addDays(TODAY, 30))}`);
  });

  it('an invoice with more time shows the printed day on the clock, and «Wie gedruckt» takes the time back', async () => {
    const e = engine();
    const later = addDays(TODAY, 9);
    const { says } = show(e, <DueCell item={invoice({ dueDate: later, overdue: false, daysOverdue: 0 })} />);
    const day = screen.getByRole('button', { name: 'Fällig, R-1' });
    await userEvent.hover(day);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(`Gedruckt: ${formatDate(PRINTED)}`);
    await userEvent.click(day);
    await pick(/Wie gedruckt/);
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('extend_invoice_due_date')[0]).toMatchObject({ takeBack: true });
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('extend_invoice_due_date')).toHaveLength(2));
    expect(e.sent('extend_invoice_due_date')[1]).toMatchObject({ newDueDate: later });
  });

  it('a refusal stands in the list in words and nothing is said as stored', async () => {
    const e = engine();
    e.answers.extend_invoice_due_date = () => no('extension_too_long', { maxDays: 21 });
    const { says, reread } = show(e, <DueCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Fällig, R-1' }));
    await pick(/In 60 Tagen/);
    expect(await screen.findByText('Mehr als 21 Tage erlaubt die Einstellung nicht.')).toBeInTheDocument();
    expect(says).toHaveLength(0);
    expect(reread).not.toHaveBeenCalled();
  });

  it('without the right, and outside a page that changes, the day is plain text', () => {
    const e = engine();
    show(e, <DueCell item={invoice()} />, without(CAP.dun));
    expect(screen.queryByRole('button', { name: 'Fällig, R-1' })).not.toBeInTheDocument();
    cleanup();
    show(e, <DueCell item={invoice()} />, undefined, false);
    expect(screen.queryByRole('button', { name: 'Fällig, R-1' })).not.toBeInTheDocument();
    // The cell itself asks the engine nothing. (The page reads its offers for somebody who may still change a customer.)
    expect(e.calls.filter((c) => c.action !== 'settings_get')).toHaveLength(0);
  });
});

describe('another day, typed', () => {
  const typed = async (text: string) => {
    const e = engine();
    const shown = show(e, <DueCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Fällig, R-1' }));
    const field = screen.getByRole('textbox', { name: 'Anderer Tag' });
    await userEvent.type(field, text);
    return { e, field, ...shown };
  };

  it('is sent with Enter', async () => {
    const { e, says } = await typed(`${formatDate(addDays(TODAY, 5))}{Enter}`);
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('extend_invoice_due_date')).toMatchObject([{ newDueDate: addDays(TODAY, 5) }]);
  });

  it('what is no day, and a day not after the printed one, is said in words with the field marked, and nothing is sent', async () => {
    const { e, field, says } = await typed('abc{Enter}');
    expect(says).toMatchObject([{ tone: 'warn', message: 'Kein Datum: abc' }]);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await userEvent.clear(field);
    await userEvent.type(field, `${formatDate(PRINTED)}{Enter}`);
    expect(says[1]).toMatchObject({ tone: 'warn', message: 'Der neue Tag muss nach dem gedruckten liegen' });
    expect(e.sent('extend_invoice_due_date')).toHaveLength(0);
  });
});

describe('the invoices on the phone', () => {
  const list = (over: Partial<OpenItem> = {}) => <PhoneInvoices invoices={[invoice(over)]} changes tick={() => null} part={() => null} />;

  it('each invoice shows its due day, what is paid, what is held back and the three dots, all to be changed there', async () => {
    const e = engine();
    e.answers.list_held_back = () => ok({ heldBack: [{ heldBackId: 'h1', documentId: 'd1', amountMinor: 5000, reasonCode: 'goods_damaged', status: 'open' }], reasons: ['goods_damaged'], openMinor: 85000 });
    show(e, list({ heldBackMinor: 5000 }));
    const row = within(screen.getByRole('listitem'));
    expect(row.getByRole('button', { name: 'Fällig, R-1' })).toHaveTextContent(formatDate(PRINTED));
    expect(row.getByText('Bezahlt:')).toBeInTheDocument();
    expect(row.getByRole('button', { name: 'Zahlungen, R-1' })).toHaveTextContent('CHF 150.00');
    expect(row.getByRole('button', { name: 'Zurückbehalten, R-1' })).toHaveTextContent('CHF 50.00');
    expect(row.getByText('CHF 850.00')).toBeInTheDocument();
    await userEvent.click(row.getByRole('button', { name: 'Mehr zu R-1' }));
    expect(screen.getByRole('menuitem', { name: 'Betrag zurückbehalten' })).toBeInTheDocument();
  });

  it('nothing paid and nothing held back: no word without its value', () => {
    show(engine(), list({ paidMinor: 0 }));
    expect(screen.queryByText('Bezahlt:')).not.toBeInTheDocument();
    expect(screen.queryByText('Zurückbehalten:')).not.toBeInTheDocument();
  });
});

describe('the first offers are the company\'s (D172)', () => {
  const setting = (values: Record<string, unknown>) => (input: Input) => ok({ setting: { key: input.key, value: values[String(input.key)] } });

  it('reads the day steps: whole days 1 to 365, each once, rising; anything else is the default', () => {
    expect(moreDaysOf('7, 21')).toEqual([7, 21]);
    expect(moreDaysOf('60,14 , 14')).toEqual([14, 60]);
    expect(moreDaysOf('')).toEqual([14, 30, 60]);
    expect(moreDaysOf('14, bald')).toEqual([14, 30, 60]);
    expect(moreDaysOf('0, 400')).toEqual([14, 30, 60]);
    // Never half a list: one step out of range and the default stands.
    expect(moreDaysOf('14, 366')).toEqual([14, 30, 60]);
    expect(moreDaysOf('007, 21,')).toEqual([7, 21]);
    expect(moreDaysOf('1.5')).toEqual([14, 30, 60]);
    expect(moreDaysOf(undefined)).toEqual([14, 30, 60]);
  });

  it('a pause runs to the day the setting names, the end of next month where it names nothing known', () => {
    expect(pauseDefault('2026-11-20', 'end_of_month')).toBe('2026-11-30');
    expect(pauseDefault('2026-11-20', 'end_of_next_month')).toBe('2026-12-31');
    expect(pauseDefault('2026-12-20', 'end_of_next_month')).toBe('2027-01-31');
    expect(pauseDefault('2026-01-31', 'end_of_next_month')).toBe('2026-02-28');
    expect(pauseDefault('2026-11-20', 'days_30')).toBe(addDays('2026-11-20', 30));
    expect(pauseDefault('2026-11-20', 'days_90')).toBe(addDays('2026-11-20', 90));
    expect(pauseUntilOf('für immer')).toBe('end_of_next_month');
    expect(blockScopeOf('nichts')).toBe('all');
    // The company's scope, but never narrower than a block in force (orders, then orders and invoices, then all).
    expect(blockScopeToSend('orders', null)).toBe('orders');
    expect(blockScopeToSend('orders', 'all')).toBe('all');
    expect(blockScopeToSend('orders', 'invoices')).toBe('invoices');
    expect(blockScopeToSend('invoices', 'orders')).toBe('invoices');
    expect(blockScopeToSend('all', 'orders')).toBe('all');
  });

  it('the due day offers the company\'s steps and sends the day of the step picked', async () => {
    const e = engine();
    e.answers.settings_get = setting({ 'open_items.more_time_days': '7, 21' });
    show(e, <DueCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Fällig, R-1' }));
    await pick(/^In 21 Tagen/);
    await waitFor(() => expect(e.sent('extend_invoice_due_date')).toHaveLength(1));
    expect(e.sent('extend_invoice_due_date')[0]).toMatchObject({ documentId: 'd1', newDueDate: addDays(TODAY, 21) });
    expect(e.sent('settings_get').map((i) => i.key)).toContain('open_items.more_time_days');
  });

  it('the customer line pauses to the company\'s day and blocks what the company says a block stops', async () => {
    const e = engine();
    e.answers.settings_get = setting({ 'contacts.pause_until': 'days_30', 'contacts.block_scope': 'orders' });
    show(e, <CustomerLine customerId="c1" base="CHF" />);
    await screen.findByText('Stand');
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Keine Aufträge bis/ })).toHaveTextContent(formatDate(addDays(TODAY, 30))));
    // One entry with one day: no other day is typed here.
    expect(within(screen.getByRole('dialog')).queryAllByRole('textbox')).toHaveLength(0);
    await pick('Gesperrt');
    await waitFor(() => expect(e.sent('contacts_set_standing')).toHaveLength(1));
    expect(e.sent('contacts_set_standing')[0]).toMatchObject({ contactId: 'c1', blockScope: 'orders', blockReason: 'Gesperrt in Offene Posten' });
  });
});

describe('the first offers, where a wrong one would do harm', () => {
  const setting = (values: Record<string, unknown>) => (input: Input) => ok({ setting: { key: input.key, value: values[String(input.key)] } });

  it('a customer already blocked wider keeps that block: the ticked «Gesperrt» only closes', async () => {
    const e = engine();
    e.answers.settings_get = setting({ 'contacts.block_scope': 'orders' });
    Object.assign(e.standing, { state: 'blocked', block: { scope: 'all', reason: 'Konkurs droht', by: 'u1', at: '2026-11-03T09:00:00.000Z' } });
    show(e, <CustomerLine customerId="c1" base="CHF" />);
    await screen.findByText('Stand');
    await waitFor(() => expect(e.sent('settings_get').map((i) => i.key)).toContain('contacts.block_scope'));
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    expect(screen.getByRole('radio', { name: 'Gesperrt' })).toBeChecked();
    await pick('Gesperrt');
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Gesperrt' })).not.toBeInTheDocument());
    expect(e.sent('contacts_set_standing')).toHaveLength(0);
  });

  it('the pause sent runs to the company\'s day', async () => {
    const e = engine();
    e.answers.settings_get = setting({ 'contacts.pause_until': 'days_30' });
    show(e, <CustomerLine customerId="c1" base="CHF" />);
    await screen.findByText('Stand');
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Keine Aufträge bis/ })).toHaveTextContent(formatDate(addDays(TODAY, 30))));
    await pick(/Keine Aufträge bis/);
    await waitFor(() => expect(e.sent('contacts_set_standing')).toHaveLength(1));
    expect(e.sent('contacts_set_standing')[0]).toMatchObject({ blockScope: null, pausedFrom: TODAY, pausedTo: addDays(TODAY, 30) });
  });

  it('a page reads each offer once, however many rows it shows, and a reader causes no read at all', async () => {
    const e = engine();
    show(e, <><DueCell item={invoice()} /><DueCell item={invoice({ documentId: 'd2', number: 'R-2' })} /><CustomerLine customerId="c1" base="CHF" /></>);
    await screen.findByText('Stand');
    await waitFor(() => expect(e.sent('settings_get')).toHaveLength(3));
    expect(e.sent('settings_get').map((i) => i.key).sort()).toEqual(['contacts.block_scope', 'contacts.pause_until', 'open_items.more_time_days']);
    cleanup();

    const reader = engine();
    show(reader, <><DueCell item={invoice()} /><CustomerLine customerId="c1" base="CHF" /></>, without(CAP.dun, CAP.manageMasterData));
    await screen.findByText('Stand');
    expect(reader.sent('settings_get')).toHaveLength(0);
  });
});

describe('the payments on an invoice', () => {
  it('a payment is taken off with its own key, and the way back puts the same money on the same invoice', async () => {
    const e = engine();
    const { says } = show(e, <PaidCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlungen, R-1' }));
    await userEvent.click(await screen.findByRole('button', { name: /Von der Rechnung lösen/ }));
    await waitFor(() => expect(says).toHaveLength(1));
    const sent = e.sent('release_payment_allocation');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ workspaceId: 'ws', allocationId: 'a1', intent: 'release_allocation' });
    expect(sent[0]?.reason).toBeUndefined();
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('allocate_payment')).toHaveLength(1));
    expect(e.sent('allocate_payment')[0]).toMatchObject({ workspaceId: 'ws', paymentId: 'p1', allocations: [{ documentId: 'd1', amountMinor: 15000 }] });
    // One currency: the engine works the payment's own amount out itself, a second figure could only disagree.
    expect((e.sent('allocate_payment')[0]?.allocations as Input[])[0]).toEqual({ documentId: 'd1', amountMinor: 15000 });
  });

  it('a payment in another currency goes back with what it took of the payment, so the way back is not refused', async () => {
    const e = engine();
    e.answers.list_payments = () => ok({ payments: [{ id: 'p1', date: '2026-07-15', status: 'posted', allocations: [{ id: 'a1', targetKind: 'document', targetId: 'd1', amountMinor: 20000, paymentAmountMinor: 19000 }] }] });
    const { says } = show(e, <PaidCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlungen, R-1' }));
    await userEvent.click(await screen.findByRole('button', { name: /Von der Rechnung lösen/ }));
    await waitFor(() => expect(says).toHaveLength(1));
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('allocate_payment')).toHaveLength(1));
    expect((e.sent('allocate_payment')[0]?.allocations as Input[])[0]).toEqual({ documentId: 'd1', amountMinor: 20000, paymentAmountMinor: 19000 });
  });

  it('a reason is asked only when the company wants one, and is then sent', async () => {
    const e = engine();
    e.answers.release_payment_allocation = (i) => (typeof i.reason === 'string' ? ok() : no('reason_required'));
    const { says } = show(e, <PaidCell item={invoice()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlungen, R-1' }));
    await userEvent.click(await screen.findByRole('button', { name: /Von der Rechnung lösen/ }));
    const field = await screen.findByRole('textbox', { name: /^Grund, Zahlung vom/ });
    expect(says).toHaveLength(0);
    await userEvent.type(field, 'Falsche Rechnung{Enter}');
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('release_payment_allocation').at(-1)).toMatchObject({ allocationId: 'a1', reason: 'Falsche Rechnung' });
  });

  it('without the rights to pay and to post the amount is plain text', () => {
    const e = engine();
    show(e, <PaidCell item={invoice()} />, without(CAP.post));
    expect(screen.queryByRole('button', { name: 'Zahlungen, R-1' })).not.toBeInTheDocument();
  });
});

describe('what a customer held back', () => {
  it('the amount typed and the reason picked are noted in one call', async () => {
    const e = engine();
    e.answers.record_held_back = () => ok({ heldBack: { heldBackId: 'h9' } });
    const { says, done } = show(e, <InvoiceMenu item={invoice()} onOpenInvoice={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag zurückbehalten' }));
    const amount = await screen.findByRole('textbox', { name: 'Betrag' });
    expect(amount).toHaveValue('850.00');
    await userEvent.clear(amount);
    // No amount, more than is open, or no amount at all: said on the page, and nothing is sent.
    await userEvent.click(screen.getByRole('button', { name: 'Preis abgemacht' }));
    expect(says.at(-1)?.message).toBe('Zuerst den Betrag');
    await userEvent.type(amount, '850.05');
    await userEvent.click(screen.getByRole('button', { name: 'Preis abgemacht' }));
    expect(says.at(-1)?.message).toBe("Höchstens CHF 850.00");
    await userEvent.clear(amount);
    await userEvent.type(amount, 'viel');
    await userEvent.click(screen.getByRole('button', { name: 'Preis abgemacht' }));
    expect(says.at(-1)?.message).toBe('Kein Betrag: viel');
    expect(e.sent('record_held_back')).toHaveLength(0);
    says.length = 0;
    await userEvent.clear(amount);
    await userEvent.type(amount, '42.40');
    await userEvent.click(screen.getByRole('button', { name: 'Preis abgemacht' }));
    await waitFor(() => expect(says).toHaveLength(1));
    const sent = e.sent('record_held_back');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ workspaceId: 'ws', documentId: 'd1', amountMinor: 4240, reasonCode: 'price_disagreed' });
    expect(says[0]?.message).toBe('CHF 42.40 zurückbehalten, Preis abgemacht');
    // The way back takes the note back; it stays on record in the book.
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('settle_held_back')).toHaveLength(1));
    expect(e.sent('settle_held_back')[0]).toMatchObject({ workspaceId: 'ws', heldBackId: 'h9', outcome: 'withdrawn' });
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  });

  it('«Erledigt» is one pick, and the way back opens the note again', async () => {
    const e = engine();
    e.answers.list_held_back = () => ok({ heldBack: [{ heldBackId: 'h1', amountMinor: 4240, standingMinor: 4240, reasonCode: 'quality' }], reasons: ['quality'] });
    const { says } = show(e, <HeldCell item={invoice({ heldBackMinor: 4240 })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zurückbehalten, R-1' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Erledigt' }));
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('settle_held_back')).toHaveLength(1);
    expect(e.sent('settle_held_back')[0]).toMatchObject({ heldBackId: 'h1', outcome: 'withdrawn' });
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('record_held_back')).toHaveLength(1));
    expect(e.sent('record_held_back')[0]).toMatchObject({ heldBackId: 'h1', reopen: true });
  });

  it('a note shows its reason ticked; another reason changes it, and an amount alone is stored with Enter', async () => {
    const e = engine();
    e.answers.list_held_back = () => ok({ heldBack: [{ heldBackId: 'h1', amountMinor: 4240, standingMinor: 4240, reasonCode: 'quality' }], reasons: ['goods_damaged', 'quality'] });
    const { says } = show(e, <HeldCell item={invoice({ heldBackMinor: 4240 })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zurückbehalten, R-1' }));
    expect(await screen.findByRole('radio', { name: 'Qualität' })).toBeChecked();
    await pick('Ware beschädigt');
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('record_held_back')[0]).toMatchObject({ heldBackId: 'h1', reasonCode: 'goods_damaged' });
    expect(e.sent('record_held_back')[0]?.amountMinor).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: 'Zurückbehalten, R-1' }));
    const amount = await screen.findByRole('textbox', { name: 'Betrag' });
    await userEvent.clear(amount);
    await userEvent.type(amount, '50{Enter}');
    await waitFor(() => expect(says).toHaveLength(2));
    expect(e.sent('record_held_back')).toHaveLength(2);
    expect(e.sent('record_held_back')[1]).toMatchObject({ heldBackId: 'h1', amountMinor: 5000 });
    says[1]?.undo?.run();
    await waitFor(() => expect(e.sent('record_held_back')).toHaveLength(3));
    expect(e.sent('record_held_back')[2]).toMatchObject({ heldBackId: 'h1', amountMinor: 4240 });
  });

  it('two notes of which the second is refused: the first is still said, and the way back opens only that one', async () => {
    const e = engine();
    e.answers.list_held_back = () => ok({ heldBack: [{ heldBackId: 'h1', amountMinor: 3000, standingMinor: 3000, reasonCode: 'quality' }, { heldBackId: 'h2', amountMinor: 1240, standingMinor: 1240, reasonCode: 'quality' }], reasons: ['quality'] });
    e.answers.settle_held_back = (input) => (input.heldBackId === 'h2' ? no('permission_denied') : ok({ heldBack: {} }));
    const { says } = show(e, <HeldCell item={invoice({ heldBackMinor: 4240 })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Zurückbehalten, R-1' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Erledigt' }));
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('settle_held_back')).toHaveLength(2);
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('record_held_back')).toHaveLength(1));
    expect(e.sent('record_held_back')[0]).toMatchObject({ heldBackId: 'h1', reopen: true });
  });

  it('the menu offers no held back amount without the right', async () => {
    const e = engine();
    show(e, <InvoiceMenu item={invoice()} onOpenInvoice={() => undefined} />, without(CAP.dun));
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    expect(screen.queryByRole('menuitem', { name: 'Betrag zurückbehalten' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Rechnung öffnen' })).toBeInTheDocument();
  });

  it('who may change nothing on the row has no three dots on it', () => {
    show(engine(), <InvoiceMenu item={invoice()} onOpenInvoice={() => undefined} />, without(CAP.dun, CAP.post));
    expect(screen.queryByRole('button', { name: 'Mehr zu R-1' })).not.toBeInTheDocument();
  });

  it('more than is open is said with the amber edge, until something else is typed', async () => {
    const e = engine();
    const { says } = show(e, <InvoiceMenu item={invoice({ paidMinor: 0 })} onOpenInvoice={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Betrag zurückbehalten' }));
    const field = await screen.findByRole('textbox', { name: 'Betrag' });
    await userEvent.type(field, '900{Enter}');
    expect(says).toMatchObject([{ message: 'Höchstens CHF 850.00' }]);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(field, '{Backspace}');
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(e.sent('record_held_back')).toHaveLength(0);
  });
});

describe('the customer line', () => {
  const line = async (e: ReturnType<typeof engine>, caps?: Capabilities) => {
    const view = show(e, <CustomerLine customerId="c1" base="CHF" />, caps);
    await screen.findByText('Stand');
    return view;
  };

  it('«Keine Aufträge bis» pauses from today to the end of next month, and the way back frees again', async () => {
    const e = engine();
    const { says } = await line(e);
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    await pick(/Keine Aufträge bis/);
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('contacts_set_standing')[0]).toMatchObject({ workspaceId: 'ws', contactId: 'c1', blockScope: null, pausedFrom: TODAY, pausedTo: pauseDefault(TODAY) });
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('contacts_set_standing')).toHaveLength(2));
    expect(e.sent('contacts_set_standing')[1]).toMatchObject({ contactId: 'c1', blockScope: null, pausedFrom: null, pausedTo: null });
  });

  it('«Gesperrt» is one click with the fixed reason, and the way back frees again', async () => {
    const e = engine();
    const { says } = await line(e);
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Frei', `Keine Aufträge bis${formatDate(pauseDefault(TODAY))}`, 'Gesperrt']);
    await pick('Gesperrt');
    await waitFor(() => expect(says).toHaveLength(1));
    expect(says[0]?.message).toBe('Kunde gesperrt');
    expect(e.sent('contacts_set_standing')).toHaveLength(1);
    expect(e.sent('contacts_set_standing')[0]).toMatchObject({ contactId: 'c1', blockScope: 'all', blockReason: 'Gesperrt in Offene Posten' });
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('contacts_set_standing')).toHaveLength(2));
    expect(e.sent('contacts_set_standing')[1]).toMatchObject({ contactId: 'c1', blockScope: null, blockReason: null });
  });

  it('a limit that cannot be read is said on the page and not sent; the bar says how much is used', async () => {
    const e = engine();
    const { says } = await line(e);
    expect(screen.getByRole('img', { name: '124 Prozent der Limite gebraucht' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Limite' }));
    const field = screen.getByRole('textbox', { name: 'Limite' });
    await userEvent.clear(field);
    await userEvent.type(field, 'viel{Enter}');
    expect(says.at(-1)?.message).toBe('Kein Betrag: viel');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(e.sent('contacts_set_credit_limit')).toHaveLength(0);
  });

  it('money that waits stands in the line; a person pays for themselves and is offered no company', async () => {
    const e = engine();
    e.answers.get_contact = () => ok({ contact: { id: 'c1', kind: 'person', name: 'Erika Beispiel' }, headOffice: null });
    show(e, <CustomerLine customerId="c1" base="CHF" credits={[{ currency: 'CHF', amountMinor: 50000 }]} />);
    expect(await screen.findByText('CHF 500.00')).toBeInTheDocument();
    expect(screen.getByText('selbst')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zahlt' })).not.toBeInTheDocument();
  });

  it('a limit typed is sent in Rappen; one that waits for a release says so', async () => {
    const e = engine();
    e.answers.contacts_set_credit_limit = () => ok({ waiting: true });
    const { says } = await line(e);
    const limit = screen.getByRole('button', { name: 'Limite' });
    expect(within(limit).getByText("5'000.00", { exact: false })).toBeInTheDocument();
    await userEvent.click(limit);
    const field = screen.getByRole('textbox', { name: /Limite/ });
    await userEvent.clear(field);
    await userEvent.type(field, "8'000{Enter}");
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('contacts_set_credit_limit')[0]).toMatchObject({ contactId: 'c1', limitMinor: 800000 });
    expect(says[0]?.message).toBe('Die höhere Limite wartet auf die Freigabe');
  });

  it('who pays is one pick among the companies, and a refusal is said in words', async () => {
    const e = engine();
    const { says } = await line(e);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlt' }));
    expect(screen.queryByRole('radio', { name: 'Erika Beispiel' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('radio', { name: 'Beispiel Holding AG' }));
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('contacts_set_head_office')[0]).toMatchObject({ contactId: 'c1', headOfficeId: 'c2', headOfficePays: true });

    e.answers.contacts_set_head_office = () => no('permission_denied');
    await userEvent.click(screen.getByRole('button', { name: 'Zahlt' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Beispiel Holding AG' }));
    expect(await screen.findByText('Dafür fehlt dir das Recht.')).toBeInTheDocument();
    expect(says).toHaveLength(1);
  });

  it('an ended customer offers no choice here: nothing is said as freed that stays ended', async () => {
    const e = engine();
    Object.assign(e.standing, { state: 'inactive', activeUntil: '2026-07-01' });
    await line(e);
    expect(screen.queryByRole('button', { name: 'Stand' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Limite' })).toBeInTheDocument();
    expect(e.sent('contacts_set_standing')).toHaveLength(0);
  });

  it('a customer both blocked and ended reads «gesperrt» and is still not set free from here', async () => {
    const e = engine();
    Object.assign(e.standing, { state: 'blocked', block: { scope: 'all', reason: 'Zahlt nicht', by: 'u1', at: '2026-11-03T09:00:00.000Z' }, activeUntil: '2026-07-01' });
    await line(e);
    expect(screen.getByText('gesperrt')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stand' })).not.toBeInTheDocument();
  });

  it('the day a customer ends is still a day they are free: the choices stay', async () => {
    const e = engine();
    Object.assign(e.standing, { activeUntil: TODAY });
    await line(e);
    expect(screen.getByRole('button', { name: 'Stand' })).toBeInTheDocument();
  });

  it('the ticked «Zahlt selbst» only closes, and the head office that does not pay stays the head office', async () => {
    const e = engine();
    e.answers.get_contact = () => ok({ contact: { id: 'c1', kind: 'company', name: 'Muster Holzbau AG' }, headOffice: { contactId: 'c2', name: 'Beispiel Holding AG', pays: false } });
    const { says } = await line(e);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlt' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Zahlt selbst' }));
    expect(e.sent('contacts_set_head_office')).toHaveLength(0);
    expect(says).toHaveLength(0);
    // The head office itself is the other choice: picking it only says that it pays.
    await userEvent.click(screen.getByRole('button', { name: 'Zahlt' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Beispiel Holding AG' }));
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('contacts_set_head_office')[0]).toMatchObject({ contactId: 'c1', headOfficeId: 'c2', headOfficePays: true });
  });

  it('«Zahlt selbst» under a paying head office keeps the head office and says who pays; the way back gives it back', async () => {
    const e = engine();
    e.answers.get_contact = () => ok({ contact: { id: 'c1', kind: 'company', name: 'Muster Holzbau AG' }, headOffice: { contactId: 'c2', name: 'Beispiel Holding AG', pays: true } });
    const { says } = await line(e);
    await userEvent.click(screen.getByRole('button', { name: 'Zahlt' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Zahlt selbst' }));
    await waitFor(() => expect(says).toHaveLength(1));
    expect(e.sent('contacts_set_head_office')[0]).toMatchObject({ contactId: 'c1', headOfficeId: 'c2', headOfficePays: false });
    says[0]?.undo?.run();
    await waitFor(() => expect(e.sent('contacts_set_head_office')).toHaveLength(2));
    expect(e.sent('contacts_set_head_office')[1]).toMatchObject({ contactId: 'c1', headOfficeId: 'c2', headOfficePays: true });
  });

  it('without the right to the master data the line shows its values and changes nothing', async () => {
    const e = engine();
    await line(e, without(CAP.manageMasterData));
    expect(screen.queryByRole('button', { name: 'Stand' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Limite' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zahlt' })).not.toBeInTheDocument();
    expect(screen.getByText('frei')).toBeInTheDocument();
  });
});
