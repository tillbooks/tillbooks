/**
 * D303, the Insights page to the owner's «C, korrigiert» of 20.12.2026: the ask field with the agent's three
 * questions, the board of cards (X, its way back in the gear, the agent button with its field below it), the data panel on the
 * right with the bookings behind a value marked in its chart, the counter in the head, and the corner resize that
 * saves at once. Points 9 to 14 of the UI audit of 22.12.2026 each have their own test. Synthetic data only: an invented book, invented figures.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import { useWorkspace, WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import en from './messages.en.json';
import { draftedTitle, periodText } from './model';
import { Insights } from './Insights';

const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

interface ChartFixture {
  id: string;
  title: string;
  measure: string;
  groupBy: string;
  split: string;
  period: string;
  compare: string;
  cumulative: boolean;
  type: string;
  palette: string;
  w: number;
  h: number;
  origin: string;
  mark?: string;
}

const chart = (id: string, title: string, extra: Record<string, unknown> = {}): ChartFixture => ({
  id,
  title,
  measure: 'revenue',
  groupBy: 'month',
  split: 'none',
  period: 'this_year',
  compare: 'none',
  cumulative: false,
  type: 'bar',
  palette: 'geldfluss',
  w: 6,
  h: 2,
  origin: 'starter',
  ...extra,
});

const UMSATZ = chart('umsatz', 'Umsatz pro Monat');
const BANK = chart('bank', 'Bankbestand', { measure: 'bank_balance', groupBy: 'none', type: 'number', w: 3, h: 1, mark: 'new' });

const DATA = {
  chartId: 'umsatz',
  measure: 'revenue',
  unit: 'money',
  currency: 'CHF',
  from: '2026-01-01',
  to: '2026-12-31',
  asOf: null,
  categories: [
    { key: '2026-10', label: { en: 'Oct', 'de-CH': 'Okt' } },
    { key: '2026-11', label: { en: 'Nov', 'de-CH': 'Nov' } },
  ],
  series: [{ key: 'current', label: { en: '2026', 'de-CH': '2026' }, role: 'in', values: [1_250_000, 980_000] }],
};

const DRILL = {
  chartId: 'umsatz',
  measure: 'revenue',
  unit: 'money',
  currency: 'CHF',
  series: 'current',
  key: '2026-11',
  value: 980_000,
  parts: [
    {
      role: 'value',
      label: { en: 'Net revenue', 'de-CH': 'Nettoerlöse' },
      totalMinor: 980_000,
      rowCount: 2,
      truncated: false,
      rows: [
        { kind: 'line', entryId: 'e1', lineId: 'l1', date: '2026-11-04', ref: 'R-101', description: 'Atelier am Kanal, Beratung', accountId: 'a', accountNumber: '3200', accountName: 'Dienstleistungserlöse', amountMinor: 600_000 },
        { kind: 'line', entryId: 'e2', lineId: 'l2', date: '2026-11-18', ref: 'R-102', description: 'Velostube Nord, Service', accountId: 'a', accountNumber: '3200', accountName: 'Dienstleistungserlöse', amountMinor: 380_000 },
      ],
    },
  ],
};

/** Every value of the chart, as the band reads it: October with one booking, November with two, September with none. */
const DRILL_ALL = {
  chartId: 'umsatz',
  measure: 'revenue',
  unit: 'money',
  currency: 'CHF',
  series: 'current',
  key: null,
  values: [
    { key: '2026-09', label: { en: 'September 2026', 'de-CH': 'September 2026' }, value: 0, parts: [{ role: 'value', label: { en: 'Net revenue', 'de-CH': 'Nettoerlöse' }, totalMinor: 0, rowCount: 0, truncated: false, rows: [] }] },
    {
      key: '2026-10',
      label: { en: 'October 2026', 'de-CH': 'Oktober 2026' },
      value: 1_250_000,
      parts: [
        {
          role: 'value',
          label: { en: 'Net revenue', 'de-CH': 'Nettoerlöse' },
          totalMinor: 1_250_000,
          rowCount: 1,
          truncated: false,
          rows: [{ kind: 'line', entryId: 'e0', lineId: 'l0', date: '2026-10-09', ref: 'R-100', description: 'Gasthof zur Linde, Jahresvertrag', accountId: 'a', accountNumber: '3200', accountName: 'Dienstleistungserlöse', amountMinor: 1_250_000 }],
        },
      ],
    },
    { key: '2026-11', label: { en: 'November 2026', 'de-CH': 'November 2026' }, value: 980_000, parts: DRILL.parts },
  ],
};

const pref = (key: string, value: string, values: string[]) => ({
  key,
  value,
  default: values[0],
  isDefault: value === values[0],
  stale: false,
  scope: 'person',
  schema: { type: 'enum', values },
  area: { id: 'insights', label: { en: 'Insights', 'de-CH': 'Insights' } },
  label: { en: key, 'de-CH': key },
  description: { en: 'x', 'de-CH': 'x' },
  valueLabels: null,
});

/** The pick before the band: the panel on the right, still a choice in the gear. */
const PANEL = [pref('insights.data_open', 'panel', ['band', 'panel', 'expand', 'journal'])];

type Calls = { action: string; input: Record<string, unknown> }[];

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

function setup(over: Record<string, (input: Record<string, unknown>) => RestResponse> = {}, prefs: ReturnType<typeof pref>[] = [], address = '/insights') {
  const calls: Calls = [];
  let charts = [UMSATZ, BANK];
  const routes: Record<string, (input: Record<string, unknown>) => RestResponse> = {
    prefs_list: () => okBody({ prefs }),
    insights_board_get: () => okBody({ charts, starter: true, marks: { new: charts.filter((c) => c.mark === 'new').length, changed: 0 }, settings: {}, grid: { columns: 12, maxRows: 3, maxCharts: 40 } }),
    insights_chart_data: (i) => (i['chartId'] === 'bank' ? okBody({ ...DATA, chartId: 'bank', categories: [{ key: 'asof', label: { en: 'Today', 'de-CH': 'Heute' } }], series: [{ key: 'current', label: { en: 'Bank', 'de-CH': 'Bank' }, role: 'net', values: [4_200_000] }] }) : okBody(DATA)),
    insights_suggestions: () => okBody({ role: 'owner', questions: [{ question: 'Personalaufwand pro Quartal', chart: chart('frage-1', 'Personalaufwand pro Quartal') }, { question: 'Aufwand pro Monat nach KMU-Gruppe', chart: chart('frage-2', 'Aufwand pro Monat') }, { question: 'Ergebnis pro Quartal mit Vorjahr', chart: chart('frage-3', 'Ergebnis pro Quartal') }], charts: [chart('owner-liq', 'Liquidität')], measures: [] }),
    insights_drill: (i) => okBody(i['key'] === undefined ? DRILL_ALL : DRILL),
    insights_chart_remove: (i) => {
      const gone = charts.find((c) => c.id === i['chartId']);
      charts = charts.filter((c) => c.id !== i['chartId']);
      return okBody({ removed: true, chart: gone, position: 3, marks: { new: 0, changed: 0 } });
    },
    insights_chart_add: (i) => {
      const c = i['chart'] as typeof UMSATZ;
      charts = [c, ...charts];
      return okBody({ chart: c, added: true, position: 0, marks: { new: 0, changed: 0 } });
    },
    insights_ask: (i) => okBody({ chart: { ...UMSATZ, id: i['chartId'] === undefined ? 'umsatz-quartal' : 'umsatz', groupBy: 'quarter', type: 'line', title: 'Umsatz pro Quartal' }, understood: ['pro Quartal', 'Linie'], ...(i['chartId'] !== undefined ? { previous: UMSATZ } : {}) }),
    insights_chart_update: (i) => {
      const changes = i['changes'] as Record<string, unknown>;
      const previous = charts.find((c) => c.id === i['chartId'])!;
      const next = { ...previous, ...changes };
      charts = charts.map((c) => (c.id === previous.id ? next : c));
      return okBody({ chart: next, previous, changed: true, marks: { new: 0, changed: 0 } });
    },
    insights_board_arrange: () => okBody({ charts: [], changed: true }),
    insights_marks_clear: () => {
      charts = charts.map(({ mark: _m, ...c }) => c as typeof UMSATZ);
      return okBody({ cleared: 1, marks: { new: 0, changed: 0 } });
    },
    ...over,
  };
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const route = routes[action];
    return route === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : route(input ?? {});
  };
  render(
    <MemoryRouter initialEntries={[address]}>
      <Where />
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={ALLOW_ALL}>
              <PrefsProvider>
                <Insights />
              </PrefsProvider>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

beforeEach(() => {
  resetPrefsModuleForTests();
});

/** Owner, 24.12.2026: a stored board is never announced; its way back stands in the menu of the gear. */
const takeBack = async () => {
  expect(document.querySelector('.action-feedback')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
};

describe('Insights (D303, «C, korrigiert»)', () => {
  it('opens on the board of charts with the ask field first and the three drafted questions under it', async () => {
    setup();
    expect(await screen.findByRole('article', { name: 'Umsatz pro Monat' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Bankbestand' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Was willst du sehen?' })).toBeInTheDocument();
    const drafted = await screen.findByRole('group', { name: 'Vorschläge deines Agenten' });
    expect(within(drafted).getAllByRole('button')).toHaveLength(3);
  });

  it('every card carries the agent button and X; the counter in the head shows the agent\'s new chart and clears it', async () => {
    const calls = setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    expect(within(card).getByRole('button', { name: 'Agent' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Entfernen' })).toBeInTheDocument();
    const counter = await screen.findByRole('button', { name: 'Neu vom Agenten: 1' });
    await userEvent.click(counter);
    await waitFor(() => expect(calls.some((c) => c.action === 'insights_marks_clear')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Neu vom Agenten:/ })).toBeNull());
  });

  it('X removes the chart and Rückgängig puts it back at its place', async () => {
    const calls = setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Entfernen' }));
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Umsatz pro Monat' })).toBeNull());
    await takeBack();
    expect(await screen.findByRole('article', { name: 'Umsatz pro Monat' })).toBeInTheDocument();
    const add = calls.find((c) => c.action === 'insights_chart_add');
    // The place the engine answered, not the top.
    expect(add?.input['position']).toBe(3);
    expect((add?.input['chart'] as { id: string }).id).toBe('umsatz');
  });

  it('the agent button opens its field below it; a sentence redraws the chart and Rückgängig sends the previous chart back', async () => {
    const calls = setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Agent' }));
    const field = await screen.findByRole('textbox', { name: 'Satz an den Agenten für «Umsatz pro Monat»' });
    await userEvent.type(field, 'pro Quartal, als Linie');
    await userEvent.click(screen.getByRole('button', { name: 'Neu zeichnen' }));
    expect(await screen.findByRole('article', { name: 'Umsatz pro Quartal' })).toBeInTheDocument();
    const ask = calls.find((c) => c.action === 'insights_ask');
    expect(ask?.input).toMatchObject({ question: 'pro Quartal, als Linie', chartId: 'umsatz' });
    await takeBack();
    expect(await screen.findByRole('article', { name: 'Umsatz pro Monat' })).toBeInTheDocument();
    const updates = calls.filter((c) => c.action === 'insights_chart_update');
    expect((updates.at(-1)?.input['changes'] as { groupBy: string }).groupBy).toBe('month');
  });

  it('a value opens its bookings in the panel on the right; they add up to it and the value is marked in its chart', async () => {
    const calls = setup({}, PANEL);
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    const november = await within(card).findByRole('button', { name: "Nov: CHF 9'800.00" });
    await userEvent.click(november);
    const panel = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    expect(panel.closest('.insights-panel')).not.toBeNull();
    expect(await within(panel).findByText('Atelier am Kanal, Beratung')).toBeInTheDocument();
    expect(within(panel).getByText('Velostube Nord, Service')).toBeInTheDocument();
    expect(within(panel).getAllByText("CHF 9'800.00").length).toBeGreaterThan(0);
    expect(calls.find((c) => c.action === 'insights_drill')?.input).toMatchObject({ chartId: 'umsatz', key: '2026-11', series: 'current' });
    expect(within(card).getByRole('button', { name: "Nov: CHF 9'800.00" })).toHaveAttribute('aria-pressed', 'true');
    expect(card.querySelector('.ic-value.is-selected[data-key="2026-11"]')).not.toBeNull();
  });

  it('the pick of 24.12.2026: a box opens its figures in a band under its line, every value on the left, its bookings on the right', async () => {
    const calls = setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Umsatz pro Monat' }));
    const band = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    // One shape with its box, on the board and not beside it; the band follows the last box of the line.
    expect(band.matches('.insights-band')).toBe(true);
    expect(band.parentElement?.matches('.insights-board')).toBe(true);
    expect(document.querySelector('.insights-panel')).toBeNull();
    expect(card.matches('.is-banded')).toBe(true);
    expect(band.style.gridRow).not.toBe('');
    // All three bookings, counted in the head, their total on the first line.
    expect(await within(band).findByRole('heading', { name: '3 Buchungen' })).toBeInTheDocument();
    expect(within(band).getByRole('button', { name: /^Alle/ })).toHaveAttribute('aria-current', 'true');
    expect(within(band).getByRole('button', { name: /^Alle/ }).textContent).toContain("CHF 22'300.00");
    expect(within(band).getByText('Gasthof zur Linde, Jahresvertrag')).toBeInTheDocument();
    expect(within(band).getByText('Velostube Nord, Service')).toBeInTheDocument();
    // A month nothing was booked in is folded away behind one line.
    expect(within(band).queryByText('September 2026')).toBeNull();
    await userEvent.click(within(band).getByRole('button', { name: '1 ohne Buchung' }));
    expect(within(band).getByText('September 2026')).toBeInTheDocument();
    // One read for every value; a month of them needs no second one.
    await userEvent.click(within(band).getByRole('button', { name: /^November 2026/ }));
    expect(await within(band).findByRole('heading', { name: '2 Buchungen' })).toBeInTheDocument();
    expect(within(band).queryByText('Gasthof zur Linde, Jahresvertrag')).toBeNull();
    expect(calls.filter((c) => c.action === 'insights_drill')).toHaveLength(1);
    expect(screen.getByTestId('where').textContent).toBe('/insights?figure=umsatz&value=2026-11&series=current');
    // The value is marked in its chart, a booking opens in the Journal, the figure's page is one button.
    expect(within(card).getByRole('button', { name: "Nov: CHF 9'800.00" })).toHaveAttribute('aria-pressed', 'true');
    expect(within(band).getByRole('link', { name: 'R-101' })).toHaveAttribute('href', '/journal?entry=e1');
    expect(within(band).getByRole('link', { name: 'Erfolgsrechnung' })).toHaveAttribute('href', '/reports?report=income&from=2026-11-01&to=2026-11-30');
  });

  it('the band sorts by a click on a column name, closes by its X, by Escape and by a second click on its box', async () => {
    setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    const title = within(card).getByRole('button', { name: 'Umsatz pro Monat' });
    await userEvent.click(title);
    let band = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    await within(band).findByText('Gasthof zur Linde, Jahresvertrag');
    const amounts = () => [...band.querySelectorAll('tbody td.num:last-child')].map((td) => td.textContent);
    expect(amounts()).toEqual(["12'500.00", "6'000.00", "3'800.00"]);
    await userEvent.click(within(band).getByRole('button', { name: 'Betrag CHF' }));
    expect(amounts()).toEqual(["3'800.00", "6'000.00", "12'500.00"]);
    expect(within(band).getByRole('columnheader', { name: 'Betrag CHF' })).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(within(band).getByRole('button', { name: /^Daten schliessen/ }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' })).toBeNull());
    expect(card.matches('.is-banded')).toBe(false);
    await userEvent.click(title);
    band = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    fireEvent.keyDown(band, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' })).toBeNull());
    await userEvent.click(title);
    await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    await userEvent.click(title);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' })).toBeNull());
  });

  it('a value of another series is read by itself, and rows another page carries on lead to that page', async () => {
    const carried = { ...DRILL, parts: DRILL.parts.map((p) => ({ ...p, source: { tool: 'list_open_items', input: {} } })) };
    const calls = setup({ insights_drill: (i) => okBody(i['key'] === undefined ? DRILL_ALL : carried) }, [], '/insights?figure=umsatz&value=2026-11&series=previous');
    const band = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    expect(await within(band).findByText('Atelier am Kanal, Beratung')).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'insights_drill').map((c) => c.input['key'])).toEqual([undefined, '2026-11']);
    expect(within(band).getByRole('link', { name: 'Offene Posten' })).toHaveAttribute('href', '/open-items');
    expect(band.textContent).not.toMatch(/list_open_items/);
  });

  it('the opened value stands in the address: a page opened on it shows the same bookings, and closing clears it', async () => {
    const calls = setup({}, PANEL, '/insights?figure=umsatz&value=2026-11&series=current');
    const panel = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    expect(await within(panel).findByText('Atelier am Kanal, Beratung')).toBeInTheDocument();
    expect(calls.find((c) => c.action === 'insights_drill')?.input).toMatchObject({ chartId: 'umsatz', key: '2026-11', series: 'current' });
    await userEvent.click(within(panel).getByRole('button', { name: /^Daten schliessen/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/insights'));
  });

  it('rows that another page carries on link to that page in words, never to a verb\'s name', async () => {
    const carried = { ...DRILL, parts: DRILL.parts.map((p) => ({ ...p, source: { tool: 'list_open_items', input: {} } })) };
    setup({ insights_drill: () => okBody(carried) }, PANEL);
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(await within(card).findByRole('button', { name: "Nov: CHF 9'800.00" }));
    const panel = await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' });
    expect(await within(panel).findByRole('link', { name: 'Weiter in Offene Posten' })).toHaveAttribute('href', '/open-items');
    expect(panel.textContent).not.toMatch(/list_open_items/);
  });

  it('a question in the ask field becomes a chart on the board', async () => {
    const calls = setup();
    await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Was willst du sehen?' }), 'Umsatz pro Quartal als Linie{Enter}');
    expect(await screen.findByRole('article', { name: 'Umsatz pro Quartal' })).toBeInTheDocument();
    expect(calls.some((c) => c.action === 'insights_chart_add')).toBe(true);
  });

  it('the corner resizes with the arrow keys and saves at once', async () => {
    const calls = setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    const grip = within(card).getAllByRole('button', { name: 'Grösse ändern' }).at(-1)!;
    act(() => grip.focus());
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(calls.find((c) => c.action === 'insights_board_arrange')?.input['sizes']).toEqual([{ chartId: 'umsatz', w: 9, h: 2 }]));
    expect((card as HTMLElement).style.gridColumn).toBe('1 / span 9');
  });

  it('insights.agent_edit = ask_field puts the chart as the ask field\'s topic', async () => {
    setup({}, [pref('insights.agent_edit', 'ask_field', ['popover', 'inline', 'ask_field'])]);
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Agent' }));
    expect(await screen.findByPlaceholderText('Sag dem Agenten, was er an «Umsatz pro Monat» ändern soll')).toBeInTheDocument();
  });

  it('the title opens the data; at rest the head shows no control, and each comes with the pointer or the focus (points 11 and 12)', async () => {
    setup();
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await within(card).findByRole('button', { name: "Nov: CHF 9'800.00" });
    expect(within(card).getByText('2026')).toBeInTheDocument();
    const tools = card.querySelector('.insights-card__tools') as HTMLElement;
    expect(within(tools).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Agent', 'Entfernen']);
    const css = readFileSync(join(process.cwd(), 'src/surfaces/Insights/Insights.css'), 'utf8').replace(/\s+/g, ' ');
    expect(css).toMatch(/\.insights-card__tools, \.insights-card__corner \{ opacity: 0; \}/);
    // Each rule that shows a control also reaches it: the selector, without its state, finds the control in this card.
    const shows = (css.match(/([^{}]*)\{ opacity: 1; \}/)?.[1] ?? '').split(',').map((x) => x.replace(/^.*\*\//, '').trim());
    for (const [part, states] of [['.insights-card__tools', [':hover', ':focus-within', '.is-busy']], ['.insights-card__corner', [':hover', ':focus-within', '.is-resizing']]] as const) {
      for (const state of states) {
        const rule = shows.find((x) => x.startsWith(`.insights-card${state} `) && x.endsWith(part));
        expect(rule, `${part} ${state}`).toBeDefined();
        expect(card.parentElement!.querySelector(rule!.replace(state, ''))).toBe(card.querySelector(part));
      }
    }
    expect(css).toMatch(/@media \(hover: none\) \{ \.insights-card__tools, \.insights-card__corner \{ opacity: 1; \}/);
    await userEvent.click(within(card).getByRole('button', { name: 'Umsatz pro Monat' }));
    expect(await screen.findByRole('region', { name: 'Die Zahlen hinter «Umsatz pro Monat»' })).toBeInTheDocument();
  });

  it('while the corner is pulled only an outline moves; letting go saves, Escape leaves the card as it was (point 11)', async () => {
    const calls = setup();
    const card = (await screen.findByRole('article', { name: 'Umsatz pro Monat' })) as HTMLElement;
    const board = card.parentElement as HTMLElement;
    const size = (el: HTMLElement, w: number, h: number) => {
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: w });
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: h });
    };
    size(board, 1200, 600);
    size(card, 600, 300);
    const grip = within(card).getByRole('button', { name: 'Grösse ändern' });
    const pull = (dx: number, dy: number) => {
      fireEvent.pointerDown(grip, { button: 0, clientX: 600, clientY: 300 });
      fireEvent.pointerMove(window, { clientX: 600 + dx, clientY: 300 + dy });
    };
    const before = card.style.gridColumn;
    pull(300, 150);
    expect(card.querySelector('.wsp-outline')).toHaveTextContent('L · 3');
    expect(card.style.gridColumn).toBe(before);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card.querySelector('.wsp-outline')).toBeNull();
    fireEvent.pointerUp(window);
    expect(calls.some((c) => c.action === 'insights_board_arrange')).toBe(false);
    pull(300, 150);
    fireEvent.pointerUp(window);
    await waitFor(() => expect(calls.find((c) => c.action === 'insights_board_arrange')?.input['sizes']).toEqual([{ chartId: 'umsatz', w: 9, h: 3 }]));
  });

  it('a card\'s height follows its content: no card or row forces one (point 10)', () => {
    const css = readFileSync(join(process.cwd(), 'src/surfaces/Insights/Insights.css'), 'utf8').replace(/\s+/g, ' ');
    expect(/\.insights-board \{([^}]*)\}/.exec(css)?.[1]).toContain('grid-auto-rows: auto;');
    expect(/\.insights-card \{([^}]*)\}/.exec(css)?.[1]).not.toMatch(/(block-size|height):/);
  });

  it('a new chart comes first and the board closes up around it: no hole, and the order of the page is what is seen (point 13)', async () => {
    setup();
    await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Was willst du sehen?' }), 'Umsatz pro Quartal als Linie{Enter}');
    await screen.findByRole('article', { name: 'Umsatz pro Quartal' });
    const at = screen.getAllByRole('article').map((el) => ({ name: el.getAttribute('aria-label'), column: el.style.gridColumn, row: el.style.gridRow }));
    expect(at).toEqual([
      { name: 'Umsatz pro Quartal', column: '1 / span 12', row: '1 / span 1' },
      { name: 'Umsatz pro Monat', column: '1 / span 8', row: '2 / span 1' },
      { name: 'Bankbestand', column: '9 / span 4', row: '2 / span 1' },
    ]);
  });

  it('sent is done: the agent\'s field closes and the focus is back on its button; a refused sentence stays, with the reason under it (point 14)', async () => {
    let refuse = true;
    const answer = { chart: { ...UMSATZ, groupBy: 'quarter', title: 'Umsatz pro Quartal' }, understood: ['pro Quartal'], previous: UMSATZ };
    setup({ insights_ask: () => (refuse ? { status: 422, body: { ok: false, error: 'not_understood', examples: ['pro Quartal'] } } : okBody(answer)) });
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Agent' }));
    const field = await screen.findByRole('textbox', { name: 'Satz an den Agenten für «Umsatz pro Monat»' });
    await userEvent.type(field, 'mach es schöner{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('pro Quartal');
    expect(field).toHaveValue('mach es schöner');
    refuse = false;
    await userEvent.clear(field);
    await userEvent.type(field, 'pro Quartal{Enter}');
    const redrawn = await screen.findByRole('article', { name: 'Umsatz pro Quartal' });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /Satz an den Agenten/ })).toBeNull());
    expect(document.activeElement).toBe(within(redrawn).getByRole('button', { name: 'Agent' }));
  });

  it('the ask field takes one sentence for a chart, then it is the board\'s own again (point 14)', async () => {
    setup({}, [pref('insights.agent_edit', 'ask_field', ['popover', 'inline', 'ask_field'])]);
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getByRole('button', { name: 'Agent' }));
    await userEvent.type(await screen.findByPlaceholderText('Sag dem Agenten, was er an «Umsatz pro Monat» ändern soll'), 'pro Quartal{Enter}');
    expect(await screen.findByPlaceholderText('Was willst du sehen?')).toHaveValue('');
  });

  it('a chart of nothing but zeros says that there is nothing yet, and so does a forecast without a bank account', async () => {
    setup({ insights_chart_data: (i) => (i['chartId'] === 'bank' ? { status: 409, body: { ok: false, error: 'needs_bank_account' } } : okBody({ ...DATA, series: [{ ...DATA.series[0]!, values: [0, 0] }] })) });
    expect(await screen.findAllByText('Noch keine Zahlen für diesen Zeitraum.')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('figures that could not be read say so: never an empty chart', async () => {
    setup({ insights_chart_data: () => ({ status: 500, body: { ok: false, error: 'unexpected_error' } }) });
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    expect(await within(card).findByRole('alert')).toBeInTheDocument();
    expect(within(card).queryByText('Noch keine Zahlen für diesen Zeitraum.')).toBeNull();
  });

  it('a chart whose figures the person may not read is a padlock in its card, nothing red', async () => {
    setup({ insights_chart_data: () => ({ status: 422, body: { ok: false, error: 'permission_denied', capability: 'read_books' } }) });
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    expect(await within(card).findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Bücher und Auswertungen lesen».');
    expect(within(card).queryByRole('alert')).toBeNull();
  });

  it('a full board says so and the sentence stays; the last chart says why it stays', async () => {
    setup({
      insights_chart_add: () => ({ status: 409, body: { ok: false, error: 'board_full', max: 40 } }),
      insights_chart_remove: () => ({ status: 409, body: { ok: false, error: 'board_would_be_empty' } }),
    });
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    const field = screen.getByRole('textbox', { name: 'Was willst du sehen?' });
    await userEvent.type(field, 'Umsatz pro Quartal{Enter}');
    expect(await screen.findByText('Das Board ist voll. Nimm zuerst eine Grafik weg.')).toBeInTheDocument();
    expect(field).toHaveValue('Umsatz pro Quartal');
    await userEvent.click(within(card).getByRole('button', { name: 'Entfernen' }));
    expect(await screen.findByText('Die letzte Grafik bleibt auf dem Board.')).toBeInTheDocument();
  });

  it('Enter pressed twice asks and adds once', async () => {
    const calls = setup();
    await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    const field = screen.getByRole('textbox', { name: 'Was willst du sehen?' });
    await userEvent.type(field, 'Umsatz pro Quartal');
    act(() => {
      fireEvent.submit(field.closest('form')!);
      fireEvent.submit(field.closest('form')!);
    });
    await screen.findByRole('article', { name: 'Umsatz pro Quartal' });
    expect(calls.filter((c) => c.action === 'insights_ask')).toHaveLength(1);
    expect(calls.filter((c) => c.action === 'insights_chart_add')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(await screen.findByRole('button', { name: 'Rückgängig' })).toBeInTheDocument();
  });

  it('what is typed while a chart is being saved stays, a second sentence is sent, and two suggestions both land', async () => {
    const waiting: (() => void)[] = [];
    let n = 0;
    const calls = setup();
    const send = TillClient.prototype.call;
    const held = vi.spyOn(TillClient.prototype, 'call').mockImplementation(async function (this: TillClient, action: string, input?: Record<string, unknown>) {
      if (action === 'insights_ask') {
        calls.push({ action, input: input ?? {} });
        n += 1;
        return okBody({ chart: { ...UMSATZ, id: `frage-neu-${n}`, title: String(input?.['question']) }, understood: [] }) as never;
      }
      if (action === 'insights_chart_add') await new Promise<void>((r) => waiting.push(r));
      return send.call(this, action, input) as never;
    });
    try {
      await screen.findByRole('article', { name: 'Umsatz pro Monat' });
      const field = screen.getByRole('textbox', { name: 'Was willst du sehen?' });
      await userEvent.type(field, 'Umsatz pro Quartal{Enter}');
      await waitFor(() => expect(waiting).toHaveLength(1));
      await userEvent.clear(field);
      await userEvent.type(field, 'Aufwand pro Jahr{Enter}');
      await waitFor(() => expect(waiting).toHaveLength(2));
      await userEvent.clear(field);
      await userEvent.type(field, 'Bilanz');
      const drafted = within(await screen.findByRole('group', { name: 'Vorschläge deines Agenten' })).getAllByRole('button');
      await userEvent.click(drafted[0]!);
      await userEvent.click(drafted[1]!);
      await waitFor(() => expect(waiting).toHaveLength(4));
      await act(async () => waiting.forEach((go) => go()));
      expect(await screen.findByRole('article', { name: 'Umsatz pro Quartal' })).toBeInTheDocument();
      expect(await screen.findByRole('article', { name: 'Aufwand pro Jahr' })).toBeInTheDocument();
      await waitFor(() => expect(calls.filter((c) => c.action === 'insights_chart_add')).toHaveLength(4));
      expect(field).toHaveValue('Bilanz');
    } finally {
      held.mockRestore();
    }
  });

  it('a switch of the book takes the old book\'s figures down at once', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    let go: (id: string) => void = () => undefined;
    const Switch = () => {
      go = useWorkspace().setWorkspaceId;
      return null;
    };
    const transport: Transport = async (action, input) => {
      if (action === 'prefs_list') return okBody({ prefs: [] });
      if (action === 'insights_suggestions') return okBody({ role: 'owner', questions: [], charts: [], measures: [] });
      if (action === 'insights_board_get') return input?.['workspaceId'] === 'ws_b' ? new Promise<RestResponse>((r) => (answer = r)) : okBody({ charts: [UMSATZ], starter: true, marks: { new: 0, changed: 0 }, settings: {}, grid: { columns: 12, maxRows: 3, maxCharts: 40 } });
      return okBody(DATA);
    };
    render(
      <MemoryRouter initialEntries={['/insights']}>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_a">
              <CapabilitiesContext.Provider value={ALLOW_ALL}>
                <PrefsProvider>
                  <Switch />
                  <Insights />
                </PrefsProvider>
              </CapabilitiesContext.Provider>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: "Nov: CHF 9'800.00" })).toBeInTheDocument();
    act(() => go('ws_b'));
    expect(screen.queryByRole('button', { name: "Nov: CHF 9'800.00" })).toBeNull();
    expect(screen.queryByRole('article', { name: 'Umsatz pro Monat' })).toBeNull();
    await act(async () => answer({ status: 403, body: { ok: false, error: 'permission_denied' } }));
    expect(screen.queryByRole('article', { name: 'Umsatz pro Monat' })).toBeNull();
  });

  it('a click in the unfolded bookings or in the size card is not a click on the card', async () => {
    const calls = setup({}, [pref('insights.data_open', 'expand', ['band', 'panel', 'expand', 'journal']), pref('insights.resize', 'menu', ['drag', 'menu', 'both'])]);
    const card = await screen.findByRole('article', { name: 'Umsatz pro Monat' });
    await userEvent.click(within(card).getAllByRole('button', { name: 'Grösse ändern' })[0]!);
    await userEvent.click(document.querySelector('.insights-size')!);
    expect(calls.some((c) => c.action === 'insights_drill')).toBe(false);
    await userEvent.click(await within(card).findByRole('button', { name: "Nov: CHF 9'800.00" }));
    await within(card).findByText('Atelier am Kanal, Beratung');
    await userEvent.click(card.querySelector('.insights-data')!);
    // Still that value's bookings, not the whole chart's.
    expect(within(card).getByRole('button', { name: "Nov: CHF 9'800.00" })).toHaveAttribute('aria-pressed', 'true');
    expect(calls.filter((c) => c.action === 'insights_drill').every((c) => c.input['key'] === '2026-11')).toBe(true);
  });

  it('the agent\'s mark is never under the card\'s tools', () => {
    const css = readFileSync(join(process.cwd(), 'src/surfaces/Insights/Insights.css'), 'utf8').replace(/\s+/g, ' ');
    expect(css).toMatch(/\.insights-card\.is-marked \.insights-card__head \{ grid-template-columns: fit-content\(100%\) auto minmax\(var\(--insights-tools\), 1fr\);/);
  });
});

describe('the time under a title', () => {
  const spec = (groupBy: string, period: string) => ({ groupBy, period }) as unknown as Parameters<typeof periodText>[0];
  const between = (from: string, to: string, asOf: string | null = null) => ({ from, to, asOf });
  it.each([
    ['month', 'this_year', '2026-01-01', '2026-12-31', null, '2026'],
    ['account', 'ytd', '2026-01-01', '2026-12-22', null, '2026'],
    ['quarter', 'this_quarter', '2026-10-01', '2026-12-31', null, 'Okt–Dez 2026'],
    ['month', 'last_12_months', '2026-01-01', '2026-12-31', null, '2026'],
    ['month', 'last_12_months', '2025-07-01', '2026-06-30', null, 'Jul 2025–Jun 2026'],
    ['week', 'next_90_days', '2026-12-21', '2027-03-21', '2026-12-22', '21.12.2026–21.03.2027'],
    ['none', 'this_year', '2026-01-01', '2026-12-31', '2026-12-22', '22.12.2026'],
    ['account', 'custom', '2026-03-05', '2026-04-10', null, '05.03.2026–10.04.2026'],
  ])('%s, %s', (groupBy, period, from, to, asOf, words) => {
    expect(periodText(spec(groupBy, period), between(from, to, asOf), 'de-CH')).toBe(words);
  });

  it('a title TILL drafts reads in English for a person who reads English; one a person wrote stays', () => {
    const t = (key: string) => (en as unknown as { insights: { drafted: Record<string, string> } }).insights.drafted[key.split('.').at(-1)!] ?? key;
    expect(draftedTitle('Umsatz pro Monat', t)).toBe('Revenue per month');
    expect(draftedTitle('Mein Umsatz', t)).toBe('Mein Umsatz');
    expect(draftedTitle('constructor', t)).toBe('constructor');
  });
});
