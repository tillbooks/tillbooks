/**
 * A04, the opening-balance step's surface. Every payload is the shape the engine sends
 * (`src/core/ledger/openingBalances.ts`, `openingImportFile.ts`, `importMigration.ts`), with invented
 * figures. The chart is the engine's own `list_accounts` answer, the A19 recording that carries 9100
 * Eröffnungsbilanz (pinned value for value by `test/banking/studio-bank-accounts-fixture.test.mjs`), so
 * every account id, number and name below is one the engine really sends, never a hand-typed row
 * (`test/accounts/studio-list-accounts-fixture.test.mjs`). The assertions read what the page SENDS (the lines, the digest, the key, the storno's date) and
 * what it SHOWS (the running difference, the worded refusal), because a test that only sees "a table
 * rendered" passes over the wrong money.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { OpeningBalance } from './OpeningBalance';
import chartFixture from '../BankAccounts/list-accounts-with-9100.fixture.json';

type Body = RestResponse['body'];
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });

const CHART = at(chartFixture);

/** One account of the recording by its number; a number the recording lacks fails loudly here. */
function chartAccount(number: string) {
  const found = chartFixture.accounts.find((a) => a.number === number);
  if (found === undefined) throw new Error(`the list_accounts recording has no account ${number}`);
  return found;
}
const BANK = chartAccount('1020');
const CREDITORS = chartAccount('2000');
const CAPITAL = chartAccount('2800');
const OPENING = chartAccount('9100');
const SALES = chartAccount('3200');
/** The accessible name of one amount cell, as the page labels it. */
const cell = (a: { number: string; name: string }, side: 'Soll' | 'Haben') => `${a.number} ${a.name}: ${side}`;

const NONE = {
  ok: true,
  year: '2026',
  asOf: '2026-01-01',
  source: 'none',
  entryId: null,
  origin: null,
  openingYears: [],
  reference: null,
  carriedFromYear: null,
  editable: true,
  lines: [],
  totalDebitMinor: 0,
  totalCreditMinor: 0,
  baseCurrency: 'CHF',
};

const ENTRY_LINES = [
  { accountId: BANK.id, number: BANK.number, name: BANK.name, type: BANK.type, debitMinor: 1200000, creditMinor: 0 },
  { accountId: CAPITAL.id, number: CAPITAL.number, name: CAPITAL.name, type: CAPITAL.type, debitMinor: 0, creditMinor: 1200000 },
];
const entry = (origin: 'direct' | 'migration') => ({
  ...NONE,
  source: 'entry',
  entryId: 'je_open',
  origin,
  openingYears: ['2026'],
  reference: 'EB-2026',
  editable: false,
  // The engine's word: a direct entry in an open year can be corrected; a migrated one never here.
  reversible: origin === 'direct',
  lines: ENTRY_LINES,
  totalDebitMinor: 1200000,
  totalCreditMinor: 1200000,
});

const PREVIEW = at({
  ok: true,
  asOf: '2026-01-01',
  year: '2026',
  lines: ENTRY_LINES.map((l) => ({ ...l, role: 'position' })),
  lineCount: 2,
  totalDebitMinor: 1200000,
  totalCreditMinor: 1200000,
  differenceMinor: 0,
  baseCurrency: 'CHF',
  previewSha256: 'sha-preview-1',
});

interface Call {
  action: string;
  input: Record<string, unknown>;
}

function transportFor(table: Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>, calls: Call[]): Transport {
  return async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const hit = table[action];
    if (hit === undefined) return at({ ok: false, error: 'unknown_action' }, 404);
    return typeof hit === 'function' ? hit((input ?? {}) as Record<string, unknown>) : hit;
  };
}

function routes(overrides: Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)> = {}) {
  return {
    get_opening_balances: at(NONE),
    list_accounts: CHART,
    settings_get: at({ ok: true, setting: { key: 'ledger.opening_difference_account', value: OPENING.number } }),
    preview_opening_balances: PREVIEW,
    set_opening_balances: at({ ok: true, entryId: 'je_new' }),
    ...overrides,
  };
}

const DENY_POST: Capabilities = { whoami: null, can: (cap: string) => cap !== 'post', refresh: () => undefined };

function renderSurface(transport: Transport, capabilities?: Capabilities) {
  const tree = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <MemoryRouter initialEntries={['/opening-balance']}>
            <OpeningBalance />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  return render(capabilities === undefined ? tree : <CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>);
}

const sent = (calls: Call[], action: string) => calls.filter((c) => c.action === action).map((c) => c.input);

async function typeBalanced(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText(cell(BANK, 'Soll')), "12'000");
  await user.type(screen.getByLabelText(cell(CAPITAL, 'Haben')), '12000');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OpeningBalance: entering the position', () => {
  it('groups the balance-sheet accounts, leaves out the Erfolgskonten, and runs the difference as you type', async () => {
    const user = userEvent.setup();
    renderSurface(transportFor(routes(), []));
    expect(await screen.findByText('Aktiven')).toBeInTheDocument();
    expect(screen.getByText('Fremdkapital')).toBeInTheDocument();
    expect(screen.getByText('Eigenkapital')).toBeInTheDocument();
    expect(screen.queryByText(SALES.name)).toBeNull();

    await user.type(screen.getByLabelText(cell(BANK, 'Soll')), '100,50');
    expect(screen.getByTestId('opening-difference')).toHaveTextContent(/100\.50/);
    await user.type(screen.getByLabelText(cell(CAPITAL, 'Haben')), '100.50');
    expect(screen.getByTestId('opening-difference')).toHaveTextContent(/0\.00/);
  });

  it('keeps Buchen closed until a preview of exactly this set, then sends its digest and one key', async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    renderSurface(transportFor(routes(), calls));
    await typeBalanced(user);
    const post = screen.getByRole('button', { name: 'Buchen' });
    expect(post).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(sent(calls, 'preview_opening_balances')[0]).toMatchObject({
      workspaceId: 'ws_1',
      asOf: '2026-01-01',
      lines: [
        { account: BANK.id, debitMinor: 1200000, creditMinor: 0 },
        { account: CAPITAL.id, debitMinor: 0, creditMinor: 1200000 },
      ],
    });
    // The difference account starts empty: the engine never plugs a difference, and neither does the page.
    expect(sent(calls, 'preview_opening_balances')[0]).not.toHaveProperty('differenceAccount');
    expect(await screen.findByRole('region', { name: /Vorschau per/ })).toBeInTheDocument();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Buchen' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Buchen' })).toHaveAttribute('data-money-commit', 'set_opening_balances');
    await user.click(screen.getByRole('button', { name: 'Buchen' }));
    const posted = sent(calls, 'set_opening_balances')[0];
    expect(posted).toMatchObject({ expectPreviewSha256: 'sha-preview-1', lines: sent(calls, 'preview_opening_balances')[0]?.lines });
    expect(typeof posted?.idempotencyKey).toBe('string');
    // After the post the page reads the position again.
    await waitFor(() => expect(sent(calls, 'get_opening_balances')).toHaveLength(2));
  });

  it('closes Buchen again when an amount changes after the preview (the preview no longer describes the set)', async () => {
    const user = userEvent.setup();
    renderSurface(transportFor(routes(), []));
    await typeBalanced(user);
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Buchen' })).toBeEnabled());
    await user.type(screen.getByLabelText(cell(CREDITORS, 'Haben')), '1');
    expect(screen.getByRole('button', { name: 'Buchen' })).toBeDisabled();
  });

  it('sends the SAME idempotency key when Buchen is pressed again for the same set (a double submit posts once)', async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    let n = 0;
    renderSurface(
      transportFor(
        routes({ set_opening_balances: () => (++n === 1 ? at({ ok: false, error: 'period_locked' }, 409) : at({ ok: true, entryId: 'je_new' })) }),
        calls,
      ),
    );
    await typeBalanced(user);
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Buchen' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText('Die Periode des Stichtags ist gesperrt.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Buchen' }));
    const keys = sent(calls, 'set_opening_balances').map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('words the opening that already stands on an account, with its day', async () => {
    const user = userEvent.setup();
    renderSurface(
      transportFor(
        routes({
          preview_opening_balances: () =>
            at({
              ok: false,
              error: 'account_already_opened',
              asOf: '2025-01-01',
              accounts: [{ number: BANK.number, balanceMinor: 770000 }],
              openings: [{ number: BANK.number, entryId: 'je_later', date: '2026-01-01', balanceMinor: 770000, openedBy: 'opening_balances' }],
            }, 409),
        }),
        [],
      ),
    );
    await user.type(await screen.findByLabelText(cell(BANK, 'Soll')), '12000');
    await user.type(screen.getByLabelText(cell(CAPITAL, 'Haben')), '12000');
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText(`Für ${BANK.number} gilt schon eine Eröffnung per 01.01.2026.`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buchen' })).toBeDisabled();
  });

  it('says on which day a balance list with income and expenses belongs', async () => {
    const user = userEvent.setup();
    renderSurface(
      transportFor(
        routes({
          preview_opening_balances: () =>
            at({ ok: false, error: 'opening_carries_result', asOf: '2027-01-01', lastDayBefore: '2026-12-31', resultMinor: 800000, accounts: [{ number: '3200', balanceMinor: -800000 }] }, 422),
        }),
        [],
      ),
    );
    await typeBalanced(user);
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText('Die Liste enthält Aufwand und Ertrag. Wähle als Stichtag den Tag, für den sie gilt, beim Jahresabschluss den 31.12.2026.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buchen' })).toBeDisabled();
  });

  it('words an unbalanced refusal with its figure, and offers the setting\'s account as a one-click choice', async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    renderSurface(
      transportFor(
        routes({
          preview_opening_balances: (input) =>
            input.differenceAccount === undefined
              ? at({ ok: false, error: 'unbalanced', differenceMinor: 5000, debitMinor: 1200000, creditMinor: 1195000, differenceAccountHint: OPENING.number }, 422)
              : PREVIEW,
        }),
        calls,
      ),
    );
    await user.type(await screen.findByLabelText(cell(BANK, 'Soll')), '12000');
    await user.type(screen.getByLabelText(cell(CAPITAL, 'Haben')), '11950');
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText(/Soll und Haben gehen um CHF 50\.00 auseinander/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buchen' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: `Differenz auf ${OPENING.number} ${OPENING.name}` }));
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(sent(calls, 'preview_opening_balances')[1]).toMatchObject({ differenceAccount: OPENING.id });
  });

  it('pre-disables Buchen with the padlock for a seat without `post`', async () => {
    const user = userEvent.setup();
    renderSurface(transportFor(routes(), []), DENY_POST);
    await typeBalanced(user);
    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    await screen.findByRole('region', { name: /Vorschau per/ });
    expect(screen.getByRole('button', { name: /Buchen: Braucht die Buchhalter-Rolle/ })).toBeDisabled();
  });

  it('shows the padlock with the right in words, never a red error, to a seat that may not read the books', async () => {
    renderSurface(transportFor(routes({ get_opening_balances: at({ ok: false, error: 'permission_denied', capability: 'read_books' }, 403) }), []));
    expect(await screen.findByText('Kein Zugriff')).toBeInTheDocument();
    expect(screen.getByText('Dafür brauchst du das Recht «Bücher und Auswertungen lesen».')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('has no axe violations on the form', async () => {
    const { container } = renderSurface(transportFor(routes(), []));
    await screen.findByText('Aktiven');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('OpeningBalance: a standing opening entry', () => {
  it('shows a direct entry read-only, offers no second one, and corrects it by a storno dated on the opening date', async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    let reversed = false;
    renderSurface(
      transportFor(
        routes({
          get_opening_balances: () => at(reversed ? NONE : entry('direct')),
          reverse_entry: () => {
            reversed = true;
            return at({ ok: true, reversalId: 'je_rev' });
          },
        }),
        calls,
      ),
    );
    expect(await screen.findByText('Direkt erfasst')).toBeInTheDocument();
    expect(screen.getByText('EB-2026')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Vorschau' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Im Journal öffnen' })).toHaveAttribute('href', '/journal?entry=je_open');

    await user.click(screen.getByRole('button', { name: 'Stornieren' }));
    const confirm = screen.getByRole('group', { name: 'Eröffnungsbuchung stornieren?' });
    await user.click(within(confirm).getByRole('button', { name: 'Storno buchen' }));
    expect(sent(calls, 'reverse_entry')[0]).toMatchObject({ workspaceId: 'ws_1', entryId: 'je_open', date: '2026-01-01' });
    expect(typeof sent(calls, 'reverse_entry')[0]?.idempotencyKey).toBe('string');
    // The page reads again and, with the entry reversed, offers the form.
    expect(await screen.findByRole('button', { name: 'Vorschau' })).toBeInTheDocument();
  });

  it('shows a migration entry with a way to the migration, and no storno of its own', async () => {
    renderSurface(transportFor(routes({ get_opening_balances: at(entry('migration')) }), []));
    expect(await screen.findByRole('link', { name: 'Zur Datenübernahme' })).toHaveAttribute('href', '/migration');
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
  });

  it('opens on the year that holds the opening entry when this year has none', async () => {
    const calls: Call[] = [];
    renderSurface(
      transportFor(
        routes({ get_opening_balances: (input) => at(input.year === '2025' ? { ...entry('direct'), year: '2025', asOf: '2025-01-01' } : { ...NONE, openingYears: ['2025'] }) }),
        calls,
      ),
    );
    expect(await screen.findByText('Direkt erfasst')).toBeInTheDocument();
    expect(sent(calls, 'get_opening_balances')).toEqual([{ workspaceId: 'ws_1' }, { workspaceId: 'ws_1', year: '2025' }]);
  });

  it('shows a carried balance sheet read-only, and stays on the carried year although an earlier opening stands (critic SHOULD-1)', async () => {
    // The realistic shape after a close in TILL: the 2026 opening entry still stands (openingYears ["2026"]),
    // and 2027 opens on the carried sheet. The page must show 2027's carried sheet, not jump to 2026 and
    // offer a storno into a sealed year that the engine refuses period_locked.
    const calls: Call[] = [];
    renderSurface(
      transportFor(
        routes({
          get_opening_balances: (input) =>
            at(
              input.year === '2026'
                ? { ...entry('direct'), reversible: false }
                : { ...NONE, year: '2027', asOf: '2027-01-01', source: 'carried_forward', carriedFromYear: '2026', openingYears: ['2026'], editable: false, lines: ENTRY_LINES },
            ),
        }),
        calls,
      ),
    );
    expect(await screen.findByText('Schlussbilanz 2026')).toBeInTheDocument();
    expect(sent(calls, 'get_opening_balances')).toEqual([{ workspaceId: 'ws_1' }]);
    expect(screen.queryByText('Direkt erfasst')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
  });

  it('offers no storno for a direct entry the engine reads as not reversible (its date is locked)', async () => {
    renderSurface(transportFor(routes({ get_opening_balances: at({ ...entry('direct'), reversible: false }) }), []));
    expect(await screen.findByText('Direkt erfasst')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Im Journal öffnen' })).toBeInTheDocument();
  });
});

describe('OpeningBalance: importing a balance list', () => {
  const FILE = at({
    ok: true,
    container: 'csv',
    sheets: [],
    sheet: null,
    headers: ['Konto', 'Bezeichnung', 'Saldo'],
    rows: [
      { Konto: '1020', Bezeichnung: 'Bank', Saldo: '12000.00' },
      { Konto: '2800', Bezeichnung: 'Stammkapital', Saldo: '-12000.00' },
    ],
    rowCount: 2,
    suggestedMapping: { account: 'Konto', name: 'Bezeichnung', balance: 'Saldo' },
  });
  const importPreview = (unmapped: unknown[]) =>
    at({
      ok: true,
      dryRun: true,
      format: 'generic',
      mapping: {},
      preview: {
        lines: [
          { account: '1020', debitMinor: 1200000, creditMinor: 0 },
          { account: '2800', debitMinor: 0, creditMinor: 1200000 },
        ],
        unmapped,
        totalDebitMinor: 1200000,
        totalCreditMinor: 1200000,
        differenceMinor: 0,
        balanced: unmapped.length === 0,
      },
      previewSha256: 'sha-import-1',
    });

  async function upload(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('radio', { name: 'Importieren' }));
    const input = screen.getByLabelText('Saldenliste wählen');
    await user.upload(input, new File(['Konto;Bezeichnung;Saldo\n1020;Bank;12000.00\n2800;Stammkapital;-12000.00\n'], 'saldenliste.csv', { type: 'text/csv' }));
  }

  it('reads the file in the engine, takes its suggested mapping, previews, and books with the digest', async () => {
    const user = userEvent.setup();
    const calls: Call[] = [];
    renderSurface(
      transportFor(routes({ read_opening_import_file: FILE, preview_opening_import: importPreview([]), import_opening_balances: at({ ok: true, entryId: 'je_imp' }) }), calls),
    );
    await upload(user);
    expect(await screen.findByText(/saldenliste\.csv/)).toBeInTheDocument();
    expect(typeof sent(calls, 'read_opening_import_file')[0]?.contentBase64).toBe('string');

    await user.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(sent(calls, 'preview_opening_import')[0]).toMatchObject({
      mapping: { account: 'Konto', name: 'Bezeichnung', balance: 'Saldo' },
      rows: [{ Konto: '1020' }, { Konto: '2800' }],
      asOf: '2026-01-01',
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Buchen' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Buchen' })).toHaveAttribute('data-money-commit', 'import_opening_balances');
    await user.click(screen.getByRole('button', { name: 'Buchen' }));
    expect(sent(calls, 'import_opening_balances')[0]).toMatchObject({ expectPreviewSha256: 'sha-import-1', mapping: { account: 'Konto', balance: 'Saldo' } });
  });

  it('keeps Buchen closed while a row names an account the chart does not know', async () => {
    const user = userEvent.setup();
    renderSurface(transportFor(routes({ read_opening_import_file: FILE, preview_opening_import: importPreview([{ account: '1099', debitMinor: 0, creditMinor: 500 }]) }), []));
    await upload(user);
    await user.click(await screen.findByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText('nicht im Kontenplan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buchen' })).toBeDisabled();
  });
});
