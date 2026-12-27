/**
 * A22's surface suite. Every payload below is the exact shape the engine's `ok(...)` sends (read off
 * `src/core/fx/rates.ts` and `src/core/fx/revaluation.ts`): the rates list, the revaluation read
 * model, and the post result. The assertions read VALUES off the screen (the franc figure, the
 * closing rate, the reversal date, the actual German sentence a refusal shows), not just that a cell
 * rendered, because a test that asserts "a money figure rendered" passes over the wrong money.
 *
 * The default render lands on the ALLOW_ALL capabilities (no provider), which is the pre-A24
 * behaviour: both writes enabled. The permission-denied case injects a `can: () => false` context to
 * prove the padlock, exactly as the surface will behave once A24 seats a read-only role.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { watchReads, neverSettles } from '../../test-transport';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { Fx } from './Fx';
import de from './messages.de-CH.json';

type Body = RestResponse['body'];
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });

const profileOf = (baseCurrency: string) => at({ ok: true, profile: { baseCurrency } });
const PROFILE = profileOf('CHF');

const RATES = at({
  ok: true,
  rates: [
    {
      id: 'rate_1',
      baseCurrency: 'EUR',
      quoteCurrency: 'CHF',
      rate: '0.9520',
      asOf: '2026-06-30',
      source: 'manual',
      method: null,
      provenance: null,
    },
  ],
});

function routes(overrides: Record<string, RestResponse> = {}): Record<string, RestResponse> {
  return {
    list_exchange_rates: RATES,
    get_company_profile: PROFILE,
    record_exchange_rate: at({ ok: true, rateId: 'rate_2', rate: '0.9400', asOf: '2026-07-31', source: 'manual', method: null, created: true }),
    ...overrides,
  };
}

function transportFor(table: Record<string, RestResponse>): Transport {
  return async (action) => table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
}

const DENY_POST: Capabilities = {
  whoami: null,
  can: (cap: string) => cap !== 'post',
  refresh: () => undefined,
};

function renderSurface(
  transport: Transport,
  opts: { workspaceId?: string | null; capabilities?: Capabilities; path?: string } = {},
) {
  const { workspaceId = 'ws_1', capabilities, path = '/wechselkurse' } = opts;
  const tree = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter initialEntries={[path]}>
            <Fx />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  return render(
    capabilities === undefined ? tree : <CapabilitiesContext.Provider value={capabilities}>{tree}</CapabilitiesContext.Provider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Fx surface: the loading state', () => {
  it('shows a skeleton that traces the table while the rate read is in flight', async () => {
    // watchReads proves the rate read really went in flight before we claim the skeleton is a load
    // in progress, not the default-true skeleton every surface shows at its first commit
    // (loading-state-convention.test.ts).
    const transport = watchReads(neverSettles);
    const { container } = renderSurface(transport);
    await transport.started('list_exchange_rates');
    const skeleton = container.querySelector('[aria-busy="true"]');
    expect(skeleton).toBeInTheDocument();
    expect(skeleton).toHaveAttribute('role', 'status');
  });
});

describe('Fx surface: the rate register', () => {
  it('renders the recorded rate with its pair, value and date', async () => {
    renderSurface(transportFor(routes()));
    const cell = await screen.findByText('0.9520');
    expect(cell).toBeInTheDocument();
    expect(screen.getByText('EUR')).toBeInTheDocument();
    expect(screen.getByText(/30\.06\.2026/)).toBeInTheDocument();
  });

  it('names the currency the book is kept in, read from the profile', async () => {
    const eurBook = routes({
      get_company_profile: profileOf('EUR'),
      list_exchange_rates: at({
        ok: true,
        rates: [{ id: 'rate_9', baseCurrency: 'USD', quoteCurrency: 'EUR', rate: '0.8800', asOf: '2026-06-30', source: 'manual', method: null, provenance: null }],
      }),
    });
    const { container } = renderSurface(transportFor(eurBook));
    await screen.findByText('0.8800');
    await waitFor(() => expect(container.querySelector('.fx-addrate-hint')).toHaveTextContent('EUR'));
    expect(container.querySelector('.fx-addrate-hint')).not.toHaveTextContent('CHF');
  });

  it('names the first action when there is no rate yet', async () => {
    renderSurface(transportFor(routes({ list_exchange_rates: at({ ok: true, rates: [] }) })));
    expect(await screen.findByText('Noch keine Wechselkurse')).toBeInTheDocument();
  });

  it('adds a rate through record_exchange_rate and reloads the list', async () => {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const table = routes();
    const transport: Transport = async (action, input) => {
      calls.push({ action, input });
      return table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderSurface(transport);
    await screen.findByText('0.9520');

    await userEvent.type(screen.getByLabelText('Währung', { selector: 'input' }), 'usd');
    await userEvent.type(screen.getByLabelText('Kurs', { selector: 'input' }), '0.8600');
    await userEvent.click(screen.getByRole('button', { name: 'Kurs erfassen' }));

    await waitFor(() => {
      const record = calls.find((c) => c.action === 'record_exchange_rate');
      expect(record).toBeDefined();
      // The currency is upcased to the ISO code the engine expects, and an idempotency key travels.
      expect(record?.input.baseCurrency).toBe('USD');
      expect(record?.input.rate).toBe('0.8600');
      expect(typeof record?.input.idempotencyKey).toBe('string');
    });
  });
});

describe('Fx surface: a rate far from the last one (SA-S5)', () => {
  const type = async (recorded: Record<string, unknown>) => {
    renderSurface(transportFor(routes({ record_exchange_rate: at({ ok: true, rateId: 'rate_2', rate: '9.32', ...recorded }) })));
    await screen.findByText('0.9520');
    await userEvent.type(screen.getByLabelText('Währung', { selector: 'input' }), 'EUR');
    await userEvent.type(screen.getByLabelText('Kurs', { selector: 'input' }), '9.32');
    await userEvent.click(screen.getByRole('button', { name: 'Kurs erfassen' }));
  };

  it('says it with both rates and the day', async () => {
    await type({ warnings: [{ code: 'rate_far_from_last', baseCurrency: 'EUR', rate: '9.32', lastRate: '0.932', lastAsOf: '2026-12-11', percent: 10 }] });
    expect(await screen.findByText('Kurs 9.32 für EUR ist gespeichert, liegt aber weit weg vom letzten: 0.932 am 11.12.2026.')).toHaveAttribute('role', 'status');
  });

  it('says nothing about any other rate', async () => {
    await type({});
    await waitFor(() => expect(screen.getByLabelText('Kurs', { selector: 'input' })).toHaveValue(''));
    expect(screen.queryByText(/weit weg/)).toBeNull();
  });
});

describe('Fx surface: the A24 padlock', () => {
  it('replaces the add-rate form with the locked note when the actor lacks post', async () => {
    renderSurface(transportFor(routes()), { capabilities: DENY_POST });
    await screen.findByText('0.9520');
    // The add-rate form is replaced by the locked note.
    expect(screen.queryByRole('button', { name: 'Kurs erfassen' })).toBeNull();
    expect(screen.getByText('Zum Erfassen eines Kurses braucht es die Buchhalter-Rolle.')).toBeInTheDocument();
  });
});

describe('Fx surface: accessibility', () => {
  it('has no axe violations once the rate register has rendered', async () => {
    const { container } = renderSurface(transportFor(routes()));
    await screen.findByText('0.9520');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('Fx surface: a half-typed rate (D315)', () => {
  it('survives a change of page and is gone once saved', async () => {
    // Let the two reads of a fresh page, and the re-read after a save, answer.
    const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const currency = () => screen.getByLabelText('Währung', { selector: 'input' });
    const rate = () => screen.getByLabelText('Kurs', { selector: 'input' });
    let page = renderSurface(transportFor(routes()));
    await settle();
    await userEvent.type(currency(), 'usd');
    await userEvent.type(rate(), '0.8600');
    page.unmount();
    // The hint's link names another currency: the begun rate stays with its own.
    page = renderSurface(transportFor(routes()), { path: '/wechselkurse?currency=EUR' });
    await settle();
    expect(currency()).toHaveValue('USD');
    expect(rate()).toHaveValue('0.8600');
    await userEvent.click(screen.getByRole('button', { name: 'Kurs erfassen' }));
    await waitFor(() => expect(rate()).toHaveValue(''));
    await settle();
    page.unmount();
    renderSurface(transportFor(routes()));
    await settle();
    expect(currency()).toHaveValue('');
    expect(rate()).toHaveValue('');
  });

  it('the link names the currency of an empty line; after the save the line is empty and keeps its day', async () => {
    const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const currency = () => screen.getByLabelText('Währung', { selector: 'input' });
    const rate = () => screen.getByLabelText('Kurs', { selector: 'input' });
    const page = renderSurface(transportFor(routes()), { path: '/wechselkurse?currency=EUR' });
    await settle();
    expect(currency()).toHaveValue('EUR');
    page.unmount();
    // The link alone is nobody's entry.
    const plain = renderSurface(transportFor(routes()));
    await settle();
    expect(currency()).toHaveValue('');
    plain.unmount();
    renderSurface(transportFor(routes()), { path: '/wechselkurse?currency=EUR' });
    await settle();
    await userEvent.type(rate(), '0.9400');
    await userEvent.click(screen.getByRole('button', { name: 'Kurs erfassen' }));
    await waitFor(() => expect(rate()).toHaveValue(''));
    await settle();
    expect(currency()).toHaveValue('');
  });
});

describe('the rate register on the shared list', () => {
  it('sorts by the rate as a figure', async () => {
    const user = userEvent.setup();
    const rate = (id: string, value: string, asOf: string) => ({ id, baseCurrency: 'EUR', quoteCurrency: 'CHF', rate: value, asOf, source: 'manual', method: null, provenance: null });
    renderSurface(transportFor(routes({ list_exchange_rates: at({ ok: true, rates: [rate('r1', '10.5000', '2026-06-30'), rate('r2', '9.4000', '2026-05-31')] }) })));
    await screen.findByText('10.5000');
    const dates = () => screen.getAllByRole('rowheader').map((th) => th.closest('tr')?.textContent ?? '');
    expect(dates()[0]).toContain('10.5000');
    await user.click(within(screen.getByRole('table')).getByRole('button', { name: new RegExp(`^${de.fx.rate}`) }));
    expect(dates()[0]).toContain('9.4000');
  });
});
