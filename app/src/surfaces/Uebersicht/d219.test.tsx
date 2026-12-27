/**
 * D219 on the Übersicht (owner, 22.11.2026): the pick A stays the default, and "Nach Fragen ordnen" is a switch in the
 * page's own gear (the owner: settings are made right on the page). One case per value of every new setting, the
 * default first. The transport is canned per action; every name and amount here is invented.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { Uebersicht } from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'calm');
});

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const DRILL = (route: string) => ({ studioRoute: route, mcpTool: 'aging_report', params: { workspaceId: 'ws_test' } });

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

function Arrived() {
  const state = useLocation().state as { openRow?: string } | null;
  return <p data-testid="arrived">{`Pendenzen ${state?.openRow ?? ''}`}</p>;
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
                <Route path="/attention" element={<Arrived />} />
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


const sections = () => [...document.querySelectorAll('.uebersicht-section')].map((s) => s.getAttribute('data-section'));
const sectionOfSlot = (id: string) => slot(id)?.closest('.uebersicht-section')?.getAttribute('data-section') ?? null;
const openGear = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  return screen.findByRole('switch', { name: 'Nach Fragen ordnen' });
};

describe('D219: the gear on the Übersicht header, led by the switch "Nach Fragen ordnen"', () => {
  it('by default (grid) the switch is off and the page is one grid without sections', async () => {
    renderSurface(canned());
    await ready();
    const sw = await openGear();
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(sections()).toEqual([]);
    // The view choices of the page sit under the switch, the way to every setting at the foot.
    expect(document.querySelector('[data-pref="overview.suggestion_rows"]')).not.toBeNull();
    expect(document.querySelector('[data-pref="overview.open_in_card"]')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Alle Einstellungen' })).toHaveAttribute('href', '/my-settings');
  });

  it('the switch orders the page by question at once, and off brings the grid back', async () => {
    const store = renderSurface(canned());
    await ready();
    fireEvent.click(await openGear());
    await waitFor(() => expect(sections()).toEqual(['todo', 'money', 'business']));
    expect(store.value('overview.layout')).toBe('sections');
    expect(screen.getByRole('heading', { name: 'Zu tun' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Geld' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Geschäft' })).toBeInTheDocument();
    expect(sectionOfSlot('suggestions')).toBe('todo');
    expect(sectionOfSlot('bank_inbox')).toBe('todo');
    expect(sectionOfSlot('ar_aging')).toBe('todo');
    expect(sectionOfSlot('bank_balance')).toBe('money');
    expect(sectionOfSlot('mwst_due')).toBe('money');
    expect(sectionOfSlot('result')).toBe('business');
    expect(screen.getByRole('switch', { name: 'Nach Fragen ordnen' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('switch', { name: 'Nach Fragen ordnen' }));
    await waitFor(() => expect(sections()).toEqual([]));
    expect(store.value('overview.layout')).toBe('grid');
  });

  it('off returns to the arrangement the person had before (two zones stay theirs)', async () => {
    const store = renderSurface(canned(), { 'overview.layout': 'zones' });
    await ready();
    const sw = await openGear();
    fireEvent.click(sw);
    await waitFor(() => expect(store.value('overview.layout')).toBe('sections'));
    fireEvent.click(screen.getByRole('switch', { name: 'Nach Fragen ordnen' }));
    await waitFor(() => expect(store.value('overview.layout')).toBe('zones'));
  });

  it('Zurück auf Standard turns the switch off and resets the view choices', async () => {
    const store = renderSurface(canned(), { 'overview.layout': 'sections', 'overview.suggestion_rows': '10' });
    await ready();
    await openGear();
    fireEvent.click(screen.getByRole('button', { name: 'Zurück auf Standard' }));
    await waitFor(() => expect(store.value('overview.layout')).toBe('grid'));
    expect(store.value('overview.suggestion_rows')).toBe('fill');
  });

  it('the strip sets the key figures as one card above the work', async () => {
    renderSurface(canned(), { 'overview.layout': 'strip' });
    await ready();
    const strip = document.querySelector('.uebersicht-zones--strip') as HTMLElement;
    expect(strip).not.toBeNull();
    expect(strip.querySelector('.uebersicht-zone--figures')).not.toBeNull();
  });
});

describe('D219: overview.suggestion_rows', () => {
  const many = Array.from({ length: 14 }, (_, i) => suggestion(i + 1));
  const rows = () => document.querySelectorAll('.uebersicht-sugg__row').length;

  it('by default (fill) five rows, more only where the card has room', async () => {
    renderSurface(canned({}, many), { 'overview.item_height': 'content' });
    await ready();
    expect(rows()).toBe(5);
  });

  it('5 shows five rows even in a filled row', async () => {
    renderSurface(canned({}, many), { 'overview.suggestion_rows': '5' });
    await ready();
    expect(rows()).toBe(5);
  });

  it('10 shows ten rows', async () => {
    renderSurface(canned({}, many), { 'overview.suggestion_rows': '10', 'overview.item_height': 'content' });
    await ready();
    await waitFor(() => expect(rows()).toBe(10));
  });
});

describe('D219: overview.open_in_card', () => {
  it('by default (in_card) a row opens below itself in the card', async () => {
    renderSurface(canned());
    const region = await ready();
    fireEvent.click(within(region).getByText('Beispiel Lieferant 1'));
    await waitFor(() => expect(region.querySelector('.pl[data-action-id="va_1"]')?.closest('[data-open="true"], .pl--open')).not.toBeNull());
    expect(screen.queryByTestId('arrived')).toBeNull();
  });

  it('pendenzen opens Pendenzen at that row instead', async () => {
    renderSurface(canned(), { 'overview.open_in_card': 'pendenzen' });
    const region = await ready();
    fireEvent.click(within(region).getByText('Beispiel Lieferant 1'));
    expect(await screen.findByTestId('arrived')).toHaveTextContent('Pendenzen va_1');
  });
});

describe('D219: by question reads exactly what the grid reads', () => {
  for (const layout of ['grid', 'sections']) {
    it(`${layout}: each read runs a bounded number of times`, async () => {
      const calls: Record<string, number> = {};
      const c = canned();
      const counting: Transport = async (action, input) => {
        calls[action] = (calls[action] ?? 0) + 1;
        return transportOf(c)(action, input);
      };
      renderWith(counting, { 'overview.layout': layout });
      await ready();
      await act(() => new Promise<void>((r) => setTimeout(r, 1500)));
      for (const n of Object.values(calls)) expect(n).toBeLessThan(6);
    });
  }
});
