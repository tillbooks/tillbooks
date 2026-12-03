/**
 * D243 R01, the Kassenbuch tab (layout A): the engine's rows newest first with the running Saldo, the opening
 * balance closing the list, the one-line entry through book_cash_entry, the engine's warning on the line, the
 * negative-day notice, a row opened below itself with its booking and the storno through reverse_entry, the empty
 * states' ways forward, and the form closed without cash.enter. Synthetic data only ("Papeterie Lindengrund").
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../../lib/client';
import { I18nProvider } from '../../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../../lib/capabilities';
import { recordedOk } from '../../../lib/test-support';
import { WorkspaceProvider } from '../../../app/workspace';
import { Kassenbuch, type CashBookRowDto } from './Kassenbuch';
import { useCashBook } from './useCashBook';

type Route = RestResponse | ((input: Record<string, unknown>) => RestResponse);
const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

const row = (entryId: string, extra: Partial<CashBookRowDto>): CashBookRowDto => ({
  entryId,
  date: '2026-03-02',
  belegNumber: entryId.toUpperCase(),
  text: null,
  inMinor: 0,
  outMinor: 0,
  balanceMinor: 0,
  reasonName: null,
  party: null,
  purpose: null,
  eigenbeleg: false,
  belegFileIds: [],
  source: 'manual',
  reversesEntryId: null,
  ...extra,
});

const BOOK = {
  register: { id: 'default', name: 'Kasse', currency: 'CHF', ledgerAccountNumber: '1000' },
  from: '2026-01-01',
  to: '2026-03-31',
  openingMinor: 0,
  closingMinor: 39_190,
  columns: ['date', 'belegNumber', 'text', 'inMinor', 'outMinor', 'balanceMinor', 'reasonName', 'party'],
  rows: [
    row('e1', { text: 'Bargeld vom Konto', inMinor: 50_000, balanceMinor: 50_000, reasonName: 'Bargeldbezug Bank', party: 'Beispielbank AG' }),
    row('e2', { date: '2026-03-03', reasonCode: 'office_supplies', text: 'Druckerpapier', outMinor: 10_810, balanceMinor: 39_190, reasonName: 'Büromaterial', party: 'Papeterie Lindengrund', purpose: 'Druckerpapier' }),
  ],
  negativeDays: 0,
};

const REASONS = [
  { code: 'office_supplies', name: 'Büromaterial', direction: 'out', kind: 'normal', counterAccountNumber: '6500', archived: false },
  { code: 'bankbezug', name: 'Bargeldbezug Bank', direction: 'in', kind: 'normal', counterAccountNumber: '1020', archived: false },
];

const base: Record<string, Route> = {
  list_cash_registers: okBody({ registers: [{ id: 'default', name: 'Kasse', currency: 'CHF', ledgerAccountNumber: '1000', isDefault: true, archived: false }] }),
  list_cash_reasons: okBody({ reasons: REASONS }),
  list_saved_views: okBody({ savedViews: [] }),
  cash_book: okBody(BOOK),
  list_cash_days: okBody({ closed: [], open: [] }),
  list_cash_counts: okBody({ counts: [] }),
};

function Harness() {
  const cash = useCashBook();
  return <Kassenbuch cash={cash} />;
}

function renderTab(routes: Record<string, Route>, caps: Capabilities = ALLOW_ALL) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const route = routes[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  };
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <Harness />
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

describe('Kassenbuch (R01)', () => {
  it('shows the engine rows newest first with the running Saldo, the opening balance closing the list', async () => {
    renderTab(base);
    const cells = await screen.findAllByText('Druckerpapier');
    expect(cells.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Anfangsbestand')).toBeInTheDocument();
    const texts = screen.getAllByText(/Bargeld vom Konto|Druckerpapier/).map((n) => n.textContent);
    expect(texts[0]).toBe('Druckerpapier');
    expect(screen.getAllByText(/391\.90/).length).toBeGreaterThanOrEqual(1);
  });

  it('books one line through book_cash_entry in Rappen, and shows the engine warning', async () => {
    const calls = renderTab({ ...base, book_cash_entry: okBody({ entryId: 'e3', warnings: ['cash_negative'] }) });
    const user = userEvent.setup();
    await screen.findAllByText('Druckerpapier');
    await user.click(screen.getByRole('radio', { name: 'Ausgabe' }));
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '12.50');
    await user.type(screen.getByRole('textbox', { name: 'Wofür' }), 'Klebeband');
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_cash_entry')).toBe(true));
    const sent = calls.find((c) => c.action === 'book_cash_entry')!.input;
    expect(sent['amountMinor']).toBe(1250);
    expect(sent['direction']).toBe('out');
    expect(sent['reasonId']).toBe('office_supplies');
    expect(sent['purpose']).toBe('Klebeband');
    expect(typeof sent['idempotencyKey']).toBe('string');
    expect(await screen.findByText(/Damit wird die Kasse an einem Tag negativ\./)).toBeInTheDocument();
  });

  it('an Einnahme is the default and carries its words as the text', async () => {
    const calls = renderTab({ ...base, book_cash_entry: okBody({ entryId: 'e3', warnings: [] }) });
    const user = userEvent.setup();
    await screen.findAllByText('Druckerpapier');
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '200');
    await user.type(screen.getByRole('textbox', { name: 'Wofür' }), 'Wechselgeld');
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    await waitFor(() => expect(calls.some((c) => c.action === 'book_cash_entry')).toBe(true));
    const sent = calls.find((c) => c.action === 'book_cash_entry')!.input;
    expect(sent['direction']).toBe('in');
    expect(sent['reasonId']).toBe('bankbezug');
    expect(sent['text']).toBe('Wechselgeld');
    expect(sent['purpose']).toBeUndefined();
  });

  it('a row opens below itself with its booking, and Stornieren posts reverse_entry', async () => {
    const calls = renderTab({ ...base, reverse_entry: okBody({ entryId: 'rev1' }) });
    const user = userEvent.setup();
    await screen.findAllByText('Druckerpapier');
    await user.click(screen.getByRole('button', { name: /E2/ }));
    const booking = await screen.findByLabelText('Buchung');
    expect(booking.textContent).toContain('6500');
    expect(booking.textContent).toContain('1000');
    await user.click(screen.getByRole('button', { name: 'Stornieren' }));
    await user.click(screen.getByRole('button', { name: 'Storno buchen' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'reverse_entry')).toBe(true));
    expect(calls.find((c) => c.action === 'reverse_entry')!.input['entryId']).toBe('e2');
  });

  it('a Saldo below zero carries the warning glyph with its words', async () => {
    renderTab({ ...base, cash_book: okBody({ ...BOOK, rows: [row('e9', { text: 'Schleifpapier', outMinor: 3_000, balanceMinor: -3_000 })] }) });
    expect(await screen.findByRole('img', { name: /Kasse unter null/ })).toBeInTheDocument();
  });

  it('names the negative days the engine counted', async () => {
    renderTab({ ...base, cash_book: okBody({ ...BOOK, negativeDays: 2 }) });
    expect(await screen.findByText(/An 2 Tagen war die Kasse negativ\./)).toBeInTheDocument();
  });

  it('an empty month offers the first entry; a filtered one offers the reset', async () => {
    renderTab({ ...base, cash_book: okBody({ ...BOOK, rows: [] }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Eintrag erfassen' }));
    expect(screen.getByRole('textbox', { name: 'Betrag' })).toHaveFocus();
    await user.type(screen.getByRole('searchbox', { name: 'Suchen' }), 'xyz');
    await user.click(await screen.findByRole('button', { name: /Filter zurücksetzen/ }));
    expect(screen.getByRole('searchbox', { name: 'Suchen' })).toHaveValue('');
  });

  it('without cash.enter the booking control is disabled (a cashier needs no general posting right)', async () => {
    const caps: Capabilities = { ...ALLOW_ALL, can: (c: string) => c !== 'cash.enter' };
    renderTab(base, caps);
    await screen.findAllByText('Druckerpapier');
    expect(screen.getByRole('button', { name: /Buchen/ })).toBeDisabled();
  });
});
