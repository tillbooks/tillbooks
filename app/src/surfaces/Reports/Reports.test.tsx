/**
 * A08 and F01, Berichte: the app-level suite for the shelf, the four statements, the saved reports and every state.
 *
 * ANCHORED ON THE RECORDINGS, NOT ON PROSE. Every account name, statutory heading, figure and
 * reconciliation verdict below is read off the fixtures in this directory, and
 * `test/reports/studio-reports-fixture.test.mjs` pins those to the live engine VALUE for value,
 * asserts the key set exactly, and asserts the ABSENCE of the four fields a statement surface might
 * be tempted to invent. Nothing here is hand-typed: eight hand-written account names in three other
 * Studio suites were wrong against the shipped chart while every KIND matched, and on a statement
 * surface the same mistake would put a wrong statutory heading on a document a Treuhänder reads.
 *
 * AXE RUNS ON A SETTLED SURFACE, NEVER THE FIRST FRAME. Three files once shipped axe tests that
 * passed with their read hung forever, auditing a skeleton. `settled()` below is the jsdom
 * equivalent of the browser harness's `waitForPaintToSettle`: real content present AND no `aria-busy`
 * region anywhere in the container.
 *
 * EVERY LOADING TEST AWAITS `transport.started(...)` BEFORE IT ASSERTS. This surface initialises
 * `loading` to `true`, so the skeleton is on screen at the first commit, before any effect has fired:
 * an assertion made without that wait would hold over a surface that reads nothing at all.
 * `app/src/loading-state-convention.test.ts` fails the build for one that does not, and no exemption
 * is registered from here.
 *
 * NO `CurrencyPicker` IS MOUNTED, so there is no unpinned `list_exchange_rates` to hang forever. The
 * only FX-shaped fact on this surface is `baseCurrency`, which every read model carries.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, useNavigate } from 'react-router-dom';

import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider } from '../../lib/prefs';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { figure } from './parts';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { neverSettles, watchReads } from '../../test-transport';
import { allowConsole } from '../../test-console';
import Reports from './index';

import trialFixture from './trial-balance.fixture.json';
import trialEmptyFixture from './trial-balance.empty.fixture.json';
import trialMismatchFixture from './trial-balance.mismatch.fixture.json';
import balanceFixture from './balance-sheet.fixture.json';
import balanceCompareFixture from './balance-sheet.compare.fixture.json';
import balanceEmptyFixture from './balance-sheet.empty.fixture.json';
import incomeFixture from './income-statement.fixture.json';
import incomeEmptyFixture from './income-statement.empty.fixture.json';
import ledgerFixture from './general-ledger.fixture.json';
import ledgerStillFixture from './general-ledger.no-movement.fixture.json';
import accountsFixture from './list-accounts.fixture.json';
import exportFixture from './export-statement.csv.fixture.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const reject = (error: string, status = 422, extra: Record<string, unknown> = {}): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

/** The workspace keeps its books in francs and closes on 31 December, like the recorded one. */
const PROFILE = ok({ profile: { baseCurrency: 'CHF', fiscalYearStart: '01-01' } });

/** The shelf's own reports, in the engine's order (the newest first). Invented. */
const REPORTS = [
  { id: 'rep_list', name: 'Kreditoren mit Status', kind: 'list', source: 'vendor_bills', filters: [], columns: ['vendorName', 'grossMinor'], format: 'csv', schedule: null, recipients: [] },
  {
    id: 'rep_bank', name: 'Bilanz für die Hausbank', kind: 'statement', source: 'balance_sheet', filters: [], columns: [], format: 'pdf',
    schedule: 'freq=monthly;at=07:00;dayOfMonth=5', recipients: ['bank@beispiel.ch'],
    statement: { period: { mode: 'moving', which: 'last', span: 'quarter' }, compare: 'year' }, open: { from: '2025-10-01', to: '2025-12-31' },
  },
];
const SOURCES = [
  {
    id: 'vendor_bills', titleI18n: { 'de-CH': 'Kreditorenrechnungen', en: 'Vendor bills' }, accountingRecord: true, available: true,
    columns: [
      { key: 'vendorName', labelI18n: { 'de-CH': 'Lieferant', en: 'Vendor' }, type: 'text' },
      { key: 'grossMinor', labelI18n: { 'de-CH': 'Brutto', en: 'Gross' }, type: 'money' },
      { key: 'status', labelI18n: { 'de-CH': 'Status', en: 'Status' }, type: 'select' },
    ],
  },
];

const HAPPY: Canned = {
  get_company_profile: PROFILE,
  trial_balance: ok(trialFixture),
  balance_sheet: ok(balanceFixture),
  income_statement: ok(incomeFixture),
  general_ledger: ok(ledgerFixture),
  list_accounts: ok(accountsFixture),
  export_statement: ok(exportFixture),
  // The drawer's own reads, so opening it from a Kontoblatt line is a real drill and not a stub.
  get_entry: ok({ entry: { id: 'entry_3', date: '2026-02-03', status: 'posted', lines: [] } }),
  vat_codes: ok({ codes: [] }),
  list_cost_centers: ok({ costCenters: [] }),
  list_period_locks: ok({ locks: [{ period: '2026-01' }, { period: '2026-02' }, { period: '2026-03' }] }),
  reports_list: ok({ reports: REPORTS }),
  reports_sources: ok({ sources: SOURCES }),
};

/** The recorded period, so no test depends on the wall clock unless it says so. */
const PERIOD_QUERY = 'from=2026-01-01&to=2026-03-31';

interface RenderOptions {
  workspaceId?: string | null;
  route?: string;
  /** Entries before `route`, with a Back button beside the page. */
  history?: string[];
  transport?: Transport;
}

/** The browser's Back. */
function Back() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Browser zurück
    </button>
  );
}

function renderReports(canned: Canned = HAPPY, options: RenderOptions = {}) {
  const { workspaceId = 'ws_test', route = `/reports?report=balance&${PERIOD_QUERY}`, transport, history } = options;
  const client = new TillClient(transport ?? fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter initialEntries={[...(history ?? []), route]} initialIndex={history?.length ?? 0}>
            <PrefsProvider>
              <Reports />
              {history !== undefined && <Back />}
            </PrefsProvider>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** Real content on screen AND nothing still announcing itself busy. See the header note. */
async function settled(container: HTMLElement, anchor: string | RegExp): Promise<void> {
  await screen.findByText(anchor);
  await waitFor(() => {
    expect(container.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
  });
}

// --- the recordings these assertions are read off ---------------------------------------------------

/** One recorded Saldenbilanz row by account number. Throws rather than asserting against undefined. */
function trialRow(number: string) {
  const row = trialFixture.rows.find((r) => r.account.number === number);
  if (row === undefined) throw new Error(`the recording has no Saldenbilanz row ${number}`);
  return row;
}

function bilanzSection(key: string) {
  const section = balanceFixture.sections.find((s) => s.key === key);
  if (section === undefined) throw new Error(`the recording has no Bilanz section ${key}`);
  return section;
}

function erfolgSection(key: string) {
  const section = incomeFixture.sections.find((s) => s.key === key);
  if (section === undefined) throw new Error(`the recording has no Erfolgsrechnung position ${key}`);
  return section;
}

const BANK = trialRow('1020');
const UMLAUF = bilanzSection('umlaufvermoegen');
const EQUITY = bilanzSection('eigenkapital');
const PERSONAL = erfolgSection('personalaufwand');

const chf = (minor: number) => figure(minor, 'CHF');

/** Every call the page made, by verb. */
function recording(canned: Canned = HAPPY) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const inner = fakeTransport(canned);
  const transport: Transport = (action, input) => {
    calls.push({ action, input });
    return inner(action, input);
  };
  return { transport, of: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

/** The engine answers from the moment it was asked, and the answer takes `ms` to arrive. */
const slow = (inner: Transport, action: string, ms: readonly number[]): Transport => {
  let n = 0;
  return async (asked, input) => {
    const answer = await inner(asked, input);
    if (asked === action) await new Promise((done) => setTimeout(done, ms[Math.min(n++, ms.length - 1)]));
    return answer;
  };
};
const pause = (ms: number) => act(async () => new Promise((done) => setTimeout(done, ms)));

const shelfItem = (name: string) => within(screen.getByRole('navigation', { name: 'Bericht wählen' })).getByRole('button', { name });
/** The row a figure stands in, by the words of its line. */
const rowOf = (name: string) => screen.getByRole('button', { name }).closest('tr') as HTMLTableRowElement;
/** The words of a line's head without its hover text (the OR citation). */
const words = (cell: Element | null) => (cell?.querySelector('button, .tooltip-wrap > :first-child') ?? cell)?.textContent;
const linkOf = (account: { number: string; name: string }) => screen.getByRole('link', { name: `${account.number} ${account.name}` });
const linkRow = (account: { number: string; name: string }) => linkOf(account).closest('tr') as HTMLTableRowElement;
const more = async () => userEvent.click(screen.getByRole('button', { name: 'Mehr' }));

beforeEach(() => {
  installMemoryStorage();
  // The engine hands back bytes, not a file, so the surface builds a Blob and hands it to the
  // browser. jsdom has no object-URL implementation, so the seam is stubbed rather than the
  // component being reshaped to suit the test.
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:x'), configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the recordings these assertions are read off', () => {
  // If a recording is re-captured against a different seed this fails FIRST and names the drift,
  // instead of every assertion below failing as an unexplained string mismatch.
  it('holds the shapes the four reports branch on', () => {
    expect(BANK.account.name).toBe('Bankkonto');
    expect(trialFixture.totals.openingMinor).toBe(0);
    expect(trialFixture.totals.closingMinor).toBe(0);
    expect(trialFixture.totals.debitMinor).toBe(2611500);
    expect(balanceFixture.aktivenMinor).toBe(balanceFixture.passivenMinor);
    expect(incomeFixture.reingewinnMinor).toBe(540000);
    expect(incomeFixture.sections).toHaveLength(11);
    expect(balanceFixture.sections).toHaveLength(7);
    expect(EQUITY.lines.filter((line) => line.account === null)).toHaveLength(2);
    expect(ledgerFixture.lines.length).toBeGreaterThan(0);
    expect(ledgerStillFixture.lines).toHaveLength(0);
    expect(ledgerStillFixture.openingMinor).not.toBe(0);
    expect(trialMismatchFixture.reconciliation.debitEqualsCredit).toBe(false);
  });
});

// --- the shelf and the shell ------------------------------------------------------------------------

/** An engine that keeps what `reports_update` changes, so the shelf that is read again shows it. */
function remembering(): Canned {
  let rows = REPORTS.map((report) => ({ ...report }) as Record<string, unknown>);
  let version = 1;
  return {
    ...HAPPY,
    reports_list: () => ok({ reports: rows }),
    reports_update: (input) => {
      rows = rows.map((row) => (row.id === input.reportId ? { ...row, ...(input.patch as object) } : row));
      return ok({ report: rows.find((row) => row.id === input.reportId), version: (version += 1), changed: true });
    },
  };
}

describe('the shelf', () => {
  it('holds the four statements and the own reports, statements before lists, and marks the open one', async () => {
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    const names = within(screen.getByRole('navigation', { name: 'Bericht wählen' })).getAllByRole('button').map((b) => b.textContent);
    expect(names.slice(0, 6)).toEqual(['Bilanz', 'Erfolgsrechnung', 'Saldenbilanz', 'Kontoblatt', 'Bilanz für die Hausbank', 'Kreditoren mit Status']);
    expect(names[6]).toContain('Neue Liste');
    expect(shelfItem('Bilanz')).toHaveAttribute('aria-current', 'true');
    expect(shelfItem('Erfolgsrechnung')).toHaveAttribute('aria-current', 'false');
  });

  it('keeps the period and the comparison when another statement is opened', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route: `/reports?report=balance&${PERIOD_QUERY}&compare=year`, transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(shelfItem('Erfolgsrechnung'));
    await settled(container, 'Personalaufwand');
    expect(seen.of('income_statement').at(-1)).toMatchObject({ periodStart: '2026-01-01', periodEnd: '2026-03-31', compareTo: { periodStart: '2025-01-01', periodEnd: '2025-03-31' } });
  });

  it('opens a saved statement with the dates it means today and its comparison, and a change keeps it open', async () => {
    const seen = recording(remembering());
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(shelfItem('Bilanz für die Hausbank'));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2025-12-31', compareTo: { asOf: '2024-12-31' } }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Bilanz für die Hausbank' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Vergleich: Vorjahr' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Ohne Vergleich' }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).not.toHaveProperty('compareTo'));
    expect(shelfItem('Bilanz für die Hausbank')).toHaveAttribute('aria-current', 'true');
  });

  it('a saved report that is gone says so and the page still reads', async () => {
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_gone' });
    await settled(container, 'Umlaufvermögen');
    expect(screen.getByText('Diesen gespeicherten Bericht gibt es nicht mehr.')).toBeInTheDocument();
  });

  it('without the right to read the own reports the statements stand alone, and that is no error', async () => {
    const { container } = renderReports({ ...HAPPY, reports_list: reject('permission_denied', 403), reports_sources: reject('permission_denied', 403) });
    await settled(container, 'Umlaufvermögen');
    expect(screen.queryByText('Meine Berichte')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a failed read of the own reports says so on the shelf and leaves the statement alone', async () => {
    allowConsole(/./);
    const { container } = renderReports({ ...HAPPY, reports_list: reject('storage_error', 500) });
    await settled(container, 'Umlaufvermögen');
    expect(within(screen.getByRole('navigation')).getByRole('alert')).toHaveTextContent('Deine Berichte konnten nicht geladen werden.');
  });
});

describe('the states of the page', () => {
  it('states the currency once, from the payload, and never as a prefix on a row', async () => {
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    expect(screen.getAllByText('CHF')).toHaveLength(1);
    expect(container.querySelector('table')?.textContent).not.toContain('CHF');
  });

  it('LOADING: renders a skeleton, with no figure and no verdict, and the shelf stays usable', async () => {
    const transport = watchReads(async (action, input) => (action === 'balance_sheet' ? neverSettles(action, input) : fakeTransport(HAPPY)(action, input)));
    const { container } = renderReports(HAPPY, { transport });
    await transport.started('balance_sheet');
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector('.rp-main table')).toBeNull();
    expect(shelfItem('Saldenbilanz')).toBeEnabled();
  });

  it('ERROR: shows the banner with a retry and renders no figure at all', async () => {
    allowConsole(/./);
    let broken = true;
    renderReports({ ...HAPPY, balance_sheet: () => (broken ? reject('storage_error', 500) : ok(balanceFixture)) });
    expect(await screen.findByText('Die Auswertung konnte nicht geladen werden.')).toBeInTheDocument();
    expect(screen.queryByText(chf(UMLAUF.subtotalMinor))).not.toBeInTheDocument();
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('Umlaufvermögen')).toBeInTheDocument();
  });

  it('needs_chart is its own state, with a route into A01', async () => {
    renderReports({ ...HAPPY, balance_sheet: reject('needs_chart') });
    expect(await screen.findByRole('link', { name: 'Kontenplan öffnen' })).toHaveAttribute('href', '/accounts');
    expect(shelfItem('Kontoblatt')).toBeEnabled();
  });

  it('a denied READ is the padlock', async () => {
    renderReports({ ...HAPPY, balance_sheet: reject('permission_denied', 422, { capability: 'read_books' }) });
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Bücher und Auswertungen lesen».');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('with no workspace it routes to setup rather than rendering a zero statement', async () => {
    renderReports(HAPPY, { workspaceId: null });
    expect(await screen.findByText('Richte zuerst einen Arbeitsbereich ein, dann kannst du auswerten.')).toBeInTheDocument();
  });

  it('R15: a reversed period is refused and no read is issued', async () => {
    const seen = recording();
    renderReports(HAPPY, { route: '/reports?report=income&from=2026-03-31&to=2026-01-01', transport: seen.transport });
    expect(await screen.findByText('Das Enddatum liegt vor dem Startdatum.')).toBeInTheDocument();
    expect(seen.of('income_statement')).toHaveLength(0);
  });

  it('R16: a malformed date in the address names itself and falls back to the default period', async () => {
    const { container } = renderReports(HAPPY, { route: '/reports?report=income&from=2026-13-40' });
    await settled(container, 'Personalaufwand');
    expect(screen.getByText(/Das ist kein gültiges Datum/)).toBeInTheDocument();
  });

  it('an older link with ?asOf= still opens the Bilanz at that day', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route: '/reports?report=balance&asOf=2025-06-30', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2025-06-30' });
  });
});

// --- the four statements ----------------------------------------------------------------------------

describe('R-S3, the Bilanz', () => {
  it('renders all seven statutory sections with the engine s figures, and the two sides', async () => {
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    const names = [...container.querySelectorAll('tr.rp-sec th')].map(words);
    expect(names).toEqual(balanceFixture.sections.map((s) => s.labels.de));
    for (const section of balanceFixture.sections) {
      const row = [...container.querySelectorAll('tr.rp-sec')].find((tr) => words(tr.querySelector('th')) === section.labels.de);
      expect(row?.querySelector('.t-money')?.textContent).toBe(chf(section.subtotalMinor));
    }
    expect([...container.querySelectorAll('tr.rp-big .t-money')].map((td) => td.textContent)).toEqual([chf(balanceFixture.aktivenMinor), chf(balanceFixture.passivenMinor)]);
  });

  it('the computed profit opens the Erfolgsrechnung of the fiscal year, and an empty carry-forward leaves no row', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    expect(EQUITY.lines.some((line) => line.key === 'ergebnisvortrag')).toBe(true);
    expect(container.textContent).not.toContain('vortrag, berechnet');
    await userEvent.click(screen.getByRole('button', { name: 'Jahresgewinn' }));
    await settled(container, 'Personalaufwand');
    expect(seen.of('income_statement').at(-1)).toMatchObject({ periodStart: '2026-01-01', periodEnd: '2026-03-31' });
  });

  it('a line opens to its newest bookings, the earlier ones and the opening, all of them the engine s', async () => {
    const seen = recording({ ...HAPPY, general_ledger: (input) => ok({ ...ledgerFixture, ...(input.latest === undefined ? {} : { lines: ledgerFixture.lines.slice(-2), earlier: { count: 2, netMinor: -59500 } }) }) });
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Bankkonto' }));
    const earlier = await screen.findByRole('button', { name: '2 frühere Buchungen' });
    expect(seen.of('general_ledger').at(-1)).toMatchObject({ accountId: BANK.account.id, periodStart: '2026-01-01', periodEnd: '2026-03-31', latest: 5 });
    expect(earlier.closest('tr')).toHaveTextContent(chf(-59500));
    expect(screen.getByText('Saldo am 01.01.2026').closest('tr')).toHaveTextContent(chf(ledgerFixture.openingMinor));
    await userEvent.click(earlier);
    expect(await screen.findByRole('heading', { level: 2, name: 'Kontoblatt' })).toBeInTheDocument();
    expect(seen.of('general_ledger').at(-1)).not.toHaveProperty('latest');
  });

  it('the differences are the engine s own, never a subtraction of the page', async () => {
    const odd = structuredClone(balanceCompareFixture);
    odd.sections[0]!.subtotalDeltaMinor = 123456; // on purpose not the difference of the two figures
    const { container } = renderReports({ ...HAPPY, balance_sheet: ok(odd) }, { route: `/reports?report=balance&${PERIOD_QUERY}&compare=period` });
    await settled(container, 'Umlaufvermögen');
    const row = screen.getByText('Umlaufvermögen').closest('tr') as HTMLTableRowElement;
    expect(row).toHaveTextContent(`+${chf(123456)}`);
  });

  it('R11: at zero the structure stands and one line says there are no entries', async () => {
    const { container } = renderReports({ ...HAPPY, balance_sheet: ok(balanceEmptyFixture) });
    await settled(container, 'Umlaufvermögen');
    expect(container.querySelectorAll('tr.rp-sec')).toHaveLength(7);
    expect(screen.getByText('Keine Buchungen in dieser Periode.')).toBeInTheDocument();
  });

  it('has no axe violations once the read has settled', async () => {
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('R-S4, the Erfolgsrechnung', () => {
  const route = `/reports?report=income&${PERIOD_QUERY}`;

  it('renders the ten enacted positions, unabbreviated and signed, and the result once, on top', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Personalaufwand');
    const enacted = incomeFixture.sections.filter((s) => s.key !== 'uebrige_positionen');
    expect([...container.querySelectorAll('tr.rp-sec th')].map(words)).toEqual(enacted.map((s) => s.labels.de));
    expect(rowOf('Personalaufwand')).toHaveTextContent(chf(PERSONAL.subtotalMinor));
    // A quarter is no fiscal year, so the result is a profit and not the annual one.
    expect([...container.querySelectorAll('tr.rp-big, tr.rp-foot')].map((tr) => tr.textContent)).toEqual([`Gewinn${chf(incomeFixture.reingewinnMinor)}`]);
  });

  it('the catch-all stands as soon as an account fell into it', async () => {
    const odd = structuredClone(incomeFixture) as unknown as { sections: { key: string; lines: unknown[] }[] };
    const last = odd.sections.find((s) => s.key === 'uebrige_positionen')!;
    last.lines = [{ ...PERSONAL.lines[0], key: '9999' }];
    const { container } = renderReports({ ...HAPPY, income_statement: ok(odd as unknown as Record<string, unknown>) }, { route });
    await settled(container, 'Personalaufwand');
    expect(screen.getByRole('button', { name: 'Übrige Positionen' })).toBeInTheDocument();
  });

  it('a loss is a negative figure under the word Verlust', async () => {
    const { container } = renderReports({ ...HAPPY, income_statement: ok({ ...incomeFixture, reingewinnMinor: -540000 }) }, { route });
    await settled(container, 'Personalaufwand');
    expect(container.querySelector('tr.rp-big')).toHaveTextContent(`Verlust${chf(-540000)}`);
  });

  it('a position opens to its accounts and an account asks for its bookings without the closing entry', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route, transport: seen.transport });
    await settled(container, 'Personalaufwand');
    await userEvent.click(screen.getByRole('button', { name: 'Personalaufwand' }));
    const wages = PERSONAL.lines[0]!;
    await userEvent.click(await screen.findByRole('button', { name: wages.account.name }));
    await waitFor(() => expect(seen.of('general_ledger').at(-1)).toMatchObject({ accountId: wages.account.id, latest: 5, withoutClose: true, periodStart: '2026-01-01' }));
  });

  it('R11: at zero every position still renders with its result at 0.00', async () => {
    const { container } = renderReports({ ...HAPPY, income_statement: ok(incomeEmptyFixture) }, { route });
    await settled(container, 'Personalaufwand');
    expect(container.querySelector('tr.rp-big')).toHaveTextContent('0.00');
    expect(container.querySelectorAll('tr.rp-sec')).toHaveLength(10);
  });

  it('has no axe violations once the read has settled', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Personalaufwand');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('R-S2, the Saldenbilanz', () => {
  const route = `/reports?report=trial&${PERIOD_QUERY}`;

  it('renders every recorded row with its name and four figures, and a total row that nets to zero', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Bankkonto');
    for (const row of trialFixture.rows) {
      const line = linkRow(row.account);
      expect([...line.querySelectorAll('td.t-num')].map((td) => td.textContent)).toEqual([row.openingMinor, row.debitMinor, row.creditMinor, row.closingMinor].map(chf));
    }
    expect([...container.querySelectorAll('tfoot td.t-num')].map((td) => td.textContent)).toEqual([0, trialFixture.totals.debitMinor, trialFixture.totals.creditMinor, 0].map(chf));
  });

  it('R27: a row leads to that account s Kontoblatt for the same period', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route, transport: seen.transport });
    await settled(container, 'Bankkonto');
    await userEvent.click(linkOf(BANK.account));
    await waitFor(() => expect(seen.of('general_ledger').at(-1)).toMatchObject({ accountId: BANK.account.id, periodStart: '2026-01-01', periodEnd: '2026-03-31' }));
  });

  it('a class closes and keeps its subtotals on screen', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Bankkonto');
    const first = trialFixture.groups[0]!;
    await userEvent.click(screen.getByRole('button', { name: first.labels.de }));
    expect(screen.queryByRole('link', { name: `${BANK.account.number} ${BANK.account.name}` })).not.toBeInTheDocument();
    expect(rowOf(first.labels.de)).toHaveTextContent(chf(first.closingMinor));
  });

  it('opens in the order of the accounts, sorts inside each class, and a filter leaves every subtotal and the total alone', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Bankkonto');
    const accounts = () => screen.getAllByRole('link').map((a) => a.textContent).filter((x) => /^\d{4} /.test(x ?? ''));
    const figures = (row: Element | null | undefined) => [...(row?.querySelectorAll('td.t-num') ?? [])].map((td) => td.textContent);
    const heads = () => Object.fromEntries([...container.querySelectorAll('tr[data-group]')].map((tr) => [tr.getAttribute('data-group'), figures(tr)]));
    const total = () => figures(container.querySelector('tfoot tr'));
    expect(accounts()).toEqual(trialFixture.groups.flatMap((g) => g.accounts).map((n) => `${n} ${trialRow(n).account.name}`));
    expect(heads()).toEqual(Object.fromEntries(trialFixture.groups.map((g) => [g.key, [g.openingMinor ?? 0, g.debitMinor, g.creditMinor, g.closingMinor].map(chf)])));
    const before = { heads: heads(), total: total(), accounts: accounts() };

    // Sorted: another order, the same rows and figures, each account still in its class.
    await userEvent.click(within(screen.getByRole('columnheader', { name: /^Soll/ })).getByRole('button', { name: /^Soll/ }));
    await waitFor(() => expect(accounts()).toEqual(trialFixture.groups.flatMap((g) => g.accounts.map(trialRow).sort((a, b) => a.debitMinor - b.debitMinor)).map((r) => `${r.account.number} ${r.account.name}`)));
    expect([heads(), total()]).toEqual([before.heads, before.total]);

    // Filtered: one account shows, and its class and the total are those of the whole statement and say so.
    await userEvent.click(screen.getByRole('button', { name: /Konto.*filtern|Filter.*Konto/ }));
    await userEvent.type(screen.getByRole('textbox'), 'Bankkonto{Enter}');
    await waitFor(() => expect(accounts()).toEqual(['1020 Bankkonto']));
    expect(total()).toEqual(before.total);
    expect(heads()).toEqual({ [trialFixture.groups[0]!.key]: before.heads[trialFixture.groups[0]!.key] });
    expect(container.querySelector('tfoot')).toHaveTextContent(`Total der ganzen Saldenbilanz (1 von ${String(trialFixture.rows.length)} Konten gezeigt)`);
  });

  it('R12: without a row it says there are no entries and shows no table', async () => {
    const { container } = renderReports({ ...HAPPY, trial_balance: ok(trialEmptyFixture) }, { route });
    await settled(container, 'Keine Buchungen in dieser Periode.');
    expect(container.querySelector('.rp-main table')).toBeNull();
  });

  it('has no axe violations once the read has settled', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Bankkonto');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('R-S5 and R-S6, the Kontoblatt and its account', () => {
  const route = `/reports?report=ledger&account=acc_2&${PERIOD_QUERY}`;

  it('renders the opening, every booking with its running balance, and the closing balance', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Warenverkauf');
    const balances = [...container.querySelectorAll('.rp-main tbody tr')].map((tr) => [...tr.querySelectorAll('td.t-num')].at(-1)?.textContent);
    expect(balances).toEqual([ledgerFixture.openingMinor, ...ledgerFixture.lines.map((l) => l.runningMinor)].map(chf));
    expect(container.querySelector('tfoot')).toHaveTextContent(chf(ledgerFixture.closingMinor));
  });

  it('a sorted list drops opening and closing and counts its bookings instead', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Warenverkauf');
    await userEvent.click(within(screen.getByRole('columnheader', { name: /Soll/ })).getByRole('button', { name: /^Soll/ }));
    await waitFor(() => expect(container.querySelector('tfoot')).toHaveTextContent(`${String(ledgerFixture.lines.length)} Buchungen`));
    expect(screen.queryByText('Eröffnungssaldo')).not.toBeInTheDocument();
  });

  it('R28: a booking opens its lines in place and the entry from there', async () => {
    const entry = ok({ entry: { id: 'entry_3', date: '2026-02-03', status: 'posted', lines: [{ account: 'acc_2', debit: 540500, credit: 0 }, { account: 'acc_9', debit: 0, credit: 540500 }] } });
    const { container } = renderReports({ ...HAPPY, get_entry: entry }, { route });
    await settled(container, 'Warenverkauf');
    await userEvent.click(screen.getByRole('button', { name: /^Warenverkauf: / }));
    await userEvent.click(await screen.findByRole('button', { name: 'Buchung öffnen' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('the browser going from one open entry straight to another reads the other one, its files included', async () => {
    const asked: string[] = [];
    const entry = (i: Record<string, unknown>) =>
      ok({ entry: { id: i.entryId, date: '2026-02-03', status: 'posted' }, lines: [], receiptRecords: [{ kind: 'journal_entry', id: i.entryId }, { kind: 'vendor_bill', id: `bill_of_${String(i.entryId)}` }] });
    const files = (i: Record<string, unknown>) => {
      asked.push(String(i.entityId));
      return ok({ files: [] });
    };
    renderReports({ ...HAPPY, get_entry: entry, files_list_linked: files }, { route: `${route}&entry=entry_4`, history: [`${route}&entry=entry_3`] });
    await waitFor(() => expect(asked).toContain('bill_of_entry_4'));
    expect(asked).not.toContain('bill_of_entry_3');
    await userEvent.click(screen.getByText('Browser zurück'));
    await waitFor(() => expect(asked).toContain('bill_of_entry_3'));
  });

  it('a phone shows the last bookings, the earlier ones under one line with the balance they lead to, and sorts once all are there', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const lines = Array.from({ length: 23 }, (_, i) => ({ ...ledgerFixture.lines[0]!, entryId: `e${String(i)}`, description: `Beleg ${String(i)}`, debitMinor: 100, creditMinor: 0, runningMinor: (i + 1) * 100 }));
    const { container } = renderReports({ ...HAPPY, general_ledger: ok({ ...ledgerFixture, openingMinor: 0, lines, closingMinor: 2300 }) }, { route });
    await settled(container, 'Beleg 22');
    expect(screen.queryByText('Beleg 2')).toBeNull();
    const earlier = screen.getByRole('button', { name: '3 frühere Buchungen' });
    expect(earlier.closest('tr')).toHaveTextContent('3.00');
    expect(container.querySelector('tfoot')).toHaveTextContent('23.00');
    await userEvent.click(earlier);
    expect(await screen.findByText('Beleg 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '3 frühere Buchungen' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('an account that did not move keeps its balances under a remembered sort and filter', async () => {
    const first = renderReports(HAPPY, { route });
    await settled(first.container, 'Warenverkauf');
    await userEvent.click(within(screen.getByRole('columnheader', { name: /Soll/ })).getByRole('button', { name: /^Soll/ }));
    await waitFor(() => expect(first.container.querySelector('tfoot')).toHaveTextContent('Buchungen'));
    first.unmount();
    const { container } = renderReports({ ...HAPPY, general_ledger: ok(ledgerStillFixture) }, { route });
    await settled(container, 'Eröffnungssaldo');
    expect(container.querySelector('tfoot')).toHaveTextContent(chf(ledgerStillFixture.closingMinor));
  });

  it('R13: no movement keeps both balances and says nothing moved', async () => {
    const { container } = renderReports({ ...HAPPY, general_ledger: ok(ledgerStillFixture) }, { route });
    await settled(container, 'Eröffnungssaldo');
    expect(screen.getByText(/nichts bewegt/)).toBeInTheDocument();
    expect(container.querySelector('tfoot')).toHaveTextContent(chf(ledgerStillFixture.closingMinor));
  });

  it('without an account the picker stands in the page, and picking reads that account', async () => {
    const seen = recording();
    renderReports(HAPPY, { route: `/reports?report=ledger&${PERIOD_QUERY}`, transport: seen.transport });
    await userEvent.type(await screen.findByLabelText('Konto suchen'), 'Bankk');
    await userEvent.click(await screen.findByRole('button', { name: /1020.*Bankkonto/ }));
    await waitFor(() => expect(seen.of('general_ledger').at(-1)).toMatchObject({ accountId: BANK.account.id }));
  });

  it('R17: an account that is gone names the problem in the picker, not in the error banner', async () => {
    renderReports({ ...HAPPY, general_ledger: reject('not_found', 404) }, { route: `/reports?report=ledger&account=acc_gone&${PERIOD_QUERY}` });
    expect(await screen.findByText(/Dieses Konto gibt es/)).toBeInTheDocument();
    expect(screen.queryByText('Die Auswertung konnte nicht geladen werden.')).not.toBeInTheDocument();
  });

  it('has no axe violations once the read has settled', async () => {
    const { container } = renderReports(HAPPY, { route });
    await settled(container, 'Warenverkauf');
    expect(await axe(container)).toHaveNoViolations();
  });
});

// --- period, comparison, save, schedule, lists ----------------------------------------------------------

describe('the period', () => {
  it('names the quarter on the button, marks locked ones and picks a period in one press', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Periode: 1. Quartal 2026' }));
    expect(screen.getByRole('button', { name: '1. Quartal 2026, Periode gesperrt' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Februar 2026, Periode gesperrt' }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2026-02-28' }));
  });
});

describe('the figures belong to their heading', () => {
  it('a slow answer for the period before never lands under the new one', async () => {
    const waiting: { to: string; answer: (r: RestResponse) => void }[] = [];
    const inner = fakeTransport(HAPPY);
    const transport: Transport = (action, input) =>
      action === 'balance_sheet' ? new Promise((resolve) => waiting.push({ to: String(input.asOf), answer: resolve })) : inner(action, input);
    const { container } = renderReports(HAPPY, { transport });
    await waitFor(() => expect(waiting).toHaveLength(1));
    await userEvent.click(await screen.findByRole('button', { name: 'Periode: 1. Quartal 2026' }));
    await userEvent.click(screen.getByRole('button', { name: 'Februar 2026, Periode gesperrt' }));
    await waitFor(() => expect(waiting).toHaveLength(2));
    expect(waiting.map((w) => w.to)).toEqual(['2026-03-31', '2026-02-28']);

    await act(async () => waiting[1]!.answer(ok({ ...balanceFixture, asOf: '2026-02-28', aktivenMinor: 777700, passivenMinor: 777700 })));
    await settled(container, 'Umlaufvermögen');
    await act(async () => waiting[0]!.answer(ok(balanceFixture)));
    expect(screen.getAllByText(chf(777700)).length).toBeGreaterThan(0);
    expect(screen.queryByText(chf(balanceFixture.aktivenMinor))).toBeNull();
  });

  it('while another report is still being read, the one before is not shown under its name', async () => {
    const canned: Canned = { ...HAPPY };
    const inner = fakeTransport(canned);
    const transport = watchReads((action, input) => (action === 'income_statement' ? new Promise(() => {}) : inner(action, input)));
    const { container } = renderReports(HAPPY, { transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(shelfItem('Erfolgsrechnung'));
    await transport.started('income_statement');
    expect(screen.queryByText('Umlaufvermögen')).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });
});

describe('links and rules from before', () => {
  it('a link with dates and no report is the Saldenbilanz it always was', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route: `/reports?${PERIOD_QUERY}`, transport: seen.transport });
    await settled(container, BANK.account.name);
    expect(seen.of('trial_balance')).toHaveLength(1);
    expect(seen.of('balance_sheet')).toHaveLength(0);
  });

  it('in January the menu of an own «laufender Monat» names that rule, and a new comparison keeps it', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-10T10:00:00Z'), shouldAdvanceTime: true });
    const month = { ...REPORTS[1]!, name: 'Monat', source: 'income_statement', schedule: null, recipients: [], statement: { period: { mode: 'moving', which: 'current', span: 'month' }, compare: 'none' }, open: { from: '2027-01-01', to: '2027-01-10' } };
    const seen = recording({ ...HAPPY, reports_list: ok({ reports: [month] }), reports_update: ok({ report: month, version: 2, changed: true }) });
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Personalaufwand');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    expect(screen.getByRole('combobox', { name: 'Laufende Periode des Berichts' })).toHaveTextContent('Laufender Monat');
    await userEvent.click(screen.getByRole('combobox', { name: 'Vergleich im Bericht' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Vorjahr' }));
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
    expect(seen.of('reports_update')[0]).toMatchObject({ patch: { statement: { compare: 'year' } } });
  });
});

describe('what an admin sets for the company', () => {
  const company = (settings: Record<string, string>, own: Record<string, string> = {}): Canned => ({
    ...HAPPY,
    prefs_list: ok({ prefs: Object.entries(own).map(([key, value]) => ({ key, value })) }),
    settings_list: ok({ settings: Object.entries(settings).map(([key, value]) => ({ key, value })) }),
  });

  it('opens on the company\'s statement and reads no other one first; a person\'s own choice wins', async () => {
    const seen = recording(company({ 'reports.start_default': 'income' }));
    const { container, unmount } = renderReports(HAPPY, { route: '/reports', transport: seen.transport });
    await settled(container, 'Personalaufwand');
    expect(seen.of('balance_sheet')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(await screen.findByRole('radio', { name: 'Erfolgsrechnung' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radio', { name: 'Wie der Betrieb' })).toBeNull();
    unmount();
    const own = renderReports(company({ 'reports.start_default': 'income' }, { 'reports.start': 'balance' }), { route: '/reports' });
    await settled(own.container, 'Umlaufvermögen');
  });

  it('the total at the bottom of Bilanz and Erfolgsrechnung stands on the page only when the company says so, the one at the top always', async () => {
    const shown = renderReports(company({ 'reports.closing_total': 'page' }));
    await settled(shown.container, 'Umlaufvermögen');
    expect(shown.container.querySelectorAll('.rp-foot').length).toBeGreaterThan(0);
    shown.unmount();
    const files = company({});
    const balance = renderReports(files);
    await settled(balance.container, 'Umlaufvermögen');
    expect(balance.container.querySelectorAll('.rp-foot')).toHaveLength(0);
    expect(balance.container.querySelectorAll('.rp-big')).toHaveLength(2);
    balance.unmount();
    const income = renderReports(files, { route: '/reports?report=income' });
    await settled(income.container, 'Personalaufwand');
    expect(income.container.querySelectorAll('.rp-foot')).toHaveLength(0);
    income.unmount();
    // The Saldenbilanz says its total only once, so it stays.
    const trial = renderReports(files, { route: '/reports?report=trial' });
    await waitFor(() => expect(trial.container.querySelectorAll('tfoot tr')).toHaveLength(1));
  });

  it('a minus is red as the company says: only a loss, every sign, or none, and the figure stays the same', async () => {
    const income = HAPPY.income_statement as unknown as { body: Record<string, unknown> };
    const loses = { ...income, body: { ...income.body, reingewinnMinor: -540000 } };
    const red = async (value: string) => {
      const { container, unmount } = renderReports({ ...company({ 'reports.negative_figures': value }), income_statement: loses as unknown as NonNullable<Canned[string]> }, { route: '/reports?report=income' });
      await settled(container, 'Personalaufwand');
      const found = { red: [...container.querySelectorAll('.rp-red')].map((el) => el.textContent), text: container.querySelector('.rp-st')?.textContent };
      unmount();
      return found;
    };
    const [loss, sign, ink] = [await red('loss'), await red('sign'), await red('ink')];
    expect(new Set(loss.red)).toEqual(new Set(["-5'400.00"]));
    expect(sign.red.length).toBeGreaterThan(loss.red.length);
    expect(new Set(sign.red)).toEqual(new Set(['-']));
    expect(ink.red).toEqual([]);
    expect(sign.text).toBe(loss.text);
    expect(ink.text).toBe(loss.text);
  });
});

describe('the layout «Reiter»', () => {
  /** A person who chose, or none, in a book that shows the page as `book`. */
  const chosen = (own: string | null, book: string | null): Canned => ({
    ...HAPPY,
    prefs_list: ok({ prefs: own === null ? [] : [{ key: 'reports.page_layout', value: own }] }),
    settings_list: ok({ settings: book === null ? [] : [{ key: 'reports.layout', value: book }] }),
  });
  const tabs = () => screen.findByRole('tablist', { name: 'Bericht wählen' });

  it('follows the book until the person chooses, and the choice acts at once and is kept', async () => {
    const seen = recording({ ...chosen(null, 'tabs'), prefs_set: ok({ key: 'reports.page_layout', value: 'shelf', isDefault: false }) });
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await tabs();
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Regal' }));
    expect(screen.queryByRole('tablist', { name: 'Bericht wählen' })).toBeNull();
    expect(shelfItem('Bilanz')).toHaveAttribute('aria-current', 'true');
    await waitFor(() => expect(seen.of('prefs_set')).toEqual([{ workspaceId: 'ws_test', key: 'reports.page_layout', value: 'shelf' }]));
  });

  it('without a choice and without a book setting it is the shelf', async () => {
    const { container } = renderReports(chosen(null, null));
    await settled(container, 'Umlaufvermögen');
    expect(shelfItem('Bilanz')).toBeInTheDocument();
  });

  it('a tab keeps period and comparison, and asks the engine for exactly what the shelf asks', async () => {
    const seen = recording(chosen(null, 'tabs'));
    const { container } = renderReports(HAPPY, { route: `/reports?report=balance&${PERIOD_QUERY}&compare=year`, transport: seen.transport });
    await tabs();
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('tab', { name: 'Erfolgsrechnung' }));
    await settled(container, 'Personalaufwand');
    expect(seen.of('income_statement').at(-1)).toMatchObject({ periodStart: '2026-01-01', periodEnd: '2026-03-31', compareTo: { periodStart: '2025-01-01', periodEnd: '2025-03-31' } });
  });

  it('«Meine Berichte» holds every own report, opens one, and the tab leads back', async () => {
    const seen = recording(chosen(null, 'tabs'));
    const { container } = renderReports(HAPPY, { route: '/reports?report=own', transport: seen.transport });
    await tabs();
    await screen.findByText('Bilanz für die Hausbank');
    expect(screen.getByText('Kreditoren mit Status')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Bilanz für die Hausbank'));
    await settled(container, 'Umlaufvermögen');
    expect(screen.getByRole('tab', { name: 'Meine Berichte' })).toHaveAttribute('aria-selected', 'true');
    expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2025-12-31', compareTo: { asOf: '2024-12-31' } });
    await userEvent.click(screen.getByRole('tab', { name: 'Meine Berichte' }));
    expect(await screen.findByText('Kreditoren mit Status')).toBeInTheDocument();
  });

  it('a filter that matches nothing says so and clears; it never says there are no own reports', async () => {
    const seen = recording(chosen(null, 'tabs'));
    renderReports(HAPPY, { route: '/reports?report=own', transport: seen.transport });
    await userEvent.click(await screen.findByRole('button', { name: /^Filter.*Name/ }));
    await userEvent.type(await screen.findByRole('textbox'), 'xyz');
    await userEvent.click(await screen.findByRole('button', { name: 'Filter zurücksetzen' }));
    expect(await screen.findByText('Bilanz für die Hausbank')).toBeInTheDocument();
    expect(screen.queryByText('Noch keine eigenen Berichte.')).toBeNull();
  });

  it('passing through the own reports keeps the period and the comparison', async () => {
    const seen = recording(chosen(null, 'tabs'));
    const { container } = renderReports(HAPPY, { route: '/reports?report=income&from=2026-01-01&to=2026-03-31&compare=year', transport: seen.transport });
    await settled(container, 'Personalaufwand');
    await userEvent.click(await screen.findByRole('tab', { name: 'Meine Berichte' }));
    const before = seen.of('income_statement').length;
    await userEvent.click(screen.getByRole('tab', { name: 'Erfolgsrechnung' }));
    await waitFor(() => expect(seen.of('income_statement').length).toBeGreaterThan(before));
    expect(seen.of('income_statement').at(-1)).toMatchObject({ periodStart: '2026-01-01', periodEnd: '2026-03-31', compareTo: { periodStart: '2025-01-01', periodEnd: '2025-03-31' } });
  });

  it('own reports that could not be read are no deleted report, and without the right there is no tab for them', async () => {
    const failed = renderReports({ ...chosen(null, 'tabs'), reports_list: reject('storage_error', 500) }, { route: '/reports?saved=rep_bank' });
    expect(await screen.findByText('Deine Berichte konnten nicht geladen werden.')).toBeInTheDocument();
    expect(screen.queryByText('Diesen gespeicherten Bericht gibt es nicht mehr.')).toBeNull();
    failed.unmount();
    renderReports({ ...chosen(null, 'tabs'), reports_list: reject('permission_denied', 403) });
    await screen.findByRole('tab', { name: 'Bilanz' });
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Meine Berichte' })).toBeNull());
  });

  describe('with the own reports and without the books (ui87, A5)', () => {
    const seat = ok({ actor: 'member:m1', capabilities: ['reports.read'] });
    const ownOnly = (layout: string | null, reports: unknown[]): Canned => ({
      ...chosen(null, layout),
      whoami: seat,
      reports_list: ok({ reports }),
      reports_preview: ok({ columns: [], rows: [], total: 0 }),
      ...Object.fromEntries(['trial_balance', 'balance_sheet', 'income_statement', 'general_ledger', 'list_accounts'].map((verb) => [verb, reject('permission_denied', 422, { capability: 'read_books' })])),
    });
    const at = (canned: Canned, route: string) => {
      const client = new TillClient(fakeTransport(canned));
      return render(
        <TillClientProvider client={client}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <CapabilitiesProvider>
                <MemoryRouter initialEntries={[route]}>
                  <PrefsProvider>
                    <Reports />
                  </PrefsProvider>
                </MemoryRouter>
              </CapabilitiesProvider>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>,
      );
    };

    it('the shelf opens on the first own list she may read, never on the padlock of the Bilanz', async () => {
      at(ownOnly(null, [...REPORTS].reverse()), '/reports');
      expect(await screen.findByRole('heading', { name: 'Kreditoren mit Status' })).toBeInTheDocument();
      expect(screen.queryByRole('note')).toBeNull();
    });

    it('a list of a source she may read comes before one she may not, and the refused one names the right (N4)', async () => {
      const mail = { id: 'rep_mail', name: 'Entwürfe', kind: 'list', source: 'draft_runs', filters: [], columns: ['x'], format: 'csv', schedule: null, recipients: [] };
      const both = {
        ...ownOnly(null, [mail, ...REPORTS]),
        whoami: ok({ actor: 'member:m1', capabilities: ['reports.read', 'mail.read'] }),
        reports_sources: ok({ sources: [...SOURCES, { ...SOURCES[0], id: 'draft_runs' }] }),
      };
      const first = at({ ...both, reports_list: ok({ reports: [...REPORTS, mail] }) }, '/reports');
      expect(await screen.findByRole('heading', { name: 'Entwürfe' })).toBeInTheDocument();
      first.unmount();
      at({ ...both, reports_preview: reject('permission_denied', 422, { capability: 'read_books' }) }, '/reports?saved=rep_list');
      expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Bücher und Auswertungen lesen».');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('the tabs open on «Meine Berichte»', async () => {
      at(ownOnly('tabs', REPORTS), '/reports');
      await waitFor(() => expect(screen.getByRole('tab', { name: 'Meine Berichte' })).toHaveAttribute('aria-selected', 'true'));
    });

    it('a statement named by the address, or no list of her own: the padlock', async () => {
      const named = at(ownOnly(null, REPORTS), '/reports?report=balance');
      expect(await screen.findByRole('note')).toBeInTheDocument();
      named.unmount();
      at(ownOnly(null, []), '/reports');
      expect(await screen.findByRole('note')).toBeInTheDocument();
    });
  });

  it('«Bericht merken» stands in «…», and the name opens to be typed over', async () => {
    const seen = recording({ ...chosen(null, 'tabs'), reports_save: ok({ report: { id: 'rep_bank' }, version: 1 }) });
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await tabs();
    await settled(container, 'Umlaufvermögen');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Bericht merken' }));
    await waitFor(() => expect(seen.of('reports_save')).toHaveLength(1));
    expect(await screen.findByRole('textbox', { name: 'Name des Berichts' })).toHaveFocus();
  });

  it('has no axe violations', async () => {
    const { container } = renderReports(chosen(null, 'tabs'));
    await tabs();
    await settled(container, 'Umlaufvermögen');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('an own report keeps itself (D315)', () => {
  /** An engine that numbers the states it leaves. */
  const keeping = (over: Canned = {}): Canned => {
    let version = 1;
    const left = () => ok({ report: { id: 'rep_bank', name: 'Bilanz für die Hausbank' }, version: (version += 1), changed: true });
    return { ...HAPPY, reports_update: left, reports_restore: left, reports_schedule: left, reports_save: ok({ report: { id: 'rep_new' }, version: 1 }), reports_delete: ok({ deleted: true }), ...over };
  };
  const name = () => screen.getByRole('textbox', { name: 'Name des Berichts' });

  it('one press puts the statement there with a proposed name, settings and never a figure, and there is a way back', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: `/reports?report=income&compare=year`, transport: seen.transport });
    await settled(container, 'Personalaufwand');
    await userEvent.click(screen.getByRole('button', { name: 'Bericht merken' }));
    await waitFor(() => expect(seen.of('reports_save')).toHaveLength(1));
    const { idempotencyKey, workspaceId, ...sent } = seen.of('reports_save')[0]!;
    void idempotencyKey;
    void workspaceId;
    expect(sent).toEqual({ name: 'Erfolgsrechnung, laufendes Jahr', source: 'income_statement', statement: { period: { mode: 'moving', span: 'year', which: 'current' }, compare: 'year' } });
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(seen.of('reports_delete')[0]).toMatchObject({ reportId: 'rep_new' }));
  });

  it('no word on the page asks to save', async () => {
    const { container } = renderReports(keeping(), { route: '/reports?saved=rep_bank' });
    await settled(container, 'Umlaufvermögen');
    expect(screen.queryByRole('button', { name: /speichern/i })).toBeNull();
    await more();
    expect(screen.queryByRole('menuitem', { name: /speichern/i })).toBeNull();
  });

  it('a period no rule means stays fixed, with its dates in the name', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?report=balance&from=2024-01-05&to=2024-02-09', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Bericht merken' }));
    await waitFor(() => expect(seen.of('reports_save')[0]).toMatchObject({ name: 'Bilanz, 05.01.2024 – 09.02.2024', statement: { period: { mode: 'fixed', from: '2024-01-05', to: '2024-02-09' }, compare: 'none' } }));
  });

  it('on a fixed statement a change is only a view: nothing is written', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Vergleich: Ohne Vergleich' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Vorjahr' }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).toHaveProperty('compareTo'));
    for (const verb of ['reports_save', 'reports_update', 'reports_restore']) expect(seen.of(verb)).toHaveLength(0);
  });


  it('opening an own report and its lines writes nothing', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: BANK.account.name }));
    name().focus();
    name().blur();
    for (const verb of ['reports_save', 'reports_update', 'reports_restore']) expect(seen.of(verb)).toHaveLength(0);
  });

  it('looking at another period and comparison of an own report writes nothing, and one press leads back', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    expect(screen.queryByRole('button', { name: /^Zurück zum Bericht/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Vergleich: Vorjahr' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Ohne Vergleich' }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).not.toHaveProperty('compareTo'));
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: 'März 2025' }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2025-03-31' }));
    await userEvent.click(screen.getByRole('button', { name: /^Zurück zum Bericht/ }));
    await waitFor(() => expect(seen.of('balance_sheet').at(-1)).toMatchObject({ asOf: '2025-12-31', compareTo: { asOf: '2024-12-31' } }));
    expect(screen.queryByRole('button', { name: /^Zurück zum Bericht/ })).toBeNull();
    for (const verb of ['reports_save', 'reports_update', 'reports_schedule', 'reports_restore']) expect(seen.of(verb)).toHaveLength(0);
  });

  it('what the report keeps is set in its own part: kept at once, said, and undone to the state before it', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank&from=2024-01-01&to=2024-12-31', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Laufende Periode des Berichts' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Letztes Jahr' }));
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
    // The dates that were only looked at do not come along.
    expect(seen.of('reports_update')[0]).toMatchObject({ reportId: 'rep_bank', patch: { statement: { period: { mode: 'moving', which: 'last', span: 'year' } } } });
    expect(await screen.findByText('«Bilanz für die Hausbank» geändert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(seen.of('reports_restore')[0]).toMatchObject({ reportId: 'rep_bank', version: 1, ifVersion: 2 }));
  });

  it('an undo that comes too late says so and takes nothing away', async () => {
    const { container } = renderReports(keeping({ reports_restore: reject('report_changed') }), { route: '/reports?saved=rep_bank' });
    await settled(container, 'Umlaufvermögen');
    await userEvent.clear(name());
    await userEvent.type(name(), 'Hausbank{Enter}');
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText(/inzwischen weiter geändert/)).toBeInTheDocument();
  });

  it('the name is stored when it is left; empty stays visible with its reason and is not stored; Escape puts it back', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.clear(name());
    await userEvent.tab();
    expect(screen.getByRole('alert')).toHaveTextContent('Ein Bericht braucht einen Namen.');
    expect(seen.of('reports_update')).toHaveLength(0);
    await userEvent.type(name(), 'X{Escape}');
    expect(name()).toHaveValue('Bilanz für die Hausbank');
    expect(seen.of('reports_update')).toHaveLength(0);
    await userEvent.clear(name());
    await userEvent.type(name(), 'Hausbank');
    expect(seen.of('reports_update')).toHaveLength(0);
    await userEvent.tab();
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
    expect(seen.of('reports_update')[0]).toMatchObject({ patch: { name: 'Hausbank' } });
  });

  it('shows one of the two at a time: the calendar to look, or what the report keeps', async () => {
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank' });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    const row = screen.getByRole('button', { name: 'Im Bericht gespeichert Letztes Quartal, Vorjahr' });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('textbox', { name: 'Von' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Im Bericht gespeichert' })).toBeNull();
    await userEvent.click(row);
    expect(screen.getByRole('group', { name: 'Im Bericht gespeichert' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Von' })).toBeNull();
  });

  it('names fixed dates as a year or a quarter only when they are the whole of it, and a Kontoblatt with its account', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00Z'), shouldAdvanceTime: true });
    const line = async (over: Record<string, unknown>, anchor: string | RegExp) => {
      const report = { ...REPORTS[1]!, ...over };
      const view = renderReports({ ...HAPPY, reports_list: ok({ reports: [report] }) }, { route: '/reports?saved=rep_bank' });
      await settled(view.container, anchor);
      await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
      const words = screen.getByRole('button', { name: /^Im Bericht gespeichert/ }).textContent;
      view.unmount();
      return words;
    };
    const fixed = (from: string, to: string) => ({ statement: { period: { mode: 'fixed', from, to }, compare: 'none' }, open: { from, to } });
    expect(await line(fixed('2026-01-01', '2026-12-22'), 'Umlaufvermögen')).toContain('01.01.2026 – 22.12.2026');
    expect(await line(fixed('2026-01-01', '2026-12-31'), 'Umlaufvermögen')).toMatch(/gespeichert 2026$/);
    expect(await line({ source: 'general_ledger', statement: { period: { mode: 'moving', which: 'last', span: 'quarter' }, compare: 'none', accountId: BANK.account.id } }, /1020/)).toContain('Letztes Quartal, 1020');
  });

  it('«Fester Zeitraum» keeps the dates the report means today, not the ones looked at', async () => {
    const seen = recording(keeping());
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank&from=2024-01-01&to=2024-12-31', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    expect(screen.getByRole('radio', { name: 'Immer aktuell' })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'Fester Zeitraum' }));
    await waitFor(() => expect(seen.of('reports_update')[0]).toMatchObject({ patch: { statement: { period: { mode: 'fixed', from: '2025-10-01', to: '2025-12-31' } } } }));
  });

  it('a refused change is said and the stored one comes back', async () => {
    const { container } = renderReports(keeping({ reports_update: reject('storage_error', 500) }), { route: '/reports?saved=rep_bank' });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Vergleich im Bericht' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Ohne Vergleich' }));
    expect(await screen.findByText(/Es wurde nichts geändert/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Vergleich: Vorjahr' })).toBeInTheDocument();
  });

  it('the history tells what changed and leads back to any state', async () => {
    const base = { ...REPORTS[1]!, open: undefined };
    const versions = [
      { ...base, version: 3, at: '2026-03-02T08:00:00.000Z', actor: 'studio', name: 'Hausbank' },
      { ...base, version: 2, at: '2026-03-01T08:00:00.000Z', actor: 'agent' },
      { ...base, version: 1, at: '2026-02-01T08:00:00.000Z', actor: 'studio', schedule: null, recipients: [], statement: { period: { mode: 'fixed', from: '2025-01-01', to: '2025-03-31' }, compare: 'year' } },
    ];
    const seen = recording(keeping({ reports_history: ok({ versions }) }));
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Verlauf' }));
    const rows = within(await screen.findByRole('list', { name: 'Verlauf' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Name: Hausbank');
    // The state in force needs no way back to itself.
    expect(within(rows[0]!).queryByRole('button')).toBeNull();
    expect(rows[1]).toHaveTextContent('Immer aktuell: letztes Quartal, Zeitplan: Monatlich, am 5., 07:00, Empfänger: bank@beispiel.ch');
    expect(rows[2]).toHaveTextContent('Angelegt: Bilanz für die Hausbank');
    await userEvent.click(within(rows[2]!).getByRole('button', { name: 'Zurück auf diesen Stand' }));
    await waitFor(() => expect(seen.of('reports_restore')[0]).toMatchObject({ reportId: 'rep_bank', version: 1, ifVersion: 3 }));
    expect(await screen.findByText(/wieder auf dem früheren Stand/)).toBeInTheDocument();
  });
});

describe('changes that overtake each other', () => {
  const PREVIEW = ok({ rows: [{ vendorName: 'Holz Muster AG', grossMinor: 12050, status: 'draft' }], rowCount: 1 });

  it('a shelf read before the last change never puts it back', async () => {
    const seen = recording({ ...remembering(), reports_preview: PREVIEW });
    renderReports(HAPPY, { route: '/reports?saved=rep_list', transport: slow(seen.transport, 'reports_list', [0, 200, 900]) });
    await screen.findByText('Holz Muster AG');
    await userEvent.click(screen.getByRole('button', { name: 'Spalten' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Status' }));
    // The first change is stored and its shelf is on the way back.
    await waitFor(() => expect(seen.of('reports_list')).toHaveLength(2));
    await userEvent.click(screen.getAllByRole('checkbox')[1]!);
    // The late shelf has arrived, the one after the second change has not: the page shows what was chosen.
    await pause(300);
    expect(screen.getAllByRole('checkbox')[1]).not.toBeChecked();
    expect(seen.of('reports_update').map((input) => (input.patch as { columns: string[] }).columns)).toEqual([
      ['vendorName', 'grossMinor', 'status'],
      ['vendorName', 'status'],
    ]);
    expect(screen.getByRole('checkbox', { name: 'Status' })).toBeChecked();
  });

  it('two choices of the schedule arrive in the order they were made', async () => {
    const seen = recording({ ...HAPPY, reports_schedule: ok({ active: false }) });
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: slow(seen.transport, 'reports_schedule', [150, 0]) });
    await settled(container, 'Umlaufvermögen');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: /^Zeitplan/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'Täglich' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zeitplan entfernen' }));
    // The second waits for the first.
    expect(seen.of('reports_schedule')).toHaveLength(1);
    await waitFor(() => expect(seen.of('reports_schedule')).toHaveLength(2));
    expect(seen.of('reports_schedule')[1]).toMatchObject({ schedule: null });
  });

  it('a name that was typed is stored even when the page is left without leaving the field', async () => {
    const seen = recording({ ...HAPPY, reports_update: ok({ version: 2, changed: true }) });
    const { container, unmount } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    const field = screen.getByRole('textbox', { name: 'Name des Berichts' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Hausbank');
    expect(seen.of('reports_update')).toHaveLength(0);
    unmount();
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
    expect(seen.of('reports_update')[0]).toMatchObject({ reportId: 'rep_bank', patch: { name: 'Hausbank' } });
  });

  it('a refused name stays in its field', async () => {
    const { container } = renderReports({ ...HAPPY, reports_update: reject('storage_error', 500) }, { route: '/reports?saved=rep_bank' });
    await settled(container, 'Umlaufvermögen');
    const field = screen.getByRole('textbox', { name: 'Name des Berichts' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Hausbank{Enter}');
    expect(await screen.findByText(/Es wurde nichts geändert/)).toBeInTheDocument();
    expect(field).toHaveValue('Hausbank');
  });

  it('the history of a list names a changed filter, closes, and does not follow to another report', async () => {
    const list = REPORTS[0]!;
    const versions = [
      { ...list, version: 2, at: '2026-03-01T08:00:00.000Z', actor: 'agent', filters: [{ field: 'status', op: 'eq', value: 'draft' }] },
      { ...list, version: 1, at: '2026-02-01T08:00:00.000Z', actor: 'studio' },
    ];
    renderReports({ ...HAPPY, reports_preview: PREVIEW, reports_history: ok({ versions }) }, { route: '/reports?saved=rep_list' });
    await screen.findByText('Holz Muster AG');
    const open = async () => {
      await more();
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Verlauf' }));
      return screen.findByRole('list', { name: 'Verlauf' });
    };
    expect(within(await open()).getAllByRole('listitem')[0]).toHaveTextContent('Filter');
    await userEvent.click(within(screen.getByRole('group', { name: 'Verlauf' })).getByRole('button', { name: /^Schliessen/ }));
    expect(screen.queryByRole('group', { name: 'Verlauf' })).toBeNull();
    await open();
    expect(screen.getAllByRole('group', { name: 'Verlauf' })).toHaveLength(1);
    await userEvent.click(shelfItem('Bilanz'));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Verlauf' })).toBeNull());
  });
});

describe('what a report keeps, however the field is left', () => {
  const FIXED = { ...REPORTS[1]!, statement: { period: { mode: 'fixed', from: '2026-01-01', to: '2026-03-31' }, compare: 'none' }, open: { from: '2026-01-01', to: '2026-03-31' } };
  const open = async () => {
    const seen = recording({ ...HAPPY, reports_list: ok({ reports: [REPORTS[0], FIXED] }), reports_update: ok({ version: 2, changed: true }) });
    const view = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(view.container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    const from = screen.getByRole('textbox', { name: 'Bericht von' });
    await userEvent.clear(from);
    await userEvent.type(from, '01.02.2026');
    return { ...view, seen };
  };
  const stored = { reportId: 'rep_bank', patch: { statement: { period: { mode: 'fixed', from: '2026-02-01', to: '2026-03-31' } } } };

  it.each([
    ['a press outside', async () => userEvent.click(screen.getByRole('heading', { level: 1 }))],
    ['its own button, which closes it', async () => userEvent.click(screen.getByRole('button', { name: /^Periode:/ }))],
    ['another report', async () => userEvent.click(shelfItem('Bilanz'))],
    ['Tab', async () => userEvent.tab()],
  ])('stores a typed date after %s', async (way, leave) => {
    const { seen } = await open();
    await leave();
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
    expect(seen.of('reports_update')[0]).toMatchObject(stored);
    if (way !== 'Tab') expect(screen.queryByRole('textbox', { name: 'Bericht von' })).toBeNull();
    // The late change does not pull the person back.
    if (way === 'another report') expect(shelfItem('Bilanz')).toHaveAttribute('aria-current', 'true');
  });

  it('stores it when the page goes away, and nothing on Escape', async () => {
    const first = await open();
    first.unmount();
    await waitFor(() => expect(first.seen.of('reports_update')[0]).toMatchObject(stored));
    const second = await open();
    await userEvent.keyboard('{Escape}');
    await pause(20);
    expect(second.seen.of('reports_update')).toHaveLength(0);
  });

  it('Back to another own report: a typed date stays with its own, and nothing of it comes along', async () => {
    const other = { ...REPORTS[1]!, id: 'rep_other', name: 'Letztes Quartal' };
    for (const typed of [true, false]) {
      const seen = recording({ ...HAPPY, reports_list: ok({ reports: [FIXED, other] }), reports_update: ok({ version: 2, changed: true }) });
      const view = renderReports(HAPPY, { route: '/reports?saved=rep_bank', history: ['/reports?saved=rep_other'], transport: seen.transport });
      await settled(view.container, 'Umlaufvermögen');
      await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
      await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
      const from = screen.getByRole('textbox', { name: 'Bericht von' });
      if (typed) {
        await userEvent.clear(from);
        await userEvent.type(from, '01.02.2026');
      }
      // Without a press on the page, as the browser's own Back.
      act(() => screen.getByRole('button', { name: 'Browser zurück' }).click());
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name des Berichts' })).toHaveValue('Letztes Quartal'));
      expect(screen.queryByRole('group', { name: 'Im Bericht gespeichert' })).toBeNull();
      if (typed) {
        await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
        expect(seen.of('reports_update')[0]).toMatchObject(stored);
      } else {
        await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
        await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
        await userEvent.click(screen.getByRole('radio', { name: 'Fester Zeitraum' }));
        await waitFor(() => expect(seen.of('reports_update')).toHaveLength(1));
        expect(seen.of('reports_update')[0]).toMatchObject({ reportId: 'rep_other', patch: { statement: { period: { mode: 'fixed', from: '2025-10-01', to: '2025-12-31' } } } });
      }
      view.unmount();
    }
  });

  it('over and back in the switch returns to the very rule', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-10T10:00:00Z'), shouldAdvanceTime: true });
    const quarter = { ...REPORTS[1]!, statement: { period: { mode: 'moving', which: 'current', span: 'quarter' }, compare: 'none' }, open: { from: '2027-01-01', to: '2027-01-10' } };
    const seen = recording({ ...HAPPY, reports_list: ok({ reports: [quarter] }), reports_update: ok({ version: 2, changed: false }) });
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: slow(seen.transport, 'reports_update', [300]) });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /^Periode:/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Im Bericht gespeichert/ }));
    await userEvent.click(screen.getByRole('radio', { name: 'Fester Zeitraum' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Immer aktuell' }));
    await waitFor(() => expect(seen.of('reports_update')).toHaveLength(2));
    expect(seen.of('reports_update')[1]).toMatchObject({ patch: { statement: { period: { mode: 'moving', which: 'current', span: 'quarter' } } } });
  });

  it('a name typed on while the one before is still being stored stays, and the same name can come again after an undo', async () => {
    let rows = REPORTS.map((report) => ({ ...report }) as Record<string, unknown>);
    const named = (value: unknown) => (rows = rows.map((row) => (row.id === 'rep_bank' ? { ...row, name: value } : row)));
    const seen = recording({
      ...HAPPY,
      reports_list: () => ok({ reports: rows }),
      reports_update: (input) => {
        named((input.patch as { name: string }).name);
        return ok({ version: 2, changed: true });
      },
      reports_restore: () => {
        named('Bilanz für die Hausbank');
        return ok({ version: 3, changed: true });
      },
    });
    const { container, unmount } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: slow(seen.transport, 'reports_update', [150]) });
    await settled(container, 'Umlaufvermögen');
    const field = screen.getByRole('textbox', { name: 'Name des Berichts' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Eins{Enter}');
    await userEvent.type(field, ' zwei');
    await pause(200);
    expect(field).toHaveValue('Eins zwei');
    await userEvent.tab();
    await pause(200);
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(field).toHaveValue('Bilanz für die Hausbank'));
    await userEvent.clear(field);
    await userEvent.type(field, 'Eins zwei');
    unmount();
    await waitFor(() => expect(seen.of('reports_update').map((input) => (input.patch as { name: string }).name)).toEqual(['Eins', 'Eins zwei', 'Eins zwei']));
  });
});

describe('the schedule', () => {
  it('opens in place, says nothing is sent, and stores a change at once', async () => {
    const seen = recording({ ...HAPPY, reports_schedule: ok({ active: false }) });
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Zeitplan: Monatlich, am 5., 07:00' }));
    const card = screen.getByRole('group', { name: 'Zeitplan' });
    expect(card).toHaveTextContent('Vorgemerkt, Versand nur in der Cloud');
    expect(within(card).getByLabelText('Empfänger')).toHaveValue('bank@beispiel.ch');
    await userEvent.click(within(card).getByRole('radio', { name: 'Täglich' }));
    await waitFor(() => expect(seen.of('reports_schedule')[0]).toMatchObject({ reportId: 'rep_bank', schedule: { freq: 'daily', at: '07:00' }, recipients: ['bank@beispiel.ch'] }));
    // Leaving a field that was not changed writes nothing.
    await userEvent.click(within(card).getByLabelText('Empfänger'));
    await userEvent.tab();
    expect(seen.of('reports_schedule')).toHaveLength(1);
  });

  it.each([
    ['a schedule', 'rep_bank', REPORTS],
    ['none yet', 'rep_bank', [REPORTS[0], { ...REPORTS[1]!, schedule: null, recipients: [] }]],
  ])('opened by the keyboard with %s, a second Enter stores nothing', async (_name, id, reports) => {
    const seen = recording({ ...HAPPY, reports_list: ok({ reports }), reports_schedule: ok({ active: false }) });
    const { container } = renderReports(HAPPY, { route: `/reports?saved=${id}`, transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await more();
    const item = await screen.findByRole('menuitem', { name: /^Zeitplan/ });
    act(() => item.focus());
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement?.textContent).not.toBe('Zeitplan entfernen');
    expect(screen.getByRole('group', { name: 'Zeitplan' })).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Enter}');
    await pause(20);
    expect(seen.of('reports_schedule')).toHaveLength(0);
  });

  it('asks before a report is deleted', async () => {
    const seen = recording({ ...HAPPY, reports_delete: ok({ deleted: true }) });
    const { container } = renderReports(HAPPY, { route: '/reports?saved=rep_bank', transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Löschen' }));
    expect(seen.of('reports_delete')).toHaveLength(0);
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Bericht löschen' }));
    await waitFor(() => expect(seen.of('reports_delete')[0]).toMatchObject({ reportId: 'rep_bank' }));
  });
});

describe('an own list', () => {
  const PREVIEW = ok({ rows: [{ vendorName: 'Holz Muster AG', grossMinor: 12050, status: 'draft' }, { vendorName: 'Lack Muster', grossMinor: 7950, status: 'paid' }], rowCount: 2 });

  it('shows its columns, its count and its sum, and says a status in words', async () => {
    const seen = recording({ ...remembering(), reports_preview: PREVIEW });
    renderReports(HAPPY, { route: '/reports?saved=rep_list', transport: seen.transport });
    expect(await screen.findByText('Holz Muster AG')).toBeInTheDocument();
    expect(screen.getByText('2 Zeilen').closest('tr')).toHaveTextContent('200.00');
    expect(screen.queryByText('Entwurf')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Spalten' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Status' }));
    expect(await screen.findByText('Entwurf')).toBeInTheDocument();
    await waitFor(() => expect(seen.of('reports_update')[0]).toMatchObject({ reportId: 'rep_list', patch: { columns: ['vendorName', 'grossMinor', 'status'] } }));
  });

  it('a list cut at its limit says so and gives no sum', async () => {
    renderReports({ ...HAPPY, reports_preview: ok({ ...(PREVIEW.body as object), rowCount: 9000 }) }, { route: '/reports?saved=rep_list' });
    expect((await screen.findByText('2 von 9000 Zeilen')).closest('tr')).not.toHaveTextContent('200.00');
  });

  it('exports through a run of the report, in the format asked for', async () => {
    const seen = recording({ ...HAPPY, reports_preview: PREVIEW, reports_run: ok({ contentBase64: 'YQ==', mime: 'application/pdf' }) });
    renderReports(HAPPY, { route: '/reports?saved=rep_list', transport: seen.transport });
    await screen.findByText('Holz Muster AG');
    await userEvent.click(screen.getByRole('button', { name: 'Als PDF exportieren' }));
    await waitFor(() => expect(seen.of('reports_run')[0]).toMatchObject({ reportId: 'rep_list', format: 'pdf' }));
    expect(await screen.findByText('Kreditoren mit Status.pdf ist heruntergeladen')).toBeInTheDocument();
  });

  it('a new list takes a free name and every column of its source', async () => {
    const seen = recording({ ...HAPPY, reports_save: ok({ report: { id: 'rep_list' } }), reports_preview: PREVIEW });
    const { container } = renderReports(HAPPY, { transport: seen.transport });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: /Neue Liste/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Kreditorenrechnungen' }));
    await waitFor(() => expect(seen.of('reports_save')[0]).toMatchObject({ name: 'Kreditorenrechnungen (neu)', source: 'vendor_bills', columns: ['vendorName', 'grossMinor', 'status'] }));
  });
});

// --- the export and the reconciliation ----------------------------------------------------------------------

describe('R-S8, the export', () => {
  it('R32: repeats the exact input of the read, comparison included', async () => {
    const seen = recording();
    const { container } = renderReports(HAPPY, { route: `/reports?report=income&${PERIOD_QUERY}&compare=year`, transport: seen.transport });
    await settled(container, 'Personalaufwand');
    await more();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Als CSV exportieren' }));
    await waitFor(() => expect(seen.of('export_statement')).toHaveLength(1));
    expect(seen.of('export_statement')[0]).toEqual({ ...seen.of('income_statement').at(-1), kind: 'income', format: 'csv' });
  });

  it('saves under the engine s filename', async () => {
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Als PDF exportieren' }));
    await waitFor(() => expect(clicked).toEqual([exportFixture.artifact.filename]));
    click.mockRestore();
  });

  it('R30: without an account, and for the archive comparison, it is off and says why', async () => {
    const seen = recording();
    renderReports(HAPPY, { route: `/reports?report=ledger&${PERIOD_QUERY}`, transport: seen.transport });
    const button = await screen.findByRole('button', { name: 'Als PDF exportieren' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/Wähl zuerst ein Konto/);
    await userEvent.click(button);
    expect(seen.of('export_statement')).toHaveLength(0);
  });

  it('R31: a failed export says so with a retry, and starts no download', async () => {
    const { container } = renderReports({ ...HAPPY, export_statement: reject('storage_error', 500) });
    await settled(container, 'Umlaufvermögen');
    await userEvent.click(screen.getByRole('button', { name: 'Als PDF exportieren' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Es wurde nichts heruntergeladen.');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe('R-S9, the reconciliation', () => {
  it('a report that agrees shows no sign', async () => {
    const { container } = renderReports();
    await settled(container, 'Umlaufvermögen');
    expect(container.querySelector('.rp-chip')).toBeNull();
  });

  it('R20: a report that differs counts the accounts and gives both sides and the difference', async () => {
    const mismatch = {
      ...trialMismatchFixture,
      mismatchedAccounts: [{ account: BANK.account, reportMinor: 1795500, journalMinor: 1795400, differenceMinor: 100 }],
    };
    const { container } = renderReports({ ...HAPPY, trial_balance: ok(mismatch) }, { route: `/reports?report=trial&${PERIOD_QUERY}` });
    await settled(container, 'Bankkonto');
    await userEvent.click(screen.getByRole('button', { name: '1 Konto weicht ab' }));
    const card = await screen.findByText('1020 Bankkonto');
    expect(card.parentElement).toHaveTextContent(`Bericht${chf(1795500)}Journal${chf(1795400)}Differenz${chf(100)}`);
    // The export is NOT blocked: the file states the same verdict.
    expect(screen.getByRole('button', { name: 'Als PDF exportieren' })).toHaveAttribute('aria-disabled', 'false');
  });

  it('without a named account the failed check says in words what does not hold', async () => {
    const { container } = renderReports({ ...HAPPY, trial_balance: ok(trialMismatchFixture) }, { route: `/reports?report=trial&${PERIOD_QUERY}` });
    await settled(container, 'Bankkonto');
    await userEvent.click(screen.getByRole('button', { name: 'Stimmt nicht mit dem Journal überein' }));
    expect(await screen.findByText(/Soll und Haben sind nicht gleich/)).toBeInTheDocument();
  });
});
