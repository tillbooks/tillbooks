/**
 * «Alle Konten» on the planning page: the figure «Tiefpunkt» opens the same question it asks itself, and a payment is
 * still only ever proposed for one account.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import { CapabilitiesContext, CAP } from '../../lib/capabilities';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { forecastHref } from '../../lib/addresses';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { PaymentPlanning } from './PaymentPlanning';

const account = (id: string, name: string, currency: string) => ({ id, name, currency, iban: 'CH93 0076 2011 6238 5295 7', receiveOnly: false, archived: false });
const DAYS = [{ date: '2026-07-16', balanceMinor: 895_000 }, { date: '2026-07-31', balanceMinor: 876_000 }];
const AT_HAND = { accounts: [{ names: ['Geschäftskonto'], currency: 'CHF', foreign: false }, { names: ['Eurokonto'], currency: 'EUR', foreign: true }], leftOut: [{ names: ['Dollarkonto'] }] };

const PLAN = { id: 'pplan_1', status: 'proposed', asOf: '2026-07-16', horizonEnd: '2026-08-15', currency: 'CHF', floorMinor: 0, objectiveMinor: 0, skontoCapturedMinor: 0, lateInterestMinor: 0, optimality: 'proven', upperBoundMinor: 0, gapMinor: 0, minBalanceMinor: 700_000, minBalanceDate: '2026-07-31', floorBreachedByBase: null, draft: null, lines: [{ vendorBillId: 'vb_1', vendorId: 'c_1', vendorName: 'Papeterie Rheinblick GmbH', vendorReference: 'RE-1', action: 'pay', option: 'on_time', payDate: '2026-07-30', arrivalDate: '2026-07-31', openMinor: 10_000, cashMinor: 10_000, skontoMinor: 0, interestMinor: 0, daysLate: 0, reason: 'on_time_latest', detail: { dueDate: '2026-07-31' }, batchId: null }] };
const FLOW = { id: 'flow_1', label: 'Miete', direction: 'out', amountMinor: 1_000, currency: 'CHF', firstDate: '2026-07-20', recurrence: 'monthly', endDate: null, bankAccountId: 'ba_1' };
const BREACH = { status: 422, body: { ok: false, error: 'floor_breached_by_schedule', date: '2026-07-31', shortfallMinor: 12_345, suggestedFloorMinor: 77_700 } } as RestResponse;

let asked: { action: string; input: Record<string, unknown> }[] = [];
/** The answers a test holds back, in the order they were asked for, and those it gives instead. */
let held: Record<string, (() => void)[]> = {};
let instead: Record<string, (input: Record<string, unknown>) => RestResponse | undefined> = {};
const release = async (action: string) => {
  const waiting = held[action] ?? [];
  held[action] = [];
  await act(async () => {
    for (const go of waiting) go();
    await new Promise((done) => setTimeout(done, 0));
  });
};
const transport: Transport = async (action, input) => {
  asked.push({ action, input: input as Record<string, unknown> });
  if (held[action] !== undefined) await new Promise<void>((go) => held[action]!.push(go));
  const other = instead[action]?.(input as Record<string, unknown>);
  if (other !== undefined) return other;
  const pooled = (input as Record<string, unknown>).scope === 'money_at_hand';
  const answers: Record<string, object> = {
    list_bank_accounts: { bankAccounts: [account('ba_1', 'Geschäftskonto', 'CHF'), account('ba_2', 'Eurokonto', 'EUR')] },
    liquidity_forecast: { asOf: '2026-07-16', horizonEnd: '2026-08-15', currency: 'CHF', openingBalanceMinor: 895_000, days: DAYS, flows: [], lowest: { date: '2026-07-31', balanceMinor: pooled ? 876_000 : 800_000 }, lowestWithPlan: null, excluded: [], assumptions: {}, ...(pooled ? { moneyAtHand: AT_HAND } : {}) },
    liquidity_skonto_list: { terms: [] },
    liquidity_flow_list: { flows: [FLOW] },
    liquidity_flow_set: { flowId: 'flow_1' },
    liquidity_plan_propose: { plan: PLAN },
    liquidity_plan_draft_batches: { plan: { ...PLAN, status: 'drafted', draft: { batches: [], notDrafted: [] } } },
  };
  return action in answers ? { status: 200, body: { ok: true, ...answers[action] } } : { status: 404, body: { ok: false, error: 'unknown_action' } };
};
const forecasts = () => asked.filter((a) => a.action === 'liquidity_forecast').map((a) => a.input);

function open(route: string, start?: string, prefs?: PrefsStore) {
  const router = createMemoryRouter([{ path: '/creditor-payments', element: <PaymentPlanning /> }], { initialEntries: [route] });
  const store = prefs ?? new PrefsStore(null, null, { useCache: false });
  if (start !== undefined) store.seed('payments.planning_start_account', start);
  const held = [CAP.pay, CAP.manageMasterData, CAP.manageSettings] as string[];
  render(
    <I18nProvider>
      <WorkspaceProvider initialId="ws_test">
        <TillClientProvider client={new TillClient(transport)}>
          <PrefsProvider store={store}>
            <CapabilitiesContext.Provider value={{ whoami: null, can: (c: string) => held.includes(c), refresh: () => undefined } as never}>
              <RouterProvider router={router} />
            </CapabilitiesContext.Provider>
          </PrefsProvider>
        </TillClientProvider>
      </WorkspaceProvider>
    </I18nProvider>,
  );
  return router;
}
const picker = () => screen.findByRole('combobox', { name: 'Konto' });

beforeEach(() => {
  installMemoryStorage();
  asked = [];
  held = {};
  instead = {};
});

describe('the planning page over all accounts', () => {
  it('opened from «Tiefpunkt» it asks the same question as the figure, and names the accounts in it', async () => {
    open(forecastHref(30));
    expect(await picker()).toHaveTextContent('Alle Konten');
    expect(forecasts()).toEqual([{ workspaceId: 'ws_test', horizonDays: 30, scope: 'money_at_hand' }]);
    expect((await screen.findAllByText(/8.760\.00/)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: 'Annahmen' }));
    expect(screen.getByText(/Kontostand von Geschäftskonto, Eurokonto \(EUR zum Buchwert\)/)).toBeInTheDocument();
    expect(screen.getByText(/Ohne Dollarkonto/)).toBeInTheDocument();
  });

  it('proposes nothing for all accounts and says why; one account is asked about alone', async () => {
    const router = open(forecastHref(30));
    const propose = await screen.findByRole('button', { name: 'Vorschlag berechnen' });
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(propose);
    expect(asked.some((a) => a.action === 'liquidity_plan_propose')).toBe(false);
    expect(screen.queryByLabelText(/Mindestbestand/)).toBeNull();
    await userEvent.click(await picker());
    await userEvent.click(await screen.findByRole('option', { name: 'Eurokonto' }));
    await waitFor(() => expect(forecasts().at(-1)).toEqual({ workspaceId: 'ws_test', horizonDays: 30, bankAccountIds: ['ba_2'], currency: 'EUR' }));
    expect(router.state.location.search).toContain('account=ba_2');
    const floor = await screen.findByLabelText(/Mindestbestand/);
    // Without a floor the act is closed the same way, with its own reason.
    await userEvent.hover(screen.getByRole('button', { name: 'Vorschlag berechnen' }));
    expect(await screen.findByText('Gib den Mindestbestand als Betrag ein.')).toBeInTheDocument();
    await userEvent.type(floor, '0');
    expect(screen.getByRole('button', { name: 'Vorschlag berechnen' })).not.toHaveAttribute('aria-disabled');
  });

  it.each([[undefined, 'Geschäftskonto'], ['first_account', 'Geschäftskonto'], ['all_accounts', 'Alle Konten']])('without an account in the address it starts as the setting says (%s)', async (start, name) => {
    open('/creditor-payments?view=plan', start);
    expect(await picker()).toHaveTextContent(name);
    expect(forecasts()).toHaveLength(1);
  });

  it('an account that is gone falls back to the first one', async () => {
    open('/creditor-payments?view=plan&account=ba_old');
    expect(await picker()).toHaveTextContent('Geschäftskonto');
  });

  const act_ = () => screen.getByRole('button', { name: 'Vorschlag berechnen' });
  const choose = async (name: string) => {
    await userEvent.click(await picker());
    await userEvent.click(await screen.findByRole('option', { name }));
  };
  const onOne = async () => {
    const router = open('/creditor-payments?view=plan&days=30&account=ba_1');
    await userEvent.type(await screen.findByLabelText(/Mindestbestand/), '0');
    return router;
  };

  it('closes the act with the choice itself, before anything is read again, also with a floor typed', async () => {
    await onOne();
    held.liquidity_forecast = [];
    held.list_bank_accounts = [];
    await choose('Alle Konten');
    expect(await picker()).toHaveTextContent('Alle Konten');
    expect(act_()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(act_());
    expect(asked.some((a) => a.action === 'liquidity_plan_propose')).toBe(false);
  });

  it('a proposal that arrives after the account was changed is dropped, and the page stays where the person is', async () => {
    const router = await onOne();
    held.liquidity_plan_propose = [];
    await userEvent.click(act_());
    await choose('Alle Konten');
    await waitFor(() => expect(forecasts().at(-1)).toHaveProperty('scope', 'money_at_hand'));
    const before = forecasts().length;
    await release('liquidity_plan_propose');
    expect(await picker()).toHaveTextContent('Alle Konten');
    expect(router.state.location.search).toContain('account=all');
    expect(screen.queryByRole('heading', { name: 'Zahlungsvorschlag' })).toBeNull();
    expect(forecasts()).toHaveLength(before);
    // Back on the first account the act is open again, not still on its way.
    await choose('Geschäftskonto');
    expect(act_()).toBeEnabled();
  });

  it('nor does it take away the proposal the other account has got meanwhile', async () => {
    await onOne();
    held.liquidity_plan_propose = [];
    await userEvent.click(act_());
    const [late] = held.liquidity_plan_propose;
    delete held.liquidity_plan_propose;
    await choose('Eurokonto');
    await userEvent.type(await screen.findByLabelText(/Mindestbestand/), '0');
    await userEvent.click(act_());
    expect(await screen.findByRole('heading', { name: 'Zahlungsvorschlag' })).toBeInTheDocument();
    await act(async () => {
      late!();
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(screen.getByRole('heading', { name: 'Zahlungsvorschlag' })).toBeInTheDocument();
    expect(screen.getByText(/belasten Eurokonto/)).toBeInTheDocument();
  });

  it('a planned flow that ends while the account changes is counted out of what is on screen now', async () => {
    await onOne();
    held.liquidity_flow_set = [];
    await userEvent.click(await screen.findByRole('button', { name: /Miete/ }));
    await choose('Alle Konten');
    await waitFor(() => expect(forecasts().at(-1)).toHaveProperty('scope', 'money_at_hand'));
    const before = forecasts().length;
    await release('liquidity_flow_set');
    await waitFor(() => expect(forecasts()).toHaveLength(before + 1));
    expect(forecasts().at(-1)).toEqual({ workspaceId: 'ws_test', horizonDays: 30, scope: 'money_at_hand' });
    expect(await picker()).toHaveTextContent('Alle Konten');
  });

  it('a proposal and its runs stand only with the account they were made for, and are gone after a change and back', async () => {
    await onOne();
    await userEvent.click(act_());
    held.liquidity_plan_draft_batches = [];
    await userEvent.click(await screen.findByRole('button', { name: 'Zahlungsläufe entwerfen' }));
    await choose('Eurokonto');
    expect(screen.queryByRole('heading', { name: 'Zahlungsvorschlag' })).toBeNull();
    await release('liquidity_plan_draft_batches');
    expect(screen.queryByRole('heading', { name: 'Zahlungsvorschlag' })).toBeNull();
    await choose('Geschäftskonto');
    expect(screen.queryByRole('heading', { name: 'Zahlungsvorschlag' })).toBeNull();
    expect(asked.filter((a) => a.action === 'liquidity_plan_draft_batches').map((a) => a.input.bankAccountId)).toEqual(['ba_1']);
  });

  it('a floor that was too high for one account is not said about another one', async () => {
    await onOne();
    instead.liquidity_plan_propose = () => BREACH;
    await userEvent.click(act_());
    expect(await screen.findByRole('alert')).toHaveTextContent('123.45');
    await choose('Alle Konten');
    expect(screen.queryByRole('alert')).toBeNull();
    await choose('Geschäftskonto');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an older forecast never lies over a newer one of the same question', async () => {
    await onOne();
    await screen.findAllByText(/8.000\.00/);
    held.liquidity_forecast = [];
    await userEvent.click(await screen.findByRole('button', { name: /Miete/ }));
    await waitFor(() => expect(held.liquidity_forecast).toHaveLength(1));
    const [older] = held.liquidity_forecast;
    delete held.liquidity_forecast;
    instead.liquidity_forecast = () => ({ status: 200, body: { ok: true, asOf: '2026-07-16', horizonEnd: '2026-08-15', currency: 'CHF', openingBalanceMinor: 1, days: DAYS, flows: [], lowest: { date: '2026-07-31', balanceMinor: 700_000 }, lowestWithPlan: null, excluded: [], assumptions: {} } });
    await userEvent.click(act_());
    await screen.findAllByText(/Tiefster Stand.*7.000\.00/);
    instead = {};
    await act(async () => {
      older!();
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(screen.getAllByText(/Tiefster Stand.*7.000\.00/).length).toBeGreaterThan(0);
  });

  it('no account that counts: the choice stays on the page', async () => {
    instead.liquidity_forecast = (input) => (input.scope === 'money_at_hand' ? { status: 422, body: { ok: false, error: 'needs_bank_account' } } : undefined);
    open(forecastHref(30));
    expect(await screen.findByText('Kein Bankkonto in dieser Währung.')).toBeInTheDocument();
    await choose('Eurokonto');
    expect(screen.queryByText('Kein Bankkonto in dieser Währung.')).toBeNull();
  });

  it('accounts that cannot be read are said, nothing is asked about another one, and trying again finds the chosen one', async () => {
    instead.list_bank_accounts = () => ({ status: 500, body: { ok: false, error: 'transport_error' } }) as RestResponse;
    open('/creditor-payments?view=plan&days=30&account=ba_2');
    const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
    expect(forecasts()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Vorschlag berechnen' })).toBeNull();
    instead = {};
    await userEvent.click(again);
    expect(await picker()).toHaveTextContent('Eurokonto');
    expect(forecasts()).toHaveLength(1);
    expect(forecasts()[0]).toHaveProperty('bankAccountIds', ['ba_2']);
  });

  it('all accounts are counted without the list, and that it is missing is said', async () => {
    instead.list_bank_accounts = () => ({ status: 500, body: { ok: false, error: 'transport_error' } }) as RestResponse;
    open(forecastHref(30));
    await screen.findAllByText(/8.760\.00/);
    expect(await picker()).toHaveTextContent('Alle Konten');
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('a floor typed in francs is not one in euros, and stands again with the francs', async () => {
    await onOne();
    await choose('Eurokonto');
    expect(await screen.findByLabelText(/Mindestbestand/)).toHaveValue('');
    await choose('Alle Konten');
    await choose('Geschäftskonto');
    expect(screen.getByLabelText(/Mindestbestand/)).toHaveValue('0');
  });

  it('waits for the setting before it asks', async () => {
    held.prefs_list = [];
    const store = new PrefsStore(new TillClient(transport), 'ws_test', { useCache: false });
    instead.prefs_list = () => ({ status: 200, body: { ok: true, prefs: [{ key: 'payments.planning_start_account', value: 'all_accounts', isDefault: false }] } });
    open('/creditor-payments?view=plan', undefined, store);
    act(() => void store.load());
    await waitFor(() => expect(asked.some((a) => a.action === 'list_bank_accounts')).toBe(true));
    await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
    expect(forecasts()).toEqual([]);
    await release('prefs_list');
    expect(await picker()).toHaveTextContent('Alle Konten');
    expect(forecasts()).toHaveLength(1);
  });

  it('a planned flow opened over all accounts names no account by itself', async () => {
    open(forecastHref(30));
    await screen.findAllByText(/8.760\.00/);
    await userEvent.click(screen.getByRole('button', { name: 'Geplante Zahlung erfassen' }));
    expect(within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Konto' })).toHaveTextContent('Kein bestimmtes Konto');
  });
});
