/**
 * D243 R01, the Kassenbuch tab (layout A): the engine's rows newest first with the running Saldo, the opening
 * balance closing the list, the one-line entry through book_cash_entry, the engine's warning on the line, the
 * negative-day notice, a row opened below itself with its booking and the storno through reverse_entry, the empty
 * states' ways forward, and the form closed without cash.enter. Synthetic data only ("Papeterie Lindengrund").
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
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
import { cells, filterBy, foot, sortBy } from '../tableTestKit';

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
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('the shared list: amounts sort by value and the running Saldo stands in the book order only', async () => {
    renderTab({ ...base, cash_book: okBody({ ...BOOK, rows: [row('e1', { text: 'Anfang', inMinor: 100_000, balanceMinor: 100_000 }), row('e2', { text: 'Papier', outMinor: 900, balanceMinor: 99_100 }), row('e3', { text: 'Regal', outMinor: 20_000, balanceMinor: 79_100 })] }) });
    await screen.findAllByText('Papier');
    // Newest first, as the engine's book turned round; the currency stands once, in the head.
    expect(cells('balance').map((c) => c.replace('Saldo', ''))).toEqual(['791.00', '991.00', "1'000.00"]);
    expect(screen.getByRole('columnheader', { name: /Saldo CHF/ })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Filter Saldo' })).toBeNull();
    await sortBy(/^Ausgabe CHF/);
    expect([['9.00', '200.00', ''], ['200.00', '9.00', '']].map((x) => x.join())).toContain(cells('out').map((c) => c.split('-')[0]).join());
    expect(cells('balance')).toEqual(['', '', '']);
    // The opening balance closes the list whatever the order.
    expect(foot()).toContain('Anfangsbestand');
  });

  it('the shared list: the text filters, and the Saldo goes while a filter stands', async () => {
    renderTab(base);
    await screen.findAllByText('Druckerpapier');
    await filterBy('Text', 'Konto');
    expect(cells('text')).toEqual(['Bargeld vom Konto']);
    expect(cells('balance')).toEqual(['']);
  });

  it('on a phone, where no heads stand, each figure says its own currency', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('600px'), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    renderTab(base);
    await screen.findAllByText('Druckerpapier');
    expect(cells('balance')).toEqual(['SaldoCHF 391.90', 'SaldoCHF 500.00']);
  });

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

  it('a reason whose private account is left empty on purpose names the setting, a missing account the chart', async () => {
    for (const [number, words] of [['', /kein Privatkonto gewählt/], ['6500', /fehlt im Kontenplan/]] as const) {
      renderTab({ ...base, book_cash_entry: { status: 200, body: { ok: false, error: 'needs_account', number, reason: 'missing' } } as Route });
      const user = userEvent.setup();
      await screen.findAllByText('Druckerpapier');
      // What was typed for a refused booking is kept, so the second round starts from empty fields.
      await user.clear(screen.getByRole('textbox', { name: 'Betrag' }));
      await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '12.50');
      await user.clear(screen.getByRole('textbox', { name: 'Wofür' }));
      await user.type(screen.getByRole('textbox', { name: 'Wofür' }), 'Bezug');
      await user.click(screen.getByRole('button', { name: /Buchen/ }));
      expect(await screen.findByText(words)).toBeInTheDocument();
      cleanup();
    }
  });

  it.each([
    ['day_in_future', 'Nicht gebucht: das Datum liegt in der Zukunft.'],
    ['control_account', 'Nicht gebucht: bar bezahlte Rechnungen buchst du als Zahlung.'],
  ])('says in words why an entry is refused: %s', async (error, words) => {
    renderTab({ ...base, book_cash_entry: { status: 422, body: { ok: false, error } } as unknown as RestResponse });
    const user = userEvent.setup();
    await screen.findAllByText('Druckerpapier');
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '9');
    await user.type(screen.getByRole('textbox', { name: 'Wofür' }), 'Wechselgeld');
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    expect(await screen.findByText(words)).toBeInTheDocument();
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

describe('Kassenbuch, a half-typed entry (D315)', () => {
  it('survives a change of page with its direction, also after a booking, and is gone once booked', async () => {
    const routes = { ...base, book_cash_entry: okBody({ entryId: 'e3', warnings: [] }) };
    const amount = () => screen.getByRole('textbox', { name: 'Betrag' });
    const out = () => screen.getByRole('radio', { name: 'Ausgabe' });
    const open = async () => {
      cleanup();
      renderTab(routes);
      await screen.findAllByText('Druckerpapier');
    };
    const user = userEvent.setup();
    await open();
    await user.click(out());
    await user.type(amount(), '12.50');
    await open();
    expect(amount()).toHaveValue('12.50');
    expect(out()).toBeChecked();
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    await waitFor(() => expect(amount()).toHaveValue(''));
    await open();
    expect(amount()).toHaveValue('');
    expect(out()).not.toBeChecked();
    // The direction left on the line goes with the next entry.
    await user.click(out());
    await user.type(amount(), '3');
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    await waitFor(() => expect(amount()).toHaveValue(''));
    await user.type(amount(), '4');
    await open();
    expect(amount()).toHaveValue('4');
    expect(out()).toBeChecked();
  });
  it('sent again after a lost answer and a change of page it is the same entry, changed too, until it is called another', async () => {
    const keys: unknown[] = [];
    const lost = (input: Record<string, unknown>) => {
      keys.push(input.idempotencyKey);
      return { status: 0, body: { ok: false, error: 'transport_error' } };
    };
    const routes = { ...base, book_cash_entry: lost } as unknown as typeof base;
    const user = userEvent.setup();
    const book = async (n: number) => {
      await user.click(screen.getByRole('button', { name: /Buchen/ }));
      await waitFor(() => expect(keys).toHaveLength(n));
    };
    renderTab(routes);
    await screen.findAllByText('Druckerpapier');
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '12');
    await book(1);
    cleanup();
    renderTab(routes);
    await screen.findAllByText('Druckerpapier');
    await book(2);
    expect(keys[1]).toBe(keys[0]);
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '5');
    await book(3);
    expect(keys[2]).toBe(keys[0]);
    await user.click(screen.getByRole('button', { name: 'Neuer Eintrag' }));
    await book(4);
    expect(keys[3]).not.toBe(keys[0]);
  });

  it('known to TILL with other details, it says so in words, and only until the person calls it another one', async () => {
    const known = { status: 422, body: { ok: false, error: 'idempotency_key_conflict' } };
    const user = userEvent.setup();
    renderTab({ ...base, book_cash_entry: () => known } as unknown as typeof base);
    await screen.findAllByText('Druckerpapier');
    await user.type(screen.getByRole('textbox', { name: 'Betrag' }), '12');
    await user.click(screen.getByRole('button', { name: /Buchen/ }));
    expect(await screen.findByText(/schon einmal erhalten, mit anderen Angaben/)).toBeInTheDocument();
    expect(screen.queryByText(/idempotency/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Neuer Eintrag' }));
    expect(screen.queryByText(/schon einmal erhalten/)).toBeNull();
  });
});
