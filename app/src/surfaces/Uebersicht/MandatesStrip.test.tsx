/**
 * F-13, J2.5: the mandates strip. One screen names every mandate's waiting count; a click switches;
 * fewer than three workspaces render no strip at all (K-03: two mandates read their counts in the rail
 * switcher's menu); the counts are the engine's totals, never a fake zero; and beyond the eager cap
 * the tail reads only on demand.
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspaceId } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { AT_ONCE, EAGER_CAP, MIN_MANDATES, MandatesStrip } from './MandatesStrip';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string): RestResponse => ({ status: 400, body: { ok: false, error } });

function CurrentWorkspace() {
  const id = useWorkspaceId();
  return <output data-testid="current">{id}</output>;
}

function renderStrip(transport: Transport, initialId = 'ws_1', shape = 'strip') {
  const client = new TillClient(transport);
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('overview.mandates', shape);
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={initialId}>
          <PrefsProvider store={store}>
            <MemoryRouter>
              <MandatesStrip />
              <CurrentWorkspace />
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const WS = (n: number) => ({ workspaceId: `ws_${n}`, name: `Mandat ${n}`, baseCurrency: 'CHF', fiscalYearStart: '2026-01-01' });

/** A transport answering the list and per-workspace summaries, recording which summaries were read. */
function transportFor(workspaces: unknown[], totals: Record<string, number | null | 'fail'>) {
  const read: string[] = [];
  const transport: Transport = async (action, input) => {
    if (action === 'list_workspaces') return ok({ workspaces });
    if (action === 'attention_summary') {
      const id = String((input as { workspaceId: string }).workspaceId);
      read.push(id);
      const total = totals[id];
      if (total === 'fail') return reject('store_busy');
      return ok({ visibleQueues: total === null ? 0 : 3, total: total === undefined ? 0 : total, top: [] });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, read };
}

describe('F-13 J2.5: the mandates strip', () => {
  it('renders NOTHING for a single workspace: a solo owner never sees a list of themselves', async () => {
    const { transport } = transportFor([WS(1)], { ws_1: 4 });
    const { container } = renderStrip(transport);
    await waitFor(() => expect(container.querySelector('output')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('.mandates')).toBeNull();
  });

  it('renders NOTHING for two workspaces: the rail switcher carries their counts (K-03)', async () => {
    expect(MIN_MANDATES).toBe(3);
    const { transport, read } = transportFor([WS(1), WS(2)], { ws_1: 0, ws_2: 5 });
    const { container } = renderStrip(transport);
    await waitFor(() => expect(container.querySelector('output')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('.mandates')).toBeNull();
    // No strip, so no count reads either.
    expect(read).toEqual([]);
  });

  it('renders nothing when the list cannot be read (a served stranger, an engine down)', async () => {
    const transport: Transport = async () => reject('permission_denied');
    const { container } = renderStrip(transport);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('.mandates')).toBeNull();
  });

  it('lists every mandate with its waiting count on one screen, the current one marked', async () => {
    const { transport, read } = transportFor([WS(1), WS(2), WS(3)], { ws_1: 2, ws_2: 0, ws_3: null });
    renderStrip(transport);
    const nav = await screen.findByRole('navigation', { name: 'Mandate' });
    await waitFor(() => expect(within(nav).getByText('2 warten')).toBeInTheDocument());
    expect(within(nav).getByText('nichts wartet')).toBeInTheDocument();
    // A denied read (total null) shows the name alone: no zero, no placeholder glyph.
    const third = within(nav).getByRole('button', { name: 'Zu Mandat 3 wechseln' });
    expect(third.textContent).toBe('Mandat 3');
    // The current mandate carries aria-current and is not offered as a switch target.
    const current = within(nav).getByRole('button', { name: 'Mandat 12 warten' });
    expect(current).toHaveAttribute('aria-current', 'true');
    expect(read.sort()).toEqual(['ws_1', 'ws_2', 'ws_3']);
  });

  it('one click switches the workspace to the mandate that needs work', async () => {
    const { transport } = transportFor([WS(1), WS(2), WS(3)], { ws_1: 0, ws_2: 5, ws_3: 0 });
    renderStrip(transport);
    const nav = await screen.findByRole('navigation', { name: 'Mandate' });
    await waitFor(() => expect(within(nav).getByText('5 warten')).toBeInTheDocument());
    await userEvent.click(within(nav).getByRole('button', { name: 'Zu Mandat 2 wechseln' }));
    expect(screen.getByTestId('current')).toHaveTextContent('ws_2');
  });

  it('a failed count is a muted retry on that row, never a zero', async () => {
    const totals: Record<string, number | null | 'fail'> = { ws_1: 1, ws_2: 'fail', ws_3: 0 };
    const { transport } = transportFor([WS(1), WS(2), WS(3)], totals);
    renderStrip(transport);
    const nav = await screen.findByRole('navigation', { name: 'Mandate' });
    await waitFor(() => expect(within(nav).getByText('nicht gelesen')).toBeInTheDocument());
    totals.ws_2 = 3;
    await userEvent.click(within(nav).getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(within(nav).getByText('3 warten')).toBeInTheDocument());
  });

  it('reads the counts of at most EAGER_CAP mandates eagerly; the tail waits behind one disclosure', async () => {
    const many = Array.from({ length: EAGER_CAP + 3 }, (_, i) => WS(i + 1));
    const totals: Record<string, number | null | 'fail'> = {};
    for (const w of many) totals[w.workspaceId] = 1;
    const { transport, read } = transportFor(many, totals);
    renderStrip(transport);
    const nav = await screen.findByRole('navigation', { name: 'Mandate' });
    await waitFor(() => expect(read.length).toBe(EAGER_CAP));
    expect(within(nav).queryByRole('button', { name: 'Zu Mandat 11 wechseln' })).toBeNull();
    await userEvent.click(within(nav).getByRole('button', { name: `Alle ${many.length} Mandate anzeigen` }));
    await waitFor(() => expect(read.length).toBe(many.length));
    expect(within(nav).getByRole('button', { name: 'Zu Mandat 11 wechseln' })).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { transport } = transportFor([WS(1), WS(2), WS(3)], { ws_1: 2, ws_2: 0, ws_3: 1 });
    const { container } = renderStrip(transport);
    await waitFor(() => expect(screen.getByText('2 warten')).toBeInTheDocument());
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('u1 (owner, 23.12.2026): one field for many companies', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => WS(i + 1));
  const rows = () => screen.getAllByRole('option').map((o) => o.textContent);

  it('says how many wait, the busiest first, what waits for nothing last, and one that cannot be read is never a zero', async () => {
    const { transport, read } = transportFor(eleven, { ws_3: 4, ws_7: 120, ws_9: 1, ws_2: 'fail', ws_4: null });
    renderStrip(transport, 'ws_1', 'field');
    const field = await screen.findByRole('button', { name: '3 Mandate warten' });
    expect(read.length).toBe(11);
    await userEvent.click(field);
    expect(rows().slice(0, 4)).toEqual(['Mandat 799+ warten', 'Mandat 34 warten', 'Mandat 91 wartet', 'Mandat 1nichts wartet']);
    expect(rows()).toContain('Mandat 2nicht gelesen');
    expect(rows()).toContain('Mandat 4');
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Mandat 1');
  });

  it('«Kein Mandat wartet» needs every count: one that failed or may not be read is no zero', async () => {
    for (const unknown of ['fail', null] as const) {
      const { transport, read } = transportFor(eleven, { ws_11: unknown });
      const { unmount } = renderStrip(transport, 'ws_1', 'field');
      await waitFor(() => expect(read.length).toBe(11));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(screen.getByRole('button', { name: '11 Mandate' })).toBeInTheDocument();
      expect(screen.queryByText('Kein Mandat wartet')).toBeNull();
      unmount();
    }
  });

  it('never reads more than a few counts at a time, and reads them again on opening', async () => {
    let now = 0;
    let most = 0;
    let all = 0;
    const transport: Transport = async (action) => {
      if (action === 'list_workspaces') return ok({ workspaces: eleven });
      now += 1;
      all += 1;
      most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 2));
      now -= 1;
      return ok({ total: 0 });
    };
    renderStrip(transport, 'ws_1', 'field');
    expect(await screen.findByRole('button', { name: '11 Mandate' })).toBeInTheDocument();
    const field = await screen.findByRole('button', { name: 'Kein Mandat wartet' });
    expect(most).toBe(AT_ONCE);
    expect(all).toBe(11);
    await userEvent.click(field);
    await waitFor(() => expect(all).toBe(22));
  });

  it('a click or Enter changes the company; Escape and a press outside close it, the focus back on the field', async () => {
    const { transport } = transportFor(eleven, { ws_5: 1 });
    renderStrip(transport, 'ws_1', 'field');
    const field = await screen.findByRole('button', { name: '1 Mandat wartet' });
    await userEvent.click(field);
    await userEvent.type(screen.getByRole('combobox', { name: 'Mandat suchen' }), 'dat 11');
    expect(rows()).toEqual(['Mandat 11nichts wartet']);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('option')).toBeNull();
    expect(field).toHaveFocus();
    await userEvent.click(field);
    await userEvent.click(screen.getByTestId('current'));
    expect(screen.queryByRole('option')).toBeNull();
    await userEvent.click(field);
    await userEvent.keyboard('{Enter}');
    expect(screen.getByTestId('current')).toHaveTextContent('ws_5');
  });

  it('shows nothing below three companies and has no axe violations open', async () => {
    const two = transportFor([WS(1), WS(2)], {});
    const first = renderStrip(two.transport, 'ws_1', 'field');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(first.container.querySelector('.mandates')).toBeNull();
    expect(two.read).toEqual([]);
    first.unmount();
    const { transport } = transportFor(eleven, { ws_5: 1 });
    renderStrip(transport, 'ws_1', 'field');
    await userEvent.click(await screen.findByRole('button', { name: '1 Mandat wartet' }));
    expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations();
  });
});
