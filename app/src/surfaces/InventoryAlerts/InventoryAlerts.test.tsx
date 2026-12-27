/**
 * J07 Bestand & Alarme: the surface's load states, the report switch, money-at-the-edge rendering and
 * the severity chip. House discipline: every copy assertion goes through the de-CH catalogue rather
 * than a literal typed here, and the loading assertion proves the read went in flight.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider, formatMoney } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { watchReads, neverSettles } from '../../test-transport';
import InventoryAlerts from './index';
import de from './messages.de-CH.json';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const baseCanned = (): Canned => ({
  inventory_alerts: ok({
    alerts: [
      { alert_key: 'low_stock:it1', type: 'low_stock', severity: 'critical', title: 'Low stock', summary: 'Widget: 0/5', suggested_action: 'create_requisition' },
    ],
    counts_by_severity: { critical: 1, warning: 0, info: 0 },
  }),
  inventory_stock_position: ok({
    rows: [{ item_id: 'it1', item_name: 'Widget', item_number: 'W-1', location_name: 'Lager', qty: 12, extended_value_rappen: 40000 }],
    totals: { count: 1, qty: 12, value_rappen: 40000 },
  }),
  inventory_low_stock: ok({ items: [], count: 0 }),
  inventory_reorder_candidates: ok({ candidates: [], count: 0 }),
  inventory_slow_movers: ok({ items: [], count: 0 }),
  inventory_anomalies: ok({ anomalies: [], counts_by_severity: { critical: 0, warning: 0, info: 0 } }),
  inventory_valuation_status: ok({ status: 'aligned', current_value_rappen: 0, last_posted_value_rappen: null, drift_rappen: 0, drift_pct: null }),
  inventory_cycle_count_status: ok({ sessions: [], count: 0 }),
});

function tree(canned: Canned, workspaceId: string | null) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <InventoryAlerts />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const renderSurface = (canned: Canned, workspaceId: string | null = 'ws_test') => render(tree(canned, workspaceId));

describe('InventoryAlerts, the load states', () => {
  it('shows the loading skeleton once the first report read has started', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <InventoryAlerts />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await transport.started('inventory_alerts');
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it('prompts for a workspace when none is chosen', () => {
    renderSurface(baseCanned(), null);
    expect(screen.getByText(de.inventory.alerts.noWorkspace)).toBeInTheDocument();
  });

  it('surfaces the error banner on a failed read', async () => {
    renderSurface({ ...baseCanned(), inventory_alerts: reject('unexpected_error', 500) });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});

describe('InventoryAlerts, the report body', () => {
  it('the open report clicked again keeps its rows', async () => {
    renderSurface(baseCanned());
    const word = de.inventory.alerts.type.low_stock;
    await screen.findAllByText(word);
    await userEvent.click(screen.getByRole('tab', { selected: true }));
    expect(screen.getAllByText(word).length).toBeGreaterThan(0);
  });

  it('renders the unified alert with its severity chip, localized on the de-CH default', async () => {
    renderSurface(baseCanned());
    // The low_stock type token localizes to the de-CH label in both the type and title columns.
    expect((await screen.findAllByText(de.inventory.alerts.type.low_stock)).length).toBeGreaterThan(0);
    // The chip carries the localized severity text, not the raw 'critical' token.
    // The shared Status word (K-22): the danger glyph beside the localized word, no chip.
    const chip = document.querySelector('.status-word[data-kind="danger"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe(de.inventory.alerts.severity.critical);
    // The raw English title must not leak on the de-CH surface.
    expect(screen.queryByText('Low stock')).not.toBeInTheDocument();
  });

  it('a lot whose last day is no date gets its own headline, not «near expiry»', async () => {
    renderSurface({
      ...baseCanned(),
      inventory_alerts: ok({
        alerts: [{ alert_key: 'lot_near_expiry:lot_1:day', type: 'lot_near_expiry', severity: 'critical', title: 'Lot with a last day that is no day', summary: 'ALT: 31.12.2020', suggested_action: 'review_lot', payload: { expiryDate: '31.12.2020', onHand: 5, expired: false, dayUnreadable: true } }],
        counts_by_severity: { critical: 1, warning: 0, info: 0 },
      }),
    });
    expect(await screen.findByText(de.inventory.alerts.headline.lot_day_unreadable)).toBeInTheDocument();
  });

  it('localizes an alert row and formats the drift summary as CHF, not raw tokens or Rappen', async () => {
    renderSurface({
      ...baseCanned(),
      inventory_alerts: ok({
        alerts: [
          {
            alert_key: 'valuation_drift:r1',
            type: 'valuation_drift',
            severity: 'warning',
            title: 'Valuation drift',
            summary: '65864 Rappen',
            suggested_action: 'run_valuation',
            payload: { driftRappen: 65864, driftPct: 1.2, lastRunId: 'r1' },
          },
        ],
        counts_by_severity: { critical: 0, warning: 1, info: 0 },
      }),
    });

    // The drift summary is CHF-formatted from the structured payload, not the engine's Rappen prose.
    expect(await screen.findByText(formatMoney(65864, 'CHF'))).toBeInTheDocument();
    // Localized severity on the chip, plus localized type and suggested action (de-CH default).
    const chip = document.querySelector('.status-word[data-kind="warn"]');
    expect(chip?.textContent).toBe(de.inventory.alerts.severity.warning);
    expect(screen.getAllByText(de.inventory.alerts.type.valuation_drift).length).toBeGreaterThan(0);
    expect(screen.getByText(de.inventory.alerts.action.run_valuation)).toBeInTheDocument();

    // None of the raw machine tokens, the English title, nor the raw minor-unit prose may leak.
    expect(screen.queryByText('warning')).not.toBeInTheDocument();
    expect(screen.queryByText('valuation_drift')).not.toBeInTheDocument();
    expect(screen.queryByText('Valuation drift')).not.toBeInTheDocument();
    expect(screen.queryByText('run_valuation')).not.toBeInTheDocument();
    expect(screen.queryByText('65864 Rappen')).not.toBeInTheDocument();
  });

  it('switches to stock position and formats money to CHF at the edge', async () => {
    const user = userEvent.setup();
    renderSurface(baseCanned());
    await screen.findAllByText(de.inventory.alerts.type.low_stock);
    await user.click(screen.getByText(de.inventory.alerts.report.stockPosition));
    expect(await screen.findByText('Widget')).toBeInTheDocument();
    // 40000 Rappen -> 400.00, at the edge, in the row and the totals strip.
    expect(screen.getAllByText('400.00').length).toBeGreaterThan(0);
  });

  it('each report is a list of its own: a figure sorts as a figure, and a column is taken off and laid open in the gear', async () => {
    const user = userEvent.setup();
    const row = (id: string, qty: number) => ({ item_id: id, item_name: `Artikel ${id}`, item_number: `N-${id}`, uom: 'Stk', location_name: 'Lager', qty, extended_value_rappen: qty * 100 });
    renderSurface({ ...baseCanned(), inventory_stock_position: ok({ rows: [row('a', 9), row('b', 100), row('c', 20)], totals: { count: 3, qty: 129, value_rappen: 12900 } }) });
    await screen.findAllByText(de.inventory.alerts.type.low_stock);
    await user.click(screen.getByText(de.inventory.alerts.report.stockPosition));
    await screen.findByText('Artikel a');
    const head = (key: string) => document.querySelector<HTMLElement>(`thead th[data-col-key="${key}"]`);
    const names = () => [...document.querySelectorAll('tbody tr')].map((tr) => tr.querySelector('th')?.textContent);
    await user.click(within(head('qty')!).getByRole('button', { name: new RegExp(`^${de.inventory.alerts.col.qty}`) }));
    expect(names()).toEqual(['Artikel a', 'Artikel c', 'Artikel b']);
    expect(head('uom')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Ansicht/ }));
    await user.click(await screen.findByRole('checkbox', { name: de.inventory.alerts.col.unit }));
    await user.click(screen.getByRole('checkbox', { name: de.inventory.alerts.col.location }));
    expect([head('uom') === null, head('location_name') === null]).toEqual([false, true]);
  });

  it('asks for every position and says so when there are more than the engine answers', async () => {
    const user = userEvent.setup();
    let input: Record<string, unknown> = {};
    renderSurface({
      ...baseCanned(),
      inventory_stock_position: (asked) => {
        input = asked;
        return ok({ rows: [{ item_id: 'it1', item_name: 'Widget', location_name: 'Lager', qty: 1, extended_value_rappen: 100 }], totals: { count: 7000, qty: 1, value_rappen: 100 } });
      },
    });
    await screen.findAllByText(de.inventory.alerts.type.low_stock);
    await user.click(screen.getByText(de.inventory.alerts.report.stockPosition));
    await screen.findByText('Widget');
    expect(input.limit).toBe(5000);
    expect(screen.getByText(/7[’'\u2019]000/, { selector: '.data-table-note, .data-table-note *' })).toBeInTheDocument();
  });

  it('the answer of a report left meanwhile is not shown under the new one, and states read as words', async () => {
    const user = userEvent.setup();
    let late: (r: RestResponse) => void = () => undefined;
    const canned = { ...baseCanned(), inventory_cycle_count_status: ok({ sessions: [{ session_id: 'INV-7', status: 'review', freeze_at: '2037-05-12', uncounted_count: 3, line_count: 9, counted_count: 6, overdue: false }] }) };
    const answer = fakeTransport(canned);
    const slow: Transport = (action, input) => (action === 'inventory_low_stock' ? new Promise((done) => (late = done)) : answer(action, input));
    render(
      <TillClientProvider client={new TillClient(slow)}><I18nProvider><WorkspaceProvider initialId="ws_test"><MemoryRouter><InventoryAlerts /></MemoryRouter></WorkspaceProvider></I18nProvider></TillClientProvider>,
    );
    await user.click(await screen.findByText(de.inventory.alerts.report.lowStock));
    await user.click(screen.getByText(de.inventory.alerts.report.cycleCounts));
    await screen.findByText('INV-7');
    await act(async () => late(ok({ items: [{ item_name: 'Zu spät' }] })));
    expect([screen.queryByText('Zu spät'), screen.getByText('INV-7') !== null]).toEqual([null, true]);
    expect(screen.getByText(de.inventory.alerts.status.review)).toBeInTheDocument();
    expect(screen.getByText('12.05.2037')).toBeInTheDocument();
  });
});
