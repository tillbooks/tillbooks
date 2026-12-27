/**
 * D215 on the Übersicht (owner, 20.11.2026, round 3): equal heights per row filled with content, the Bankzeilen
 * button beside its count, the key figures folded by one icon, loading in the shape of what loads, and Swiss date
 * fields. One case per value of every new setting, the default first. The transport is canned per action, so every
 * assertion is about what the surface renders. Every name and amount here is invented.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { watchReads } from '../../test-transport';
import { Uebersicht } from './index';
import { BANK_FILL_LINES } from './BankTile';
import { fitUnits } from './Fill';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'calm');
});

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const DRILL = (route: string) => ({ studioRoute: route, mcpTool: 'aging_report', params: { workspaceId: 'ws_test' } });
const css = (file: string) => readFileSync(resolve(process.cwd(), `src/surfaces/Uebersicht/${file}`), 'utf8');

const BANK_BALANCE = {
  tile: 'bank_balance',
  ok: true,
  valueRappen: 1_234_500,
  currency: 'CHF',
  asOf: '2026-11-06',
  glyph: '●',
  drill: DRILL('/bank'),
  accounts: [
    { bankAccountId: 'ba1', name: 'Beispielkonto', ibanLast4: '0001', currency: 'CHF', bankMinor: 1_234_500, statementDate: '2026-11-06', bookedMinor: 1_200_000, openCount: 3, openMinor: 34_500, differenceMinor: 0, reason: null },
  ],
};
const BANK_INBOX = { tile: 'bank_inbox', ok: true, glyph: '⇄', waiting: 3, open: 13, needs: 4, sure: 9, noReceipt: 0 };
const RESULT = (value: number, range = { from: '2026-11-01', to: '2026-11-30' }) => ({
  tile: 'result',
  ok: true,
  valueRappen: value,
  currency: 'CHF',
  range,
  glyph: '=',
  drill: DRILL('/reports'),
  detail: { revenueMinor: 500_000, expenseMinor: 500_000 - value, resultMinor: value },
});
const TILES = [
  BANK_BALANCE,
  BANK_INBOX,
  RESULT(120_000),
  { tile: 'ar_aging', ok: true, valueRappen: 850_000, currency: 'CHF', asOf: '2026-11-30', glyph: '◧', drill: DRILL('/open-items'), detail: { overdueMinor: 210_000, creditMinor: -32_000 } },
  { tile: 'mwst_due', ok: true, valueRappen: 420_000, currency: 'CHF', asOf: '2026-12-31', glyph: '§', drill: DRILL('/vat'), detail: {} },
];

const suggestion = (n: number) => ({
  actionId: `va_${n}`,
  actor: 'agent',
  dialCapability: 'post',
  actionTool: 'book_bank_line',
  payload: { bankTxnId: `btx_${n}`, target: { kind: 'accounts', legs: [{ accountId: 'acc_51', amountMinor: 2000 + n }] }, idempotencyKey: `k${n}` },
  agentReason: null,
  status: 'pending',
  createdAt: '2026-11-14T08:00:00.000Z',
  lineFacts: { date: '2026-11-1' + (n % 10), counterparty: `Beispiel Lieferant ${n}`, text: null, amountMinor: -(2000 + n), currency: 'CHF' },
  evidence: { certainty: 'sure', reasons: ['agrees'] },
  batchable: true,
});

const SERIES = {
  from: '2025-12-01',
  to: '2026-11-30',
  months: [],
  topExpenses: [],
  otherExpensesMinor: 0,
  expenseTotalMinor: 0,
  currency: 'CHF',
  bankAccounts: 1,
  balances: [
    { month: '2026-09', date: '2026-09-30', bankMinor: 900_000, bookedMinor: 900_000 },
    { month: '2026-10', date: '2026-10-31', bankMinor: 1_100_000, bookedMinor: 1_100_000 },
    { month: '2026-11', date: '2026-11-30', bankMinor: 1_234_500, bookedMinor: 1_200_000 },
  ],
};

const tasks = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `t${i}`, title: `Beispielaufgabe ${i + 1}`, dueAt: null, bucket: 'upcoming' }));

const canned = (over: Partial<Canned> = {}, actions: unknown[] = [suggestion(1), suggestion(2)]): Canned => ({
  dashboard_overview: ok({ workspaceId: 'ws_test', tiles: TILES, omitted: [] }),
  list_saved_views: ok({ entityKind: 'workspace', savedViews: [] }),
  dashboard_series: ok(SERIES),
  list_vendor_bills: ok({ bills: [], baseTotalOpenMinor: 0, baseCurrency: 'CHF' }),
  tasks_list: ok({ tasks: tasks(2), total: 2 }),
  list_accounts: ok(listAccountsFixture),
  list_drafted_actions: ok({ actions }),
  ...over,
} as Canned);

function transportOf(c: Canned): Transport {
  return async (action, input) => {
    const entry = c[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry((input ?? {}) as Record<string, unknown>) : entry;
  };
}

function renderWith(transport: Transport, prefs: Record<string, PrefValue> = {}): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  // D261: these cases pin D219's one flat list, kept as `overview.suggestions_layout = flat` (grouped is the default).
  store.seed('overview.suggestions_layout', 'flat');
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <MemoryRouter initialEntries={['/overview']}>
              <Routes>
                <Route path="*" element={<Uebersicht />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return store;
}

const renderSurface = (c: Canned, prefs: Record<string, PrefValue> = {}) => renderWith(transportOf(c), prefs);

const slot = (id: string) => document.querySelector(`[data-slot="${id}"]`) as HTMLElement;
const ready = async () => {
  const region = await screen.findByRole('region', { name: 'Vorschläge' });
  await within(region).findByText('Beispiel Lieferant 1');
  await screen.findAllByRole('button', { name: /^Ergebnis/ });
  return region;
};

describe('D215 point 9: overview.item_height = row_filled, equal heights filled with content', () => {
  it('by default (row_filled) the grid stretches its rows and every card brings its own fill', async () => {
    renderSurface(canned());
    await ready();
    const grid = document.querySelector('.uebersicht-grid') as HTMLElement;
    expect(grid).toHaveClass('uebersicht-grid--filled');
    expect(grid).not.toHaveClass('uebersicht-grid--fit');
    // A key figure fills with what a widened tile reveals: the result's two parts, the open items' overdue part.
    const result = slot('result').querySelector('[data-fill]') as HTMLElement;
    expect(within(result).getByText('Umsatz')).toBeInTheDocument();
    expect(within(result).getByText('Aufwand')).toBeInTheDocument();
    const ar = slot('ar_aging').querySelector('[data-fill]') as HTMLElement;
    expect(within(ar).getByText('Überfällig')).toBeInTheDocument();
    // D216, judge round 4: the customers' credits the figure nets, so an overdue part above the open total adds up;
    // a detail line says no "CHF" (the figure above it says none either).
    expect(within(ar).getByText('Guthaben')).toBeInTheDocument();
    expect(ar).toHaveTextContent(/Guthaben(CHF )?−320\.00/);
    for (const code of [...ar.querySelectorAll('.uebersicht-detail__row span')].filter((el) => el.textContent?.trim() === 'CHF')) {
      expect(code).toHaveClass('visually-hidden');
    }
    // The bank tile fills with its open lines by state, only the states that hold a line. D276: the lines that need
    // you lead the tile («3 brauchen dich»), so the fill no longer repeats them as a state.
    const inbox = slot('bank_inbox').querySelector('[data-fill]') as HTMLElement;
    expect(inbox).not.toHaveTextContent('brauchen dich');
    expect(inbox).toHaveTextContent('9 sicher vorgeschlagen');
    expect(inbox).not.toHaveTextContent('ohne Beleg');
  });

  it('the bank tile fills with the next open lines as rows, and says a state that holds every open line only once', async () => {
    const line = (n: number) => ({
      bankTxnId: `btx_f${n}`,
      bookingDate: `2026-11-0${n}`,
      valueDate: null,
      amountMinor: -(1000 * n + 50),
      currency: 'CHF',
      counterparty: { name: `Beispiel Händler ${n}`, iban: null },
      remittance: { text: null },
    });
    const tiles = TILES.map((x) => (x.tile === 'bank_inbox' ? { ...BANK_INBOX, needs: 13, sure: 0 } : x));
    renderSurface(
      canned({
        dashboard_overview: ok({ workspaceId: 'ws_test', tiles, omitted: [] }),
        list_bank_inbox: ok({ lines: [line(1), line(2), line(3)], summary: [], total: 13 }),
      }),
    );
    await ready();
    const fill = slot('bank_inbox').querySelector('[data-fill]') as HTMLElement;
    const rows = await within(fill).findAllByRole('link');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveAttribute('href', '/bank?line=btx_f1');
    expect(rows[0]).toHaveTextContent('Beispiel Händler 1');
    // D216 U4: the list date TT.MM., the first to go in a narrow card.
    expect(rows[0]).toHaveTextContent('01.11.');
    expect(rows[0]).not.toHaveTextContent('01.11.2026');
    // D216 U3: the true minus (U+2212), never a hyphen.
    expect(rows[0]).toHaveTextContent(/\u221210\.50/);
    // "13 brauchen dich" under "13 offen" repeats the count: it is left out.
    expect(fill).not.toHaveTextContent('brauchen dich');
  });

  it('a fill row without a counterparty takes the Bank list\'s own words, never a blank name', async () => {
    const bare = { bankTxnId: 'btx_b', bookingDate: '2026-10-18', valueDate: null, amountMinor: -8800, currency: 'CHF', counterparty: { name: null, iban: null }, remittance: { text: 'Kartenzahlung Beispielladen' }, entryRef: null };
    renderSurface(canned({ list_bank_inbox: ok({ lines: [bare], summary: [], total: 13 }) }));
    await ready();
    const fill = slot('bank_inbox').querySelector('[data-fill]') as HTMLElement;
    const row = await within(fill).findByRole('link');
    expect(row.querySelector('.uebersicht-bank__who')).toHaveTextContent('Kartenzahlung Beispielladen');
  });

  it('the bank tile skips the lines the Vorschläge card already shows and fills with the next ones', async () => {
    const line = (id: string, who: string) => ({
      bankTxnId: id,
      bookingDate: '2026-11-05',
      valueDate: null,
      amountMinor: -2500,
      currency: 'CHF',
      counterparty: { name: who, iban: null },
      remittance: { text: null },
    });
    const asked: number[] = [];
    renderSurface(
      canned({
        list_bank_inbox: (input) => {
          asked.push(Number(input.limit));
          return ok({ lines: [line('btx_1', 'Doppelt Eins'), line('btx_n1', 'Nächste AG'), line('btx_2', 'Doppelt Zwei'), line('btx_n2', 'Übernächste GmbH')], summary: [], total: 13 });
        },
      }),
    );
    await ready();
    const fill = slot('bank_inbox').querySelector('[data-fill]') as HTMLElement;
    await within(fill).findByText('Nächste AG');
    // btx_1 and btx_2 are the two Vorschläge above: said once, on the card.
    expect(within(fill).queryByText('Doppelt Eins')).toBeNull();
    expect(within(fill).queryByText('Doppelt Zwei')).toBeNull();
    expect(within(fill).getAllByRole('link').map((a) => a.textContent)).toEqual([expect.stringContaining('Nächste AG'), expect.stringContaining('Übernächste GmbH')]);
    // It asks for as many more as it skips.
    expect(asked.at(-1)).toBe(BANK_FILL_LINES + 2);
  });

  it('the bank card fills its room with its balance line from the series read', async () => {
    renderSurface(canned());
    await ready();
    const fill = await waitFor(() => {
      const el = slot('bank_balance').querySelector('[data-fill] .uebersicht-fill__line');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(fill.querySelector('.chart-sparkline')).not.toBeNull();
    expect(fill).toHaveTextContent('Kontostand, letzte 12 Monate');
  });

  it('a list card shows its further rows in the fill; with content it keeps its five', async () => {
    renderSurface(canned({ tasks_list: ok({ tasks: tasks(8), total: 8 }) }));
    await ready();
    await screen.findByText('Beispielaufgabe 8');
    const card = screen.getByRole('region', { name: 'Offene Aufgaben' });
    expect(within(card).getAllByRole('listitem')).toHaveLength(8);
    expect(card.querySelector('[data-fill]')).not.toBeNull();
  });

  it('the suggestions card shows further rows in its fill, at most ten more', async () => {
    renderSurface(canned({}, Array.from({ length: 20 }, (_, i) => suggestion(i + 1))));
    const region = await ready();
    const further = region.querySelector('.uebersicht-sugg__further') as HTMLElement;
    expect(further).not.toBeNull();
    expect(further.querySelectorAll(':scope > li')).toHaveLength(10);
    expect(region.querySelectorAll('.uebersicht-sugg__list:not(.uebersicht-sugg__further) > li')).toHaveLength(5);
  });

  it('with content no card brings a fill and a list keeps its five rows', async () => {
    renderSurface(canned({ tasks_list: ok({ tasks: tasks(8), total: 8 }) }), { 'overview.item_height': 'content' });
    await ready();
    await screen.findByText('Beispielaufgabe 5');
    expect(document.querySelector('[data-fill]')).toBeNull();
    expect(screen.queryByText('Beispielaufgabe 6')).toBeNull();
  });

  it('the fill adds nothing to a card\'s height and takes out a unit that does not fit whole', () => {
    const sheet = css('Uebersicht.css');
    expect(sheet).toMatch(/\.uebersicht-fill \{[^}]*flex: 1 1 0;[^}]*contain: size;/);
    expect(sheet).toMatch(/\.uebersicht-fill > \[data-fill-out\] \{\s*display: none;/);
    // fitUnits over a measured box: the unit past the bottom edge is out, the one inside stays.
    const box = document.createElement('div');
    const inside = document.createElement('span');
    const past = document.createElement('span');
    box.append(inside, past);
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 10, width: 10, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });
    box.getBoundingClientRect = () => rect(0, 40) as DOMRect;
    inside.getBoundingClientRect = () => rect(0, 24) as DOMRect;
    past.getBoundingClientRect = () => rect(24, 48) as DOMRect;
    fitUnits(box);
    expect(inside.hasAttribute('data-fill-out')).toBe(false);
    expect(past.hasAttribute('data-fill-out')).toBe(true);
  });
});


describe('D215 point 12: overview.bank_button, the button beside "3 brauchen dich" when the tile has room', () => {
  it('by default (beside) the count and the button share one line the tile\'s own width decides', async () => {
    renderSurface(canned());
    await ready();
    const line = slot('bank_inbox').querySelector('.uebersicht-bank__line') as HTMLElement;
    expect(line).toHaveAttribute('data-button', 'beside');
    // D276: the tile leads with the menu's figure and its words, the open lines and the proposals small under it.
    expect(line.querySelector('.uebersicht-bank__count')).toHaveTextContent(/^3$/);
    expect(line.querySelector('.uebersicht-bank__word')).toHaveTextContent('brauchen dich');
    expect(line.querySelector('.uebersicht-bank__sub')).toHaveTextContent('13 offen · 9 mit Vorschlag');
    // D216 U4: "Buchen" beside the count.
    expect(within(line).getByRole('link', { name: 'Buchen' })).toHaveAttribute('href', '/bank');
    // A container query on the tile, never the window: beside when the tile has room, under it when not.
    const sheet = css('BankTile.css');
    expect(sheet).toMatch(/\.uebersicht-bank--tile \{\s*container: uebersicht-bank \/ inline-size;/);
    expect(sheet).toMatch(/@container uebersicht-bank \(min-width: 17rem\) \{\s*\.uebersicht-bank__line\[data-button='beside'\] \{\s*flex-direction: row;/);
  });

  it('with below the button stays under the count', async () => {
    renderSurface(canned(), { 'overview.bank_button': 'below' });
    await ready();
    expect(slot('bank_inbox').querySelector('.uebersicht-bank__line')).toHaveAttribute('data-button', 'below');
  });
});

describe('D215 point 11: overview.loading, a period change opens, folds or moves no tile', () => {
  /** The first overview answers; the one a period change asks stays in flight for the whole test. */
  const holdSecondRead = () => {
    let reads = 0;
    const c = canned({
      dashboard_overview: () => {
        reads += 1;
        return reads === 1 ? ok({ workspaceId: 'ws_test', tiles: TILES, omitted: [] }) : new Promise<RestResponse>(() => {});
      },
    });
    return watchReads(transportOf(c));
  };
  const gridSlots = () => [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot'));
  const page = () => document.querySelector('section.uebersicht') as HTMLElement;

  it('by default (skeleton) the figures that follow the period wait as bars in their own place while the new read is in flight', async () => {
    const transport = holdSecondRead();
    renderWith(transport);
    await ready();
    const before = gridSlots();
    fireEvent.click(screen.getByRole('radio', { name: 'Quartal' }));
    await transport.started('dashboard_overview', 2);
    await waitFor(() => expect(page()).toHaveAttribute('data-loading', 'skeleton'));
    expect(page()).toHaveAttribute('aria-busy', 'true');
    // The same tiles in the same order, no page-wide skeleton in their place.
    expect(gridSlots()).toEqual(before);
    expect(document.querySelector('.uebersicht-grid-skeleton')).toBeNull();
    // Only what follows the period waits: the result does, the money on the bank does not.
    expect(slot('result')).toHaveClass('is-stale');
    expect(slot('ar_aging')).toHaveClass('is-stale');
    expect(slot('bank_balance')).not.toHaveClass('is-stale');
    expect(slot('bank_inbox')).not.toHaveClass('is-stale');
    // The old figure is still in the DOM: the bar has exactly its size. (D216 U3: the figure carries no "CHF"; its full
    // words ride a hidden line for a screen reader, so the visible figure is asserted where it stands.)
    expect(slot('result').querySelector('.uebersicht-value')).toHaveTextContent(/1.200.00/);
    expect(css('Uebersicht.css')).toMatch(/\.uebersicht\[data-loading='skeleton'\] \.is-stale :is\(\.uebersicht-value,[^)]*\) \{[^}]*color: transparent;[^}]*background: var\(--t-bg-soft\);/);
  });

  it('with keep_dim the old figures stay in place, dimmed, while the new read is in flight', async () => {
    const transport = holdSecondRead();
    renderWith(transport, { 'overview.loading': 'keep_dim' });
    await ready();
    const before = gridSlots();
    fireEvent.click(screen.getByRole('radio', { name: 'Jahr' }));
    await transport.started('dashboard_overview', 2);
    await waitFor(() => expect(page()).toHaveAttribute('data-loading', 'keep_dim'));
    expect(gridSlots()).toEqual(before);
    expect(slot('result')).toHaveClass('is-stale');
  });

  it('with instant there is no loading state at all while the new read is in flight, and nothing moves', async () => {
    const transport = holdSecondRead();
    renderWith(transport, { 'overview.loading': 'instant' });
    await ready();
    const before = gridSlots();
    fireEvent.click(screen.getByRole('radio', { name: 'Quartal' }));
    await transport.started('dashboard_overview', 2);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(page()).not.toHaveAttribute('data-loading');
    expect(gridSlots()).toEqual(before);
    expect(document.querySelector('.uebersicht-grid-skeleton')).toBeNull();
  });
});

describe('D215 point 10: overview.figures_toggle, the key figures fold away', () => {
  const gridSlots = () => [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot'));

  it('by default (icon) one icon folds the key figures; the suggestions, the bank and the charts stay, and the state is the person\'s', async () => {
    const store = renderSurface(canned());
    await ready();
    expect(gridSlots()).toContain('result');
    const toggle = screen.getByRole('button', { name: 'Kennzahlen einklappen' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // No helper sentence on hover (CLAUDE.md): the name alone while open.
    expect(document.body).not.toHaveTextContent('damit die Grafiken');
    fireEvent.click(toggle);
    await waitFor(() => expect(gridSlots()).not.toContain('result'));
    expect(gridSlots()).toEqual(expect.arrayContaining(['suggestions', 'bank_balance', 'bank_inbox']));
    expect(gridSlots()).not.toContain('ar_aging');
    expect(document.querySelector('.uebersicht-add')).toBeNull();
    // The charts below come up; the folded state is written to the person's preference.
    expect(document.querySelector('.uebersicht-widgets')).not.toBeNull();
    await waitFor(() => expect(store.value('overview.figures_folded')).toBe(true));
    const back = screen.getByRole('button', { name: 'Kennzahlen einblenden' });
    expect(back).toHaveAttribute('aria-expanded', 'false');
    // Folded, the hover says how many wait, nothing more.
    expect(back).toHaveAccessibleDescription('3 ausgeblendet');
    fireEvent.click(back);
    await waitFor(() => expect(gridSlots()).toContain('result'));
  });

  it('a person who folded them finds them folded on the next visit', async () => {
    renderSurface(canned(), { 'overview.figures_folded': true });
    // Folded, the key figures never render: wait for the work that stays (the suggestions and the bank).
    const region = await screen.findByRole('region', { name: 'Vorschläge' });
    await within(region).findByText('Beispiel Lieferant 1');
    await waitFor(() => expect(gridSlots()).toContain('bank_balance'));
    expect(gridSlots()).not.toContain('result');
    expect(screen.getByRole('button', { name: 'Kennzahlen einblenden' })).toBeInTheDocument();
  });

  it('with heading a quiet heading with an arrow folds them and says how many are hidden', async () => {
    renderSurface(canned(), { 'overview.figures_toggle': 'heading' });
    await ready();
    expect(screen.queryByRole('button', { name: 'Kennzahlen einklappen' })).toBeNull();
    const heading = screen.getByRole('button', { name: /^Kennzahlen/ });
    expect(heading).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(heading);
    await waitFor(() => expect(gridSlots()).not.toContain('result'));
    expect(screen.getByRole('button', { name: /^Kennzahlen/ })).toHaveTextContent('3 ausgeblendet');
  });

  it('with segments the switch shows either the key figures or the charts', async () => {
    renderSurface(canned(), { 'overview.figures_toggle': 'segments' });
    await ready();
    // Kennzahlen: the figures without the charts.
    expect(gridSlots()).toContain('result');
    expect(document.querySelector('.uebersicht-widgets')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Grafiken' }));
    await waitFor(() => expect(gridSlots()).not.toContain('result'));
    await waitFor(() => expect(document.querySelector('.uebersicht-widgets')).not.toBeNull());
  });
});

describe('D215 point 12: the custom period takes Swiss dates at the height of the segments beside it', () => {
  it('the fields show TT.MM.JJJJ, read a typed Swiss date on Enter and ask the engine in ISO', async () => {
    const froms: string[] = [];
    const c = canned();
    const answer = c.dashboard_overview as RestResponse;
    c.dashboard_overview = (input) => {
      froms.push(String(input.from));
      return answer;
    };
    renderSurface(c);
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Benutzerdefiniert' }));
    const from = screen.getByLabelText('Von') as HTMLInputElement;
    const to = screen.getByLabelText('Bis') as HTMLInputElement;
    // A text field in the person's format, never the operating system's slashes or ISO dashes.
    expect(from).toHaveAttribute('type', 'text');
    expect(from.value).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
    expect(to.value).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
    fireEvent.change(from, { target: { value: '01.01.2026' } });
    fireEvent.keyDown(from, { key: 'Enter' });
    await waitFor(() => expect(froms).toContain('2026-01-01'));
    expect(from.value).toBe('01.01.2026');
  });

  it('the date fields stand 32px tall with the segments\' 13px type', () => {
    expect(css('Uebersicht.css')).toMatch(/\.uebersicht-custom input\.field\.date-field__input \{\s*height: 32px;\s*font-size: var\(--t-font-md\);/);
  });
});

describe('D215 point 11: a period change never opens or closes a tile', () => {
  it('a figure without a value at the visit\'s first read stays off the page when the quarter has one', async () => {
    const rate = (valueBp: number | null) => ({ tile: 'receipt_rate', ok: true, valueBp, range: { from: '2026-11-01', to: '2026-11-30' }, glyph: '▣', drill: DRILL('/capture-inbox'), detail: {} });
    let reads = 0;
    const c = canned({
      dashboard_overview: () => {
        reads += 1;
        return ok({ workspaceId: 'ws_test', tiles: [...TILES, rate(reads === 1 ? null : 9000)], omitted: [] });
      },
    });
    renderSurface(c, { 'overview.tiles': [...TILES.map((x) => ({ id: x.tile, on: true })), { id: 'receipt_rate', on: true }] });
    await ready();
    const gridSlots = () => [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot'));
    const before = gridSlots();
    expect(before).not.toContain('receipt_rate');
    fireEvent.click(screen.getByRole('radio', { name: 'Quartal' }));
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect(document.querySelector('section.uebersicht')).not.toHaveAttribute('aria-busy'));
    expect(gridSlots()).toEqual(before);
  });
});
