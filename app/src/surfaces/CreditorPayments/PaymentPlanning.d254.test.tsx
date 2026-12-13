/**
 * D254 item 8: a payment plan names the receipts it cannot place on its accounts (`account_unknown`), their count and
 * sum, and says whether it counted them (`liquidity.plan_unknown_receipts`: `exclude` by default, `include`). The
 * proposal shows it beside its figures, and the `floor_breached_by_schedule` refusal names the receipts it did not
 * rely on (the critic's probe: 21'620 of unknown account). Every figure is the (mocked) engine's.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { PaymentPlanning } from './PaymentPlanning';
import { unknownReceiptsOf } from './planning-model';

const FORECAST = {
  asOf: '2026-07-16',
  horizonEnd: '2026-10-13',
  currency: 'CHF',
  openingBalanceMinor: 1_000_000,
  days: [
    { date: '2026-07-16', inMinor: 0, outMinor: 0, balanceMinor: 1_000_000 },
    { date: '2026-08-05', inMinor: 2_162_000, outMinor: 0, balanceMinor: 3_162_000 },
  ],
  flows: [],
  lowest: { date: '2026-07-16', balanceMinor: 1_000_000 },
  lowestWithPlan: null,
  excluded: [],
  assumptions: {
    noHistory: { count: 1, amountMinor: 2_162_000 },
    pooledHistory: { count: 0, amountMinor: 0 },
    openingSource: 'ledger',
    accountCount: 1,
    vatPartial: { count: 0, amountMinor: 0 },
    lastPossibleDay: true,
  },
};

const UNKNOWN = { count: 1, sumMinor: 2_162_000, receipts: [{ date: '2026-08-05', amountMinor: 2_162_000, kind: 'receivable', ref: 'doc_1', label: 'Beispiel Kunde AG' }] };
const TWO = {
  count: 2,
  sumMinor: 2_262_000,
  receipts: [
    { date: '2026-08-05', amountMinor: 2_162_000, kind: 'receivable', ref: 'doc_1', label: 'Beispiel Kunde AG' },
    { date: '2026-08-20', amountMinor: 100_000, kind: 'planned', ref: 'pf_1', label: null },
  ],
};

const PLAN = {
  id: 'pplan_1',
  status: 'proposed',
  asOf: '2026-07-16',
  horizonEnd: '2026-10-13',
  currency: 'CHF',
  floorMinor: 0,
  objectiveMinor: 0,
  skontoCapturedMinor: 0,
  lateInterestMinor: 0,
  optimality: 'proven',
  upperBoundMinor: 0,
  gapMinor: 0,
  minBalanceMinor: 1_662_000,
  minBalanceDate: '2026-08-12',
  floorBreachedByBase: null,
  draft: null,
  lines: [],
};

const BANK = { id: 'ba_1', currency: 'CHF', name: 'Zahlkonto', iban: 'CH93 0076 2011 6238 5295 7', receiveOnly: false, archived: false };

const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });

function transportFor(propose: RestResponse): Transport {
  return async (action) => {
    if (action === 'liquidity_plan_propose') return propose;
    if (action === 'liquidity_forecast') return ok(FORECAST);
    if (action === 'list_bank_accounts') return ok({ bankAccounts: [BANK] });
    if (action === 'liquidity_skonto_list') return ok({ terms: [], total: 0 });
    if (action === 'liquidity_flow_list') return ok({ flows: [], total: 0 });
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'viewer', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function renderWith(transport: Transport) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps([CAP.pay, CAP.manageMasterData, CAP.manageSettings])}>
              <PaymentPlanning />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

async function propose() {
  const user = userEvent.setup();
  await screen.findByRole('img');
  await user.type(screen.getByLabelText(/Mindestbestand/), '0');
  await user.click(screen.getByRole('button', { name: 'Vorschlag berechnen' }));
}

beforeEach(() => {
  installMemoryStorage();
});

describe('PaymentPlanning: receipts of unknown account (D254 item 8)', () => {
  it('the refusal names the 21\'620 it did not rely on (exclude, the default)', async () => {
    renderWith(
      transportFor({
        status: 422,
        body: {
          ok: false,
          error: 'floor_breached_by_schedule',
          date: '2026-08-12',
          currency: 'CHF',
          balanceMinor: -500_000,
          shortfallMinor: 500_000,
          suggestedFloorMinor: null,
          overdraws: true,
          noLateSearch: 'proven',
          scheduleAloneOverdraws: null,
          unknownReceipts: { ...UNKNOWN, counted: false },
        },
      }),
    );
    await propose();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/^1 Eingang ohne bekanntes Konto \(CHF 21.?620\.00\) ist nicht eingerechnet\.$/)).toBeTruthy();
  });

  it('a plan under include says it counted them', async () => {
    renderWith(transportFor(ok({ planId: 'pplan_1', replayed: false, plan: { ...PLAN, unknownReceipts: { ...UNKNOWN, counted: true } } })));
    await propose();
    await screen.findByRole('heading', { name: 'Zahlungsvorschlag' });
    expect(screen.getByText(/^1 Eingang ohne bekanntes Konto \(CHF 21.?620\.00\) ist eingerechnet\.$/)).toBeTruthy();
  });

  it('a plan with none says nothing, and a plan from before D254 (no field) says nothing either', async () => {
    const { unmount } = renderWith(transportFor(ok({ planId: 'pplan_1', replayed: false, plan: { ...PLAN, unknownReceipts: { count: 0, sumMinor: 0, counted: false, receipts: [] } } })));
    await propose();
    await screen.findByRole('heading', { name: 'Zahlungsvorschlag' });
    expect(screen.queryByText(/ohne bekanntes Konto/)).toBeNull();
    unmount();
    renderWith(transportFor(ok({ planId: 'pplan_1', replayed: false, plan: PLAN })));
    await propose();
    await screen.findByRole('heading', { name: 'Zahlungsvorschlag' });
    expect(screen.queryByText(/ohne bekanntes Konto/)).toBeNull();
  });

  it('the parser takes the engine shape and nothing else', () => {
    expect(unknownReceiptsOf({ count: 1, sumMinor: 5, counted: true, receipts: [] })).toEqual({ count: 1, sumMinor: 5, counted: true, receipts: [] });
    expect(unknownReceiptsOf({ count: 1, sumMinor: 5, counted: true })).toEqual({ count: 1, sumMinor: 5, counted: true, receipts: [] });
    expect(
      unknownReceiptsOf({ count: 2, sumMinor: 5, counted: false, receipts: [{ date: '2026-08-05', amountMinor: 5, kind: 'receivable', ref: 'doc_1', label: 'X' }, { date: 5 }] }),
    ).toEqual({ count: 2, sumMinor: 5, counted: false, receipts: [{ date: '2026-08-05', amountMinor: 5, kind: 'receivable', ref: 'doc_1', label: 'X' }] });
    expect(unknownReceiptsOf(undefined)).toBeNull();
    expect(unknownReceiptsOf({ count: '1', sumMinor: 5, counted: true })).toBeNull();
  });

  it('two receipts take the plural, and each is listed: its kind as an icon, what it is on hover, its day and amount', async () => {
    renderWith(transportFor(ok({ planId: 'pplan_1', replayed: false, plan: { ...PLAN, unknownReceipts: { ...TWO, counted: false } } })));
    await propose();
    await screen.findByRole('heading', { name: 'Zahlungsvorschlag' });
    expect(screen.getByText(/^2 Eingänge ohne bekanntes Konto \(CHF 22.?620\.00\) sind nicht eingerechnet\.$/)).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Eingänge ohne bekanntes Konto' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    // The icon carries the words (no caption on the page): the kind, and what it is where the engine names it.
    const first = within(rows[0] as HTMLElement).getByRole('img', { name: 'Kundenrechnungen: Beispiel Kunde AG' });
    expect(within(rows[0] as HTMLElement).getByText('05.08.2026')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText(/CHF 21.?620\.00/)).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByRole('img', { name: 'geplante Zahlungen' })).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText(/CHF 1.?000\.00/)).toBeTruthy();
    expect(screen.queryByText('Kundenrechnungen: Beispiel Kunde AG', { selector: 'li > span:not([role])' })).toBeNull();
    // Hover (and focus) shows the words as the shared tooltip, tied to the icon.
    await userEvent.setup().hover(first);
    expect(first).toHaveAccessibleDescription('Kundenrechnungen: Beispiel Kunde AG');
  });

  it('the refusal lists the receipts it did not rely on', async () => {
    renderWith(
      transportFor({
        status: 422,
        body: {
          ok: false,
          error: 'floor_breached_by_schedule',
          date: '2026-08-12',
          currency: 'CHF',
          balanceMinor: -500_000,
          shortfallMinor: 500_000,
          suggestedFloorMinor: null,
          overdraws: true,
          noLateSearch: 'proven',
          scheduleAloneOverdraws: null,
          unknownReceipts: { ...TWO, counted: false },
        },
      }),
    );
    await propose();
    const alert = await screen.findByRole('alert');
    expect(within(within(alert).getByRole('list', { name: 'Eingänge ohne bekanntes Konto' })).getAllByRole('listitem')).toHaveLength(2);
  });
});
