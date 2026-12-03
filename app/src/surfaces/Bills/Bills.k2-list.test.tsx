/**
 * Area 07, the Kreditoren list rows (K2): kr-list-search, kr-list-sort, kr-list-aging, kr-list-views
 * and kr-list-gate, each asserted on the VALUES the surface sends and renders.
 *
 * The list payload is the live-engine recording beside this file (`list-vendor-bills.fixture.json`,
 * pinned value for value by `test/purchase/studio-bills-fixture.test.mjs`), so the aging figures below
 * are the engine's own `agingTotals`, formatted, never sums made here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import Bills from './index';
import { billRowRef, findBillRow, findBillRows, getBillRows, openBillRow } from './testKit';

import listFixture from './list-vendor-bills.fixture.json';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function recorder(canned: Record<string, Handler>): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
  return { transport, calls };
}

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: {
      actor: 'studio',
      provisioned: true,
      isMember: true,
      memberId: 'm1',
      userId: 'u1',
      role: 'viewer',
      capabilities: [...held],
    },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function renderBills(canned: Record<string, Handler>, opts: { route?: string; held?: readonly string[] } = {}) {
  const { transport, calls } = recorder(canned);
  const tree = (
    <MemoryRouter initialEntries={[opts.route ?? '/bills']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <Bills />
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>
  );
  render(opts.held === undefined ? tree : <CapabilitiesContext.Provider value={caps(opts.held)}>{tree}</CapabilitiesContext.Provider>);
  return calls;
}

const listCalls = (calls: Call[]) => calls.filter((c) => c.action === 'list_vendor_bills').map((c) => c.input);
const lastList = (calls: Call[]) => listCalls(calls).at(-1) ?? {};

const BASE: Record<string, Handler> = {
  list_vendor_bills: ok(listFixture),
  list_saved_views: ok({ savedViews: [] }),
};

describe('kr-list-search: the search is the engine’s, over every bill (US-A17.10, Fehler)', () => {
  it('sends the typed text as q once typing pauses, and renders the engine’s rows unfiltered', async () => {
    // The engine answers with ONE row whatever was typed: the surface must show it, not re-filter it.
    // Regression: the search used to narrow the loaded rows in the browser, so a bill beyond them was
    // never found and this typed text (matching no loaded row) emptied the list.
    const [only] = listFixture.bills;
    const calls = renderBills({
      ...BASE,
      list_vendor_bills: (input) => ok(input.q === undefined ? listFixture : { ...listFixture, bills: [only], filtered: true }),
    });
    await findBillRow(only?.vendorReference ?? '');
    await userEvent.type(screen.getByRole('searchbox'), 'zzz-no-local-match');
    await waitFor(() => expect(lastList(calls).q).toBe('zzz-no-local-match'));
    // Not one read per keystroke: the debounce asked once for the whole word.
    expect(listCalls(calls).filter((i) => typeof i.q === 'string').length).toBe(1);
    const rows = await findBillRows();
    expect(rows).toHaveLength(1);
    expect(billRowRef(rows[0] as HTMLElement)).toBe(only?.vendorReference ?? '');
  });

  it('an empty search answer says "Keine Treffer."', async () => {
    renderBills({
      ...BASE,
      list_vendor_bills: (input) => ok(input.q === undefined ? listFixture : { ...listFixture, bills: [], total: 0, filtered: true }),
    });
    await findBillRow('LG-2026-0093');
    await userEvent.type(screen.getByRole('searchbox'), 'nichts');
    expect(await screen.findByText('Keine Treffer.')).toBeInTheDocument();
  });

  it('says when the answer was cut at the ceiling, with the engine’s ceiling', async () => {
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, truncated: true, ceiling: 1000 }) });
    expect(await screen.findByText('Nur die ersten 1000 Rechnungen. Such genauer.')).toBeInTheDocument();
  });

  it('an uncut answer says nothing about a cut', async () => {
    renderBills(BASE);
    await findBillRow('LG-2026-0093');
    expect(screen.queryByText(/Nur die ersten/)).not.toBeInTheDocument();
  });
});

describe('kr-list-sort: the header orders the answered rows', () => {
  const order = () => getBillRows().map((row) => billRowRef(row));
  const refs = () =>
    getBillRows()
      .map((row) => billRowRef(row));

  it('Fällig sorts by due date ascending, a second press descending, and the read is not repeated', async () => {
    const calls = renderBills(BASE);
    await findBillRow('LG-2026-0093');
    const reads = listCalls(calls).length;
    await userEvent.click(screen.getByRole('button', { name: /^Fällig/ }));
    await waitFor(() => expect(refs()[0]).toBe('WA-3108'));
    expect(refs()).toEqual(['WA-3108', 'LG-2026-0031', 'LG-2026-0055', 'WA-4471', 'WA-4519', 'LG-2026-0093', 'LG-2026-0107']);
    await userEvent.click(screen.getByRole('button', { name: /^Fällig/ }));
    await waitFor(() => expect(refs()[0]).toBe('LG-2026-0107'));
    // The order is the browser's over the engine's answer: no second read for it.
    expect(listCalls(calls).length).toBe(reads);
    expect(order()).toHaveLength(7);
  });
});

describe('kr-list-aging: the engine’s buckets above the list (US-A17.10, Fehler)', () => {
  it('renders bucketTotals word for word and figure for figure, in the engine’s order', async () => {
    renderBills(BASE);
    const line = await waitFor(() => {
      const el = document.querySelector('.bills-aging');
      if (el === null) throw new Error('no aging line');
      return el as HTMLElement;
    });
    expect(line).toHaveAttribute('aria-label', 'Offen nach Fälligkeit');
    const bands = [...line.querySelectorAll('.bills-aging-band')].map((band) => [
      band.querySelector('dt')?.textContent,
      band.querySelector('dd')?.textContent,
    ]);
    // D237: the engine answers the part not yet due on its own (`notDueMinor`), so the first bucket splits.
    expect(bands).toEqual([
      ['Nicht fällig', "CHF 1'081.00"],
      ['1 bis 30 Tage', "CHF 1'621.50"],
      ['31 bis 60 Tage', 'CHF 0.00'],
      ['61 bis 90 Tage', 'CHF 0.00'],
      ['Über 90 Tage', "CHF 1'081.00"],
    ]);
    // The tiles are the recording's figures: nothing summed in the browser.
    expect(listFixture.bucketTotals).toEqual({ '0-30': 270250, '31-60': 0, '61-90': 0, '90+': 108100 });
    expect(listFixture.notDueMinor).toBe(108100);
  });

  it('an answer whose bucket carries no figure shows no line rather than zeros', async () => {
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bucketTotals: { '0-30': 270250 } }) });
    await findBillRow('LG-2026-0093');
    expect(document.querySelector('.bills-aging')).toBeNull();
  });
});

describe('kr-list-gate: Rechnung erfassen needs post (US-A17.11, Fehler)', () => {
  it('is disabled with "Braucht Buchungsrecht" for an actor without post, and the empty state offers no capture', async () => {
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills: [] }) }, { held: [CAP.readMasterData] });
    expect(await screen.findByText('Noch keine Lieferantenrechnungen.')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Rechnung erfassen' });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toBeDisabled();
    expect(buttons[0]).toHaveAttribute('title', 'Braucht Buchungsrecht');
  });

  it('is enabled and opens the drawer for an actor holding post', async () => {
    renderBills(
      {
        ...BASE,
        list_contacts: ok({ contacts: [] }),
        list_accounts: ok(listAccountsFixture),
        vat_codes: ok({ taxCodes: [] }),
        list_cost_centers: ok({ costCenters: [] }),
        project_list: ok({ projects: [] }),
        list_bank_accounts: ok({ bankAccounts: [] }),
        get_company_profile: ok({ profile: { defaultPaymentTermsDays: null, baseCurrency: 'CHF' } }),
      },
      { held: [CAP.post, CAP.readMasterData] },
    );
    const button = await screen.findByRole('button', { name: 'Rechnung erfassen' });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('kr-list-views: save, pick and delete a G00 saved view', () => {
  const VIEW = {
    viewId: 'view_1',
    entityKind: 'vendor_bill',
    name: "Offen über CHF 5'000",
    shared: false,
    ownerActor: 'studio',
    filters: { minAmountMinor: 500000 },
    sort: [],
    columns: [],
    layout: 'table',
    isDefault: false,
  };

  it('the "Betrag ab" filter sends the floor as minAmountMinor', async () => {
    const calls = renderBills(BASE, { route: '/bills?minAmount=500000' });
    await waitFor(() => expect(lastList(calls).minAmountMinor).toBe(500000));
    expect(await screen.findByText("ab CHF 5'000.00")).toBeInTheDocument();
  });

  it('saves the current filters as a named view, then reads the list through it', async () => {
    let saved: Record<string, unknown> | null = null;
    const calls = renderBills(
      {
        ...BASE,
        list_saved_views: () => ok({ savedViews: saved === null ? [] : [VIEW] }),
        create_saved_view: (input) => {
          saved = input;
          return ok({ savedView: VIEW });
        },
      },
      { route: '/bills?minAmount=500000' },
    );
    await findBillRow('LG-2026-0093');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht speichern' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name der Ansicht' }), "Offen über CHF 5'000");
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved).toMatchObject({
      workspaceId: 'ws_test',
      entityKind: 'vendor_bill',
      name: "Offen über CHF 5'000",
      filters: { minAmountMinor: 500000 },
    });
    expect(typeof (saved as unknown as { idempotencyKey: unknown }).idempotencyKey).toBe('string');
    // The view now carries the floor: the next read names the view, and the URL filter is gone.
    await waitFor(() => expect(lastList(calls)).toEqual({ workspaceId: 'ws_test', savedViewId: 'view_1' }));
  });

  it('picks an existing view and deletes it again', async () => {
    let deleted: Record<string, unknown> | null = null;
    const calls = renderBills({
      ...BASE,
      list_saved_views: () => ok({ savedViews: deleted === null ? [VIEW] : [] }),
      delete_saved_view: (input) => {
        deleted = input;
        return ok({ deleted: true });
      },
    });
    await findBillRow('LG-2026-0093');
    const picker = await screen.findByRole('combobox', { name: 'Ansicht' });
    await userEvent.click(picker);
    await userEvent.click(await screen.findByRole('option', { name: "Offen über CHF 5'000" }));
    await waitFor(() => expect(lastList(calls).savedViewId).toBe('view_1'));
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht löschen' }));
    await waitFor(() => expect(deleted).toMatchObject({ workspaceId: 'ws_test', viewId: 'view_1' }));
    await waitFor(() => expect(lastList(calls).savedViewId).toBeUndefined());
    expect(within(document.body).queryByRole('button', { name: 'Ansicht löschen' })).not.toBeInTheDocument();
  });
});

describe('kr-list-tabs, as the view of layout A: Alle, Offen, Überfällig, Gesperrt, Entwürfe, Bezahlt, each with its count', () => {
  const viewSelect = () => screen.getByRole('combobox', { name: 'Rechnungen nach Stand' });
  const choose = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
    await user.click(viewSelect());
    await user.click(await screen.findByRole('option', { name }));
  };

  it('names every view with the count of the answered rows, Alle first and chosen', async () => {
    const user = userEvent.setup();
    renderBills(BASE);
    await findBillRow('LG-2026-0093');
    await waitFor(() => expect(viewSelect()).toHaveTextContent('Alle 7'));
    await user.click(viewSelect());
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Alle 7', 'Offen 4', 'Überfällig 3', 'Gesperrt 0', 'Entwürfe 1', 'Bezahlt 1']);
  });

  it('a view narrows the answered rows by the engine’s own fields, with no second read', async () => {
    const user = userEvent.setup();
    const calls = renderBills(BASE);
    await findBillRow('LG-2026-0093');
    const reads = listCalls(calls).length;
    const shownRefs = () => getBillRows().map((row) => billRowRef(row));
    await choose(user, /^Überfällig/);
    await waitFor(() => expect(shownRefs()).toEqual(['WA-4471', 'LG-2026-0055', 'WA-3108']));
    await choose(user, /^Offen/);
    await waitFor(() => expect(shownRefs()).toEqual(['LG-2026-0093', 'WA-4471', 'LG-2026-0055', 'WA-3108']));
    await choose(user, /^Entwürfe/);
    await waitFor(() => expect(shownRefs()).toEqual(['LG-2026-0107']));
    await choose(user, /^Bezahlt/);
    await waitFor(() => expect(shownRefs()).toEqual(['LG-2026-0031']));
    expect(listCalls(calls).length).toBe(reads);
  });

  it('Gesperrt shows the posted bills under a Zahlungssperre', async () => {
    const user = userEvent.setup();
    const bills = listFixture.bills.map((b) => (b.id === 'vbill_3' ? { ...b, holdReason: 'Mängel an der Lieferung' } : b));
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills }) });
    await findBillRow('LG-2026-0093');
    await choose(user, /^Gesperrt/);
    await waitFor(() => expect(getBillRows().map((row) => billRowRef(row))).toEqual(['WA-4471']));
  });
});

describe('US-A18.7 Studio row: a bill in a live run says "im Lauf" instead of "Zahlung erfassen"', () => {
  it('the row of a bill the engine names in a live run offers the run, never a hand payment', async () => {
    const bills = listFixture.bills.map((b) => (b.id === 'vbill_3' ? { ...b, liveBatchId: 'pbatch_9' } : b));
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills }) }, { held: [CAP.pay, CAP.post, CAP.readMasterData] });
    const row = await findBillRow('WA-4471');
    expect(within(row).getByRole('img', { name: 'im Lauf' })).toBeInTheDocument();
    const panel = await openBillRow('WA-4471');
    expect(within(panel).getByRole('button', { name: 'Zahlungslauf öffnen' })).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Aktionen für WA-4471' }));
    expect(screen.queryByRole('menuitem', { name: 'Zahlung erfassen' })).not.toBeInTheDocument();
  });

  it('a bill in no run keeps "Zahlung erfassen"', async () => {
    renderBills(BASE, { held: [CAP.pay, CAP.post, CAP.readMasterData] });
    const row = await findBillRow('WA-4471');
    expect(within(row).queryByRole('img', { name: 'im Lauf' })).not.toBeInTheDocument();
    const panel = await openBillRow('WA-4471');
    expect(within(panel).getByRole('button', { name: 'In den Zahlungslauf' })).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Aktionen für WA-4471' }));
    expect(await screen.findByRole('menuitem', { name: 'Zahlung erfassen' })).toBeInTheDocument();
  });
});
