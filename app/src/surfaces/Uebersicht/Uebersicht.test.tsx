/**
 * F00, the Übersicht tile wall (spec §8): the per-tile states (skeleton, zero state,
 * degraded-hidden with the "Weitere Kacheln" hint, success with the trend glyph+figure, omitted
 * footnote), range validation, the saved-view picker, tile drill navigation, Als Ansicht speichern
 * sending G00 the visible tiles and the layout, and the D180 edit mode (moves by keyboard and by
 * the Mehr menu, hide and show through ghosts, card width, bank size, reset with Rückgängig). The
 * transport is canned per action, so every assertion is about what the surface sends and renders,
 * not about the engine.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within, renderHook } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider, useI18n } from '../../i18n';
import { cashTip } from './Kpi';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import { ALLOW_ALL, CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { neverSettles, watchReads } from '../../test-transport';
import { Uebersicht, presetRange, drillHref } from './index';
import { periodOfAddress } from './Uebersicht';
import { bpNumber } from './Kpi';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import type { SortableListProps } from '../../components/SortableList';

/**
 * The drag seam (D180): the real SortableList renders, and each list's `onReorder` is kept by its class
 * name, so a test can finish a drag the way dnd-kit's onDragEnd would without simulating pointer
 * geometry jsdom does not have. `reorderOf` (the event-to-reorder step) is covered in
 * `components/SortableList.test.tsx`.
 */
const reorders = vi.hoisted(() => new Map<string, (id: string, overId: string) => void>());
vi.mock('../../components/SortableList', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/SortableList')>();
  return {
    ...actual,
    SortableList: (props: SortableListProps) => {
      // Keyed by the list's first class: D214 adds modifiers (`uebersicht-grid--fit`) after it.
      reorders.set(props.className.split(' ')[0] ?? props.className, props.onReorder);
      return actual.SortableList(props);
    },
  };
});

/**
 * Let the drag context finish its own mount work (its live region and its droppable registry) inside
 * act, before a test goes on to something that does not wait, like axe.
 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// The headline count-up (D178 point 14) is a Lively animation; these tests are about states and
// figures, so the root runs Calm and every figure is final from its first frame. The count-up itself
// is proven in `lib/motion-levels.test.tsx`.
beforeEach(() => {
  document.documentElement.setAttribute('data-motion', 'calm');
});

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

const DRILL = (route: string) => ({ studioRoute: route, mcpTool: 'aging_report', params: { workspaceId: 'ws_test' } });

const TILES = [
  {
    tile: 'revenue',
    ok: true,
    valueRappen: 3000000,
    currency: 'CHF',
    range: { from: '2026-07-01', to: '2026-07-31' },
    trendBp: 250,
    glyph: '◆',
    drill: DRILL('/reports'),
    detail: {},
  },
  {
    tile: 'cash',
    ok: true,
    valueRappen: 1250000,
    currency: 'CHF',
    asOf: '2026-07-31',
    glyph: '●',
    drill: DRILL('/bank-accounts'),
    detail: {},
  },
  {
    tile: 'ar_aging',
    ok: true,
    valueRappen: 850000,
    currency: 'CHF',
    asOf: '2026-07-31',
    glyph: '◧',
    drill: DRILL('/open-items'),
    detail: {},
  },
  {
    tile: 'utilisation',
    ok: true,
    valueBp: 8250,
    currency: 'CHF',
    range: { from: '2026-07-01', to: '2026-07-31' },
    glyph: '◔',
    drill: DRILL('/time'),
    detail: { totalMinutes: 0 },
  },
  { tile: 'mwst_due', ok: false, error: 'needs_vat_config', glyph: '▣' },
  { tile: 'stock_value', ok: false, error: 'needs_stock_items', glyph: '▦' },
] as const;

/** D178 point 13: the series behind the charts, twelve months, as `dashboard_series` answers it. */
const SERIES = {
  workspaceId: 'ws_test',
  from: '2025-08-01',
  to: '2026-07-31',
  currency: 'CHF',
  bankAccounts: 1,
  months: Array.from({ length: 12 }, (_, i) => {
    const y = i < 5 ? 2025 : 2026;
    const m = ((i + 7) % 12) + 1;
    return { month: `${y}-${String(m).padStart(2, '0')}`, from: '', to: '', inMinor: (i + 1) * 100_00, outMinor: (12 - i) * 50_00 };
  }),
  totals: { inMinor: 0, outMinor: 0 },
  topExpenses: [
    { accountId: 'acc_6000', number: '6000', name: 'Raumaufwand', amountMinor: 24_000_00 },
    { accountId: 'acc_6500', number: '6500', name: 'Verwaltungsaufwand', amountMinor: 8_000_00 },
  ],
  otherExpensesMinor: 2_000_00,
  expenseTotalMinor: 34_000_00,
  // D186: the Erfolgsrechnung per month (with the year before) and the month-end balances.
  result: Array.from({ length: 12 }, (_, i) => {
    const y = i < 5 ? 2025 : 2026;
    const m = ((i + 7) % 12) + 1;
    return { month: `${y}-${String(m).padStart(2, '0')}`, revenueMinor: (i + 2) * 300_00, expenseMinor: (i + 1) * 200_00, previousYear: { revenueMinor: (i + 1) * 250_00, expenseMinor: i * 150_00 } };
  }),
  balances: Array.from({ length: 12 }, (_, i) => {
    const y = i < 5 ? 2025 : 2026;
    const m = ((i + 7) % 12) + 1;
    return { month: `${y}-${String(m).padStart(2, '0')}`, date: '', bankMinor: (10 + i) * 1_000_00, bookedMinor: (10 + i) * 1_000_00 };
  }),
  topVendors: [{ name: 'Mietpartner Beispiel AG', contactId: 'c_rent', amountMinor: 24_000_00 }],
  otherVendorsMinor: 0,
  unattributedExpenseMinor: 10_000_00,
};

const BILLS = {
  bills: [
    { id: 'b1', vendorName: 'Papeterie Muster AG', dueDate: '2026-07-10', openMinor: 1_081_00, currency: 'CHF', overdue: true, status: 'posted' },
    { id: 'b2', vendorName: 'Strom Beispiel AG', dueDate: '2026-08-15', openMinor: 240_00, currency: 'CHF', overdue: false, status: 'posted' },
    { id: 'b3', vendorName: 'Bezahlt GmbH', dueDate: '2026-06-01', openMinor: 0, currency: 'CHF', overdue: false, status: 'posted' },
  ],
  baseTotalOpenMinor: 1_321_00,
  baseCurrency: 'CHF',
};

const TASKS = {
  tasks: [
    { id: 't1', title: 'MWST-Abrechnung prüfen', dueAt: '2026-07-01T00:00:00.000Z', bucket: 'overdue' },
    { id: 't2', title: 'Belege ablegen', dueAt: null, bucket: 'upcoming' },
    { id: 't3', title: 'Erledigt', dueAt: null, bucket: 'done' },
  ],
  total: 3,
};

const happyCanned = (): Canned => ({
  dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [...TILES], omitted: [] }),
  list_saved_views: ok({ entityKind: 'workspace', savedViews: [] }),
  dashboard_series: ok(SERIES),
  list_vendor_bills: ok(BILLS),
  tasks_list: ok(TASKS),
  // D201: the suggestions card reads the open Vorschläge; none are open here.
  list_drafted_actions: ok({ actions: [] }),
});

/** A freshly minted workspace: the wall loads, but every tile is a zero-state or degraded one, the
 *  engine's honest answer for an empty ledger. This is where the K-13 setup card belongs. */
const FRESH_TILES = [
  { tile: 'revenue', ok: true, valueRappen: 0, currency: 'CHF', range: { from: '2026-07-01', to: '2026-07-31' }, trendBp: null, glyph: '◆', drill: DRILL('/reports'), detail: {} },
  { tile: 'cash', ok: true, valueRappen: 0, currency: 'CHF', asOf: '2026-07-31', glyph: '●', drill: DRILL('/bank-accounts'), detail: {} },
  { tile: 'utilisation', ok: true, valueBp: null, currency: 'CHF', range: { from: '2026-07-01', to: '2026-07-31' }, glyph: '◔', drill: DRILL('/time'), detail: {} },
  { tile: 'stock_value', ok: false, error: 'needs_stock_items', glyph: '▦' },
] as const;

const freshCanned = (): Canned => ({
  dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [...FRESH_TILES], omitted: [] }),
  list_saved_views: ok({ entityKind: 'workspace', savedViews: [] }),
  dashboard_series: ok({ ...SERIES, bankAccounts: 0, months: SERIES.months.map((m) => ({ ...m, inMinor: 0, outMinor: 0 })), topExpenses: [], otherExpensesMinor: 0, expenseTotalMinor: 0 }),
  list_vendor_bills: ok({ bills: [], baseTotalOpenMinor: 0, baseCurrency: 'CHF' }),
  tasks_list: ok({ tasks: [], total: 0 }),
  list_drafted_actions: ok({ actions: [] }),
});

/** Saved views as `list_saved_views` returns them: one personal and one shared DASHBOARD view, plus
 *  one of another layout that this surface must NOT offer. The shape is G00's `SavedViewDto`, the
 *  same the shared SavedViewPicker consumes on Customization and Recurring. */
const SAVED_VIEWS = [
  { viewId: 'v_personal', name: 'Nur Umsatz', shared: false, layout: 'dashboard', entityKind: 'workspace', ownerActor: 'a1', filters: {}, sort: [], columns: [], isDefault: false },
  { viewId: 'v_shared', name: 'Büro-Ansicht', shared: true, layout: 'dashboard', entityKind: 'workspace', ownerActor: null, filters: {}, sort: [], columns: [], isDefault: false },
  { viewId: 'v_ledger', name: 'Kontenliste', shared: false, layout: 'ledger', entityKind: 'workspace', ownerActor: 'a1', filters: {}, sort: [], columns: [], isDefault: false },
] as const;

/** Renders the current pathname, so a drill click is asserted on the ROUTER and not on a spy. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

/** The detached preference store of the last `renderSurface` that was given prefs. */
let lastStore: PrefsStore | undefined;

/**
 * Preferences every render of a describe block starts from (D201: the D180 edit-mode suite runs under
 * `overview.customize = edit_mode`, the setting that keeps the mode). Reset after every test.
 */
let basePrefs: Record<string, PrefValue> | undefined;
afterEach(() => {
  basePrefs = undefined;
});

function renderSurface(canned: Canned | Transport, prefsIn?: Record<string, PrefValue>, may: Capabilities = ALLOW_ALL) {
  const prefs = basePrefs === undefined ? prefsIn : { ...basePrefs, ...(prefsIn ?? {}) };
  const transport = typeof canned === 'function' ? canned : fakeTransport(canned);
  const client = new TillClient(transport);
  const surface = (
    <MemoryRouter initialEntries={['/overview']}>
      <Routes>
        <Route path="*" element={<><Uebersicht /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>
  );
  let store: PrefsStore | undefined;
  if (prefs !== undefined) {
    // A detached store: the person's preferences without an engine (D178 points 12 and 13).
    store = new PrefsStore(null, null, { useCache: false });
    for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  }
  lastStore = store;
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={may}>{store === undefined ? surface : <PrefsProvider store={store}>{surface}</PrefsProvider>}</CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Uebersicht: the tile wall states', () => {
  it('loading: the skeleton is a read in flight, not a default', async () => {
    const transport = watchReads(neverSettles);
    renderSurface(transport);
    await transport.started('dashboard_overview');
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('success: money tiles format Rappen, ratio tiles format basis points, the trend carries glyph AND figure', async () => {
    renderSurface(happyCanned());
    expect(await screen.findByText("CHF 30'000.00")).toBeInTheDocument();
    expect(screen.getByText("CHF 12'500.00")).toBeInTheDocument();
    expect(screen.getByText('82.5 %')).toBeInTheDocument();
    // The trend is glyph plus the signed figure, never colour or shape alone.
    expect(screen.getByLabelText(/2\.5 %/)).toHaveTextContent('▲');
  });

  it('degraded tiles are hidden behind the "Weitere Kacheln" hint, never rendered as fake zeros', async () => {
    renderSurface(happyCanned());
    await screen.findByText("CHF 12'500.00");
    expect(screen.queryByText('MWST fällig')).not.toBeInTheDocument();
    expect(screen.queryByText('Lagerwert')).not.toBeInTheDocument();
    expect(screen.getByText(/Weitere Kacheln werden mit der Einrichtung/)).toBeInTheDocument();
  });

  it('omitted tiles produce ONE neutral footnote (the omission already happened server-side)', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({
      workspaceId: 'ws_test',
      tiles: [TILES[3]],
      omitted: [{ tile: 'revenue', error: 'permission_denied' }],
    });
    renderSurface(canned);
    await screen.findByText('82.5 %');
    expect(screen.getByText('Weitere Kacheln erfordern zusätzliche Rechte.')).toBeInTheDocument();
    // The key figure is gone (the chart card's legend may still name the word).
    expect(within(document.querySelector('.uebersicht-grid') as HTMLElement).queryByText('Umsatz')).not.toBeInTheDocument();
  });

  it('u2: the Vorschläge card is left out for a person without the right, `lock` shows it with a lock, a failure stays', async () => {
    const refusedRead = { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_books' } } as RestResponse;
    const canned = { ...happyCanned(), list_drafted_actions: refusedRead };
    const first = renderSurface(canned);
    await screen.findByText("CHF 12'500.00");
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Vorschläge' })).not.toBeInTheDocument());
    expect(screen.queryByText('Dir fehlt das Recht, die Vorschläge zu lesen.')).not.toBeInTheDocument();
    expect(screen.getByText('Weitere Kacheln erfordern zusätzliche Rechte.')).toBeInTheDocument();
    first.unmount();

    const asked = (input: Record<string, unknown>) => ok({ setting: { key: input.key, value: input.key === 'overview.denied_card' ? 'lock' : null } });
    const second = renderSurface({ ...canned, settings_get: asked });
    expect(await screen.findByText('Dir fehlt das Recht, die Vorschläge zu lesen.')).toBeInTheDocument();
    second.unmount();

    renderSurface({ ...happyCanned(), list_drafted_actions: { status: 500, body: { ok: false, error: 'internal' } } as RestResponse });
    await screen.findByText("CHF 12'500.00");
    expect(await screen.findByRole('heading', { name: 'Vorschläge' })).toBeInTheDocument();
  });

  it('u2: `whoami` says it before the first drawing, so the card is never drawn and taken away', async () => {
    const never = new Promise<RestResponse>(() => undefined);
    const inner = fakeTransport(happyCanned());
    const transport: Transport = async (action, input) => (action === 'list_drafted_actions' ? never : inner(action, input));
    const whoami = { whoami: null, can: (c: string) => c !== 'read_books', refresh: () => undefined };
    renderSurface(transport, undefined, whoami);
    await screen.findByText("CHF 12'500.00");
    expect(screen.queryByRole('heading', { name: 'Vorschläge' })).not.toBeInTheDocument();
  });

  it('u5: a slow answer for the period before never lands under the one chosen now', async () => {
    const release: (() => void)[] = [];
    const inner = fakeTransport(happyCanned());
    let reads = 0;
    const transport: Transport = async (action, input) => {
      if (action !== 'dashboard_overview') return inner(action, input);
      reads += 1;
      if (reads !== 2) return inner(action, input);
      await new Promise<void>((r) => release.push(r));
      return ok({ workspaceId: 'ws_test', tiles: [{ ...TILES[0], valueRappen: 777700 }], omitted: [] });
    };
    renderSurface(transport);
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('radio', { name: 'Quartal' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Jahr' }));
    await waitFor(() => expect(reads).toBe(3));
    release.forEach((r) => r());
    await settle();
    expect(screen.queryByText("CHF 7'777.00")).not.toBeInTheDocument();
    expect(screen.getByText("CHF 12'500.00")).toBeInTheDocument();
  });

  it('u5: a view saved while the period changes reads the period of now, not the one it was saved under', async () => {
    let release: () => void = () => undefined;
    const inner = fakeTransport(happyCanned());
    const froms: string[] = [];
    const transport: Transport = async (action, input) => {
      if (action === 'dashboard_overview') froms.push(String((input as { from?: string }).from));
      if (action === 'create_saved_view') {
        await new Promise<void>((r) => { release = r; });
        return ok({ savedView: { viewId: 'view_new', name: 'Meine', layout: 'dashboard', columns: [] } });
      }
      return inner(action, input);
    };
    renderSurface(transport);
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als Ansicht speichern' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Meine');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht speichern', description: 'Unter dem eingegebenen Namen' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Jahr' }));
    await settle();
    const asked = froms.length;
    release();
    await waitFor(() => expect(froms.length).toBeGreaterThan(asked));
    expect(froms.at(-1)).toMatch(/-01-01$/);
    expect(froms.at(-1)).toBe(froms[asked - 1]);
  });

  it("u5: another company's figures are gone the moment the company changes", async () => {
    const inner = fakeTransport(happyCanned());
    const transport: Transport = async (action, input) => ((input as { workspaceId?: string }).workspaceId === 'ws_b' ? new Promise<RestResponse>(() => undefined) : inner(action, input));
    const Go = () => {
      const { setWorkspaceId } = useWorkspace();
      return <button type="button" onClick={() => setWorkspaceId('ws_b')}>B</button>;
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/overview']}>
              <Uebersicht />
              <Go />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('button', { name: 'B' }));
    expect(screen.queryByText("CHF 12'500.00")).not.toBeInTheDocument();
  });

  it('u5: under Lively a key figure stands at once, and counts up only for the person who asked for it', async () => {
    document.documentElement.setAttribute('data-motion', 'lively');
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, addEventListener: () => undefined, removeEventListener: () => undefined }));
    try {
      const face = () => screen.getByText("CHF 30'000.00").nextElementSibling?.textContent;
      const first = renderSurface(happyCanned());
      await screen.findByText("CHF 12'500.00");
      expect(face()).toBe("30'000.00");
      first.unmount();
      renderSurface(happyCanned(), { 'overview.figure_motion': 'count_up' });
      await screen.findByText("CHF 12'500.00");
      expect(face()).toBe('0.00');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a custom range with the end before the start is an inline error, and no read is sent for it', async () => {
    const seen: string[] = [];
    const inner = fakeTransport(happyCanned());
    const transport: Transport = async (action, input) => {
      seen.push(`${action}:${String((input as { from?: unknown }).from ?? '')}`);
      return inner(action, input);
    };
    renderSurface(transport);
    await screen.findByText("CHF 12'500.00");
    // K-11: the range is the shared Segmented control, a radio group.
    await userEvent.click(screen.getByRole('radio', { name: 'Benutzerdefiniert' }));
    const from = screen.getByLabelText('Von');
    const to = screen.getByLabelText('Bis');
    await userEvent.clear(from);
    // A far-future start keeps the range unconditionally end-before-start against ANY default
    // `to` (the current-period end), so this stays hermetic against the clock. A concrete
    // near-term date (e.g. the current month end) would momentarily form a VALID range while
    // `to` still holds its default, firing a spurious read on whichever month the test runs in.
    // D215 point 12: the fields take the person's Swiss format and read the date on Enter (the shared DateField).
    await userEvent.type(from, '31.12.2099{Enter}');
    await userEvent.clear(to);
    await userEvent.type(to, '01.01.2026{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Enddatum liegt vor dem Startdatum.');
    expect(seen.some((s) => s === 'dashboard_overview:2099-12-31')).toBe(false);
  });

  it('clicking a tile drills to its source route (`overview.figure_open = page`, the way before the band)', async () => {
    renderSurface(happyCanned(), { 'overview.figure_open': 'page' });
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('button', { name: /^Debitoren offen/ }));
    expect(screen.getByTestId('location')).toHaveTextContent('/open-items');
  });

  it('a drillable tile is a button; a tile with no drill is inert and not a button', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({
      workspaceId: 'ws_test',
      tiles: [
        { tile: 'cash', ok: true, valueRappen: 1250000, currency: 'CHF', asOf: '2026-07-31', glyph: '●', drill: DRILL('/bank-accounts'), detail: {} },
        // No `drill`: an inert tile. It must render its figure but never as a clickable control.
        { tile: 'revenue', ok: true, valueRappen: 3000000, currency: 'CHF', range: { from: '2026-07-01', to: '2026-07-31' }, glyph: '◆', detail: {} },
      ],
      omitted: [],
    });
    renderSurface(canned);
    await screen.findByText("CHF 12'500.00");
    // The drillable tile is a real control.
    expect(screen.getByRole('button', { name: /^Flüssige Mittel/ })).toBeInTheDocument();
    // The inert tile shows its figure but is NOT a button, so it never reads as clickable.
    expect(screen.getByText("CHF 30'000.00")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Umsatz/ })).toBeNull();
  });

  it('with no saved dashboard views the picker is hidden, not a lone default option', async () => {
    // happyCanned() returns savedViews: [], the common case.
    renderSurface(happyCanned());
    await screen.findByText("CHF 12'500.00");
    expect(screen.queryByRole('combobox', { name: 'Ansicht' })).toBeNull();
  });

  it('the shared saved-view picker lists only dashboard views; choosing one applies its layout and its period (D180)', async () => {
    const reads: Record<string, unknown>[] = [];
    const canned = happyCanned();
    const views = [
      SAVED_VIEWS[0],
      {
        ...SAVED_VIEWS[1],
        filters: { rangePreset: 'year', widgets: [{ id: 'open_tasks', on: true, w: 'full' }], bankAction: 'tile' },
        columns: ['cash', 'revenue'],
      },
      SAVED_VIEWS[2],
    ];
    canned.list_saved_views = ok({ entityKind: 'workspace', savedViews: views });
    const inner = fakeTransport(canned);
    const transport: Transport = async (action, input) => {
      if (action === 'dashboard_overview') reads.push((input ?? {}) as Record<string, unknown>);
      return inner(action, input);
    };
    renderSurface(transport, {});
    await screen.findByText("CHF 12'500.00");
    const picker = await screen.findByRole('combobox', { name: 'Ansicht' });
    await userEvent.click(picker); // the custom Select portals its listbox open
    // Only the dashboard-layout views are offered; a ledger-layout view is not this surface's.
    expect(screen.getByRole('option', { name: 'Nur Umsatz' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Büro-Ansicht' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Kontenliste' })).toBeNull();
    await userEvent.click(screen.getByRole('option', { name: 'Büro-Ansicht' })); // v_shared
    // The period comes back (it used to be saved and never restored) and the wall reads the year.
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Jahr' })).toBeChecked());
    await waitFor(() => expect(reads.some((i) => String(i.from).endsWith('-01-01') && String(i.to).endsWith('-12-31'))).toBe(true));
    // The view's layout lands in the person's preferences: its tiles in its order, the rest hidden.
    // The key figures (the suggestions card and "+ Karte" are items of the zone, not figures).
  const tiles = () =>
    [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot')).filter((id) => id !== 'suggestions');
    await waitFor(() => expect(tiles()).toEqual(['cash', 'revenue']));
    expect(lastStore?.value('overview.widgets')).toEqual([{ id: 'open_tasks', on: true, w: 'full' }]);
    expect(document.querySelector('[data-slot="open_tasks"]')).toHaveClass('uebersicht-widget--full');
    // Owner, 24.12.2026: no line announces it, a screen reader hears it.
    expect(document.querySelector('.action-feedback')).toBeNull();
    expect(screen.getByText('Ansicht «Büro-Ansicht» angewendet.')).toHaveClass('visually-hidden');
    // Rückgängig, in the page's Mehr, puts the layout and the period back.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rückgängig' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Monat' })).toBeChecked());
    expect(tiles()).toEqual(['revenue', 'cash', 'ar_aging', 'utilisation']);
  });

  it('Als Ansicht speichern sends G00 the visible tiles in order and the layout, under layout dashboard', async () => {
    let saved: Record<string, unknown> | null = null;
    const canned = happyCanned();
    canned.create_saved_view = (input) => {
      saved = input;
      return ok({ savedView: { viewId: 'view_1', name: 'Meine', layout: 'dashboard', columns: [] } });
    };
    renderSurface(canned, { 'overview.tiles': [{ id: 'cash', on: true }, { id: 'utilisation', on: false }] });
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als Ansicht speichern' }));
    // The name field takes the focus; the check saves.
    expect(screen.getByLabelText('Name')).toHaveFocus();
    await userEvent.type(screen.getByLabelText('Name'), 'Meine Startseite');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht speichern', description: 'Unter dem eingegebenen Namen' }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved).toMatchObject({
      entityKind: 'workspace',
      layout: 'dashboard',
      name: 'Meine Startseite',
      columns: ['cash', 'revenue', 'ar_aging'],
      filters: {
        rangePreset: 'month',
        bankAction: 'tile',
        // D201: the suggestions card leads a list saved before it; it is an item, not a key figure (columns).
        tiles: [
          { id: 'suggestions', on: true },
          { id: 'cash', on: true },
          { id: 'utilisation', on: false },
          { id: 'revenue', on: true },
          { id: 'ar_aging', on: true },
        ],
        widgets: [
          { id: 'revenue_months', on: true },
          { id: 'balance_history', on: true },
          { id: 'expense_donut', on: true },
          { id: 'money_in_out', on: true },
          { id: 'open_creditors', on: true },
          { id: 'open_tasks', on: true },
          { id: 'cash_flow', on: false },
          { id: 'expense_bars', on: false },
        ],
      },
    });
    expect((saved as unknown as { shared?: unknown }).shared).toBeUndefined();
    // No text button is left in the header to save with.
    expect(screen.queryByRole('button', { name: 'Ansicht speichern' })).toBeNull();
  });

  it('the success state has no axe violations', async () => {
    const { container } = renderSurface(happyCanned());
    await screen.findByText("CHF 12'500.00");
    await settle();
    expect(await axe(container)).toHaveNoViolations();
  });

  // 02.12.2026: the one Einrichten row replaced the K-13 setup card. It shows while something is open
  // (`setup.overview_row = while_open`, the default) and links to the step suggested next.
  const SETUP_OPEN = ok({
    book: { betriebsart: null, source: 'fresh', mover: false, areas: [], vatRegistered: false },
    outcomes: [],
    areas: [],
    steps: [{ id: 'F2', area: 'firma', label: { 'de-CH': 'Adresse', en: 'Address' }, state: 'open', skipped: false }],
    questions: [],
    asked: [],
    proposals: [],
    next: 'F2',
    openCount: 3,
  });

  it('a workspace with open setup steps shows the one Einrichten row above the wall', async () => {
    renderSurface({ ...freshCanned(), setup_status: SETUP_OPEN });
    const row = await screen.findByTestId('einrichten-row');
    expect(row).toHaveAttribute('href', '/einrichten?area=firma&step=F2');
    expect(row.textContent).toContain('3 offen');
    expect(row.textContent).toContain('Adresse');
  });

  it('a workspace with nothing open shows no Einrichten row', async () => {
    renderSurface({ ...happyCanned(), setup_status: ok({ ...(SETUP_OPEN.body as Record<string, unknown>), next: null, openCount: 0 }) });
    await screen.findByText("CHF 12'500.00");
    expect(screen.queryByTestId('einrichten-row')).not.toBeInTheDocument();
  });
});

describe('Uebersicht: the daily doors (F-05, D201 point 5)', () => {
  it('by default Neue Buchung and Sichern are off the header (they live in Cmd K, the Journal and Betrieb)', async () => {
    renderSurface(happyCanned());
    await screen.findByText("CHF 12'500.00");
    expect(screen.queryByRole('group', { name: 'Häufige Aktionen' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Neue Buchung' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Sichern' })).toBeNull();
  });

  it('with overview.doors = shown, Neue Buchung and Sichern are header links into the composer and the backup panel', async () => {
    renderSurface(happyCanned(), { 'overview.doors': 'shown' });
    await screen.findByText("CHF 12'500.00");
    const doors = screen.getByRole('group', { name: 'Häufige Aktionen' });
    expect(within(doors).getByRole('link', { name: 'Neue Buchung' })).toHaveAttribute('href', '/journal?new=1');
    expect(within(doors).getByRole('link', { name: 'Sichern' })).toHaveAttribute('href', '/operations/backups');
    // An established workspace offers no demo door: a demo is for looking before the books exist.
    expect(within(doors).queryByRole('button', { name: /Demo ausprobieren/ })).toBeNull();
  });

  it('a fresh workspace offers the demo door, which mints the demo and adopts it in place', async () => {
    window.localStorage.clear();
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const inner = fakeTransport({ ...freshCanned(), create_demo_workspace: ok({ workspaceId: 'ws_demo' }) });
    const transport: Transport = async (action, input) => {
      calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
      return inner(action, input);
    };
    renderSurface(transport);
    const demo = await screen.findByRole('button', { name: 'Demo ausprobieren' });
    await userEvent.click(demo);
    await waitFor(() => expect(calls.some((c) => c.action === 'create_demo_workspace')).toBe(true));
    expect(typeof calls.find((c) => c.action === 'create_demo_workspace')?.input.idempotencyKey).toBe('string');
    // The minted workspace is adopted: the wall re-reads under the demo's id, on the same route.
    await waitFor(() =>
      expect(calls.some((c) => c.action === 'dashboard_overview' && c.input.workspaceId === 'ws_demo')).toBe(true),
    );
    expect(screen.getByTestId('location')).toHaveTextContent('/overview');
  });
});

describe('presetRange: the calendar windows', () => {
  it('month, quarter and year derive from the given day', () => {
    expect(presetRange('month', '2026-02-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(presetRange('quarter', '2026-08-04')).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(presetRange('year', '2026-08-04')).toEqual({ from: '2026-01-01', to: '2026-12-31' });
  });
});

describe('Uebersicht without a workspace', () => {
  it('renders the no-workspace state and calls nothing', () => {
    const spy = vi.fn();
    const client = new TillClient(spy as unknown as Transport);
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId={null}>
            <MemoryRouter>
              <Uebersicht />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Uebersicht: round 2 (K-09, K-11, K-12, K-34, K-35)', () => {
  it('K-11/K-12: the range is a Segmented radio group, "Monat" checked, never a solid brass button', async () => {
    renderSurface(fakeTransport(happyCanned()));
    await screen.findByText("CHF 12'500.00");
    const group = screen.getByRole('radiogroup', { name: 'Zeitraum' });
    expect(group).toHaveClass('segmented');
    expect(screen.getByRole('radio', { name: 'Monat' })).toHaveAttribute('aria-checked', 'true');
  });

  it('a money tile value is a money cell (tabular, never wrapped)', async () => {
    renderSurface(fakeTransport(happyCanned()));
    // D216 U3: the figure shows without its code; its full words ride a hidden line inside the money cell.
    const value = await screen.findByText("CHF 12'500.00");
    expect(value.closest('.uebersicht-value')).toHaveClass('t-money');
    expect(value.closest('.uebersicht-value')).toHaveTextContent("12'500.00");
  });
});


describe('D142: the Bankeingang band on the wall, and drills that keep their params', () => {
  const BANK_TILE = {
    tile: 'bank_inbox',
    ok: true,
    glyph: '⇄',
    currency: 'CHF',
    open: 5,
    needs: 2,
    sure: 3,
    learned: 0,
    noReceipt: 1,
    accounts: [{ bankAccountId: 'ba_1', name: 'Geschäftskonto', currency: 'CHF', open: 5, needs: 2, sure: 3, noReceipt: 1, inMinor: 10_000, outMinor: 5_000 }],
    lastSyncAt: null,
    syncInProgress: false,
    autoMode: null,
    autoAt: null,
    nextAutoSyncAt: null,
    lastAutoOutcome: null,
    channels: [],
    drill: { studioRoute: '/bank', mcpTool: 'list_bank_inbox', params: { workspaceId: 'ws_test', status: 'open' } },
  };

  it('drillHref turns the drill params into a query string and never carries the workspace', () => {
    expect(drillHref({ studioRoute: '/open-items', mcpTool: 'aging_report', params: { workspaceId: 'ws_test', asOf: '2026-07-31' } })).toBe('/open-items?asOf=2026-07-31');
    expect(drillHref({ studioRoute: '/bank-accounts', mcpTool: 'list_bank_accounts', params: { workspaceId: 'ws_test' } })).toBe('/bank-accounts');
    expect(drillHref({ studioRoute: '/reports', mcpTool: 'income_statement', params: { workspaceId: 'ws_test', nested: { a: 1 }, n: 2 } })).toBe('/reports?n=2');
  });

  it('a figure opens where it stands: its statement, its VAT period, the forecast, the customer', () => {
    const at = (studioRoute: string, mcpTool: string, params: Record<string, unknown>, detail?: Record<string, unknown>) => drillHref({ studioRoute, mcpTool, params: { workspaceId: 'ws_test', ...params } }, detail);
    const q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
    expect(at('/reports', 'income_statement', q4)).toBe('/reports?report=income&from=2026-10-01&to=2026-12-31');
    expect(at('/mwst', 'vat_return', q4, { period: '2026-Q4' })).toBe('/mwst?period=2026-Q4');
    expect(at('/creditor-payments', 'liquidity_forecast', { horizonDays: 30, scope: 'money_at_hand' })).toBe('/creditor-payments?view=plan&days=30&account=all');
    expect(at('/contacts', 'get_contact', { contactId: 'k 2' })).toBe('/contacts?contact=k%202');
  });

  it('the period stands in the address, and an address that names none, or two days that are none, shows the month', () => {
    const read = (q: string) => periodOfAddress(new URLSearchParams(q));
    expect(read('range=quarter')).toEqual({ preset: 'quarter', days: null });
    expect(read('range=custom&from=2026-01-05&to=2026-02-04')).toEqual({ preset: 'custom', days: { from: '2026-01-05', to: '2026-02-04' } });
    expect(read('range=custom&from=2026-02-30&to=2026-03-04')).toEqual({ preset: 'custom', days: null });
    expect(read('range=immer')).toEqual({ preset: 'month', days: null });
  });

  it('a tile click lands on its route WITH the drill params (they used to be dropped)', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({
      workspaceId: 'ws_test',
      // A key figure without a band of its own: its click is still the way to its page.
      tiles: [{ tile: 'ap_aging', ok: true, valueRappen: 12_500_00, currency: 'CHF', asOf: '2026-07-31', glyph: '◧', drill: { studioRoute: '/open-items', mcpTool: 'aging_report', params: { workspaceId: 'ws_test', asOf: '2026-07-31' } }, detail: {} }],
      omitted: [],
    });
    const client = new TillClient(fakeTransport(canned));
    function Probe() {
      const location = useLocation();
      return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
    }
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/overview']}>
              <Routes>
                <Route path="*" element={<><Uebersicht /><Probe /></>} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Kreditoren offen/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('/open-items?asOf=2026-07-31');
  });

  it('D178 point 12: by default the bank action is a tile in the grid with its own button to /bank', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES, { ...BANK_TILE, waiting: 2 }], omitted: [] });
    renderSurface(canned);
    // D216 U4: on the tile the button says the act in one word beside the count.
    const button = await screen.findByRole('link', { name: 'Buchen' });
    expect(button).toHaveAttribute('href', '/bank');
    expect(button).toHaveClass('btn', 'btn--secondary');
    const grid = document.querySelector('.uebersicht-grid') as HTMLElement;
    expect(within(grid).getByRole('heading', { name: /Bank/ })).toBeInTheDocument();
    // B5: ONE figure, stated once.
    // D216 X4: one bold figure, the count; its word beside it.
    // D276: the menu's figure first («2 brauchen dich»), the open lines and the proposals small under it, each once.
    expect(grid.querySelector('.uebersicht-bank__count')).toHaveTextContent(/^2$/);
    expect(grid.querySelector('.uebersicht-bank__word')).toHaveTextContent('brauchen dich');
    expect(grid.querySelector('.uebersicht-bank__figure .visually-hidden')).toHaveTextContent('2 Bankzeilen brauchen dich: ohne Konto, ohne Vorschlag');
    expect(grid.querySelector('.uebersicht-bank__sub')).toHaveTextContent('5 offen · 3 mit Vorschlag');
    expect(grid.querySelector('.uebersicht-bank__line')?.textContent?.match(/5/g)).toHaveLength(1);
    expect(grid.querySelector('.uebersicht-bank.is-waiting')).not.toBeNull();
    // The D142 band is the third place, not the default: no band above the wall.
    expect(document.querySelector('.bank-band')).toBeNull();
  });

  it('nothing open: the tile is quiet, no colour, a plain way to the bank', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES, { ...BANK_TILE, open: 0, waiting: 0 }], omitted: [] });
    renderSurface(canned);
    await waitFor(() => expect(document.querySelector('.uebersicht-bank__figure')).toHaveTextContent('0 offen'));
    expect(screen.getByRole('link', { name: 'Zur Bank' })).toHaveClass('btn--ghost');
    expect(document.querySelector('.uebersicht-bank.is-waiting')).toBeNull();
  });

  it('the bank action as a card on top, or as the slim D142 band, by the person\'s preference', async () => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES, { ...BANK_TILE, waiting: 1 }], omitted: [] });
    canned.dashboard_tile = ok({ workspaceId: 'ws_test', tile: BANK_TILE });
    const card = renderSurface(canned, { 'overview.bank_action': 'card' });
    expect(await screen.findByRole('link', { name: 'Bankzeilen buchen' })).toBeInTheDocument();
    expect(document.querySelector('.uebersicht-bank--card')).not.toBeNull();
    expect(document.querySelector('.uebersicht-grid .uebersicht-bank')).toBeNull();
    card.unmount();
    renderSurface(canned, { 'overview.bank_action': 'bar' });
    expect(await screen.findByRole('link', { name: '5 offene Bankbuchungen' })).toHaveAttribute('href', '/bank');
    expect(document.querySelector('.uebersicht-bank')).toBeNull();
  });
});

describe('D178 point 13: the widgets under the key figures', () => {
  it('the default content: the expense ring, money in and out, open creditors and open tasks, in that order', async () => {
    renderSurface(happyCanned());
    expect(await screen.findByRole('img', { name: /Aufwände total CHF 34'000.00/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Geld rein CHF .* pro Monat/ })).toBeInTheDocument();
    const titles = [...document.querySelectorAll('.uebersicht-widgets .uebersicht-widget__title')].map((h) => h.textContent);
    // D186: Umsatz und Aufwand pro Monat and the Kontostand lead the standard set.
    expect(titles).toEqual(['Umsatz und Aufwand pro Monat', 'Kontostand', 'Grösste Aufwände', 'Geld rein und raus', 'Offene Kreditoren', 'Offene Aufgaben']);
    // The ring names every part with amount and share; the rest is one "Übrige".
    expect(screen.getAllByText('6000 Raumaufwand').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Übrige').length).toBeGreaterThan(0);
    // Open creditors: only open posted bills, oldest due first, the total from the engine.
    expect(await screen.findByRole('link', { name: 'Papeterie Muster AG' })).toHaveAttribute('href', '/bills?bill=b1');
    expect(screen.queryByText('Bezahlt GmbH')).toBeNull();
    expect(screen.getByText("CHF 1'321.00")).toBeInTheDocument();
    // Open tasks: the done one is not listed, the overdue one first.
    const tasks = within(screen.getByRole('region', { name: 'Offene Aufgaben' })).getAllByRole('link');
    expect(tasks[0]).toHaveTextContent('MWST-Abrechnung prüfen');
    expect(screen.queryByText('Erledigt')).toBeNull();
  });

  it('the series is read once, for the twelve months ending with the range', async () => {
    const seen: Record<string, unknown>[] = [];
    const inner = fakeTransport(happyCanned());
    renderSurface(async (action, input) => {
      if (action === 'dashboard_series') seen.push(input as Record<string, unknown>);
      return inner(action, input);
    });
    await screen.findByRole('img', { name: /Aufwände total/ });
    expect(seen).toHaveLength(1);
    const asked = seen[0] as { from: string; to: string };
    expect(asked.to.slice(8)).toMatch(/^(28|29|30|31)$/);
    expect(Number(asked.to.slice(0, 4)) * 12 + Number(asked.to.slice(5, 7)) - (Number(asked.from.slice(0, 4)) * 12 + Number(asked.from.slice(5, 7)))).toBe(11);
  });

  it('empty: no bank account and no expenses say so and offer the first step', async () => {
    renderSurface(freshCanned());
    // The money card and the Kontostand both say it, each with its own door.
    expect((await screen.findAllByText('Noch kein Bankkonto.')).length).toBeGreaterThan(0);
    for (const link of screen.getAllByRole('link', { name: 'Bankkonto erfassen' })) expect(link).toHaveAttribute('href', '/bank-accounts');
    expect(screen.getAllByText('Noch keine Aufwände.').length).toBeGreaterThan(0);
    expect(await screen.findByText('Keine offenen Kreditoren.')).toBeInTheDocument();
    expect(await screen.findByText('Keine offenen Aufgaben.')).toBeInTheDocument();
  });

  it('error: a failed series read offers a retry that reads again; a refused one is a padlock', async () => {
    let calls = 0;
    const canned = happyCanned();
    canned.dashboard_series = () => {
      calls += 1;
      return calls === 1 ? { status: 500, body: { ok: false, error: 'internal' } } : ok(SERIES);
    };
    canned.tasks_list = { status: 403, body: { ok: false, error: 'permission_denied', capability: 'tasks.read' } };
    renderSurface(canned);
    const region = await screen.findByRole('region', { name: 'Geld rein und raus' });
    await userEvent.click(await within(region).findByRole('button', { name: /Erneut versuchen/ }));
    expect(await screen.findByRole('img', { name: /Geld rein CHF/ })).toBeInTheDocument();
    expect(await within(screen.getByRole('region', { name: 'Offene Aufgaben' })).findByText('Dir fehlt das Recht, diese Zahlen zu lesen.')).toBeInTheDocument();
  });

  it('the other contents: Verlauf shows cash flow and expense bars with a trend line on the cash tile; Nur Kennzahlen none', async () => {
    const trends = renderSurface(happyCanned(), { 'overview.content': 'trends' });
    expect(await screen.findByRole('img', { name: /Geldfluss pro Monat/ })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Grösste Aufwände' })).toBeInTheDocument();
    expect(document.querySelector('.uebersicht-tile .chart-sparkline')).not.toBeNull();
    trends.unmount();
    renderSurface(happyCanned(), { 'overview.content': 'figures' });
    await screen.findByText("CHF 12'500.00");
    expect(document.querySelector('.uebersicht-widgets')).toBeNull();
  });

  it('the ring states one figure; the expense accounts in credit are explained behind the (i), never drawn or dropped', async () => {
    const canned = happyCanned();
    canned.dashboard_series = ok({ ...SERIES, grossExpenseMinor: 34_000_00, expenseReductionsMinor: -4_000_00, expenseTotalMinor: 30_000_00 });
    renderSurface(canned);
    const region = await screen.findByRole('region', { name: 'Grösste Aufwände' });
    expect(await within(region).findByRole('img', { name: /Aufwände total CHF 34'000.00/ })).toBeInTheDocument();
    expect(within(region).queryByText(/30'000.00/)).toBeNull();
    await userEvent.click(within(region).getByRole('button', { name: 'Wie die grössten Aufwände gerechnet sind' }));
    expect(await screen.findByText(/zusammen CHF -4'000.00\. Mit ihnen beträgt der Aufwand in der Erfolgsrechnung CHF 30'000.00/)).toBeInTheDocument();
  });

  it('the old waiting list is off by default (the suggestions card replaced it)', async () => {
    renderSurface({ ...happyCanned(), attention_summary: ok({ visibleQueues: 1, total: 3, top: [] }) });
    await screen.findByText("CHF 12'500.00");
    await screen.findByText('Nichts offen');
    expect(document.querySelector('.att-strip')).toBeNull();
  });

  it('with overview.waiting_list = shown, the waiting work sits below the key figures, not above the title', async () => {
    renderSurface({ ...happyCanned(), attention_summary: ok({ visibleQueues: 1, total: 3, top: [] }) }, { 'overview.waiting_list': 'shown' });
    await screen.findByText("CHF 12'500.00");
    const title = screen.getByRole('heading', { level: 1, name: 'Übersicht' });
    const grid = document.querySelector('.uebersicht-grid') as HTMLElement;
    const strip = await waitFor(() => {
      const el = document.querySelector('.att-strip');
      expect(el).not.toBeNull();
      return el as Element;
    });
    expect(title.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(grid.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the key-figure grid is balanced: nine tiles are three rows of three', async () => {
    const { balancedColumns } = await import('./Uebersicht');
    expect([4, 5, 6, 7, 8, 9, 10].map(balancedColumns)).toEqual([4, 3, 3, 4, 4, 3, 4]);
  });

  it('the widgets have no axe violations', async () => {
    const { container } = renderSurface(happyCanned());
    await screen.findByRole('img', { name: /Aufwände total/ });
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await settle();
    expect(await act(() => axe(container))).toHaveNoViolations();
  });
});

describe('D180: the edit mode, in place (D201: behind overview.customize = edit_mode)', () => {
  beforeEach(() => {
    basePrefs = { 'overview.customize': 'edit_mode' };
  });
  const BANK = {
    tile: 'bank_inbox',
    ok: true,
    glyph: '⇄',
    currency: 'CHF',
    open: 5,
    waiting: 2,
    needs: 2,
    sure: 3,
    learned: 0,
    noReceipt: 1,
    accounts: [{ bankAccountId: 'ba_1', name: 'Geschäftskonto', currency: 'CHF', open: 5, needs: 2, sure: 3, noReceipt: 1, inMinor: 10_000, outMinor: 5_000 }],
    lastSyncAt: null,
    syncInProgress: false,
    autoMode: null,
    autoAt: null,
    nextAutoSyncAt: null,
    lastAutoOutcome: null,
    channels: [],
    drill: { studioRoute: '/bank', mcpTool: 'list_bank_inbox', params: { workspaceId: 'ws_test' } },
  };
  const withBank = (): Canned => {
    const canned = happyCanned();
    canned.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES, BANK], omitted: [] });
    canned.dashboard_tile = ok({ workspaceId: 'ws_test', tile: BANK });
    return canned;
  };
  // The key figures (the suggestions card and "+ Karte" are items of the zone, not figures).
  const tiles = () =>
    [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot')).filter((id) => id !== 'suggestions');
  const cards = () => [...document.querySelectorAll('.uebersicht-widgets > .uebersicht-card')].map((el) => el.getAttribute('data-slot'));
  const live = () => document.querySelector('.uebersicht > p[aria-live="polite"]')?.textContent ?? '';
  const startEditing = async () => {
    await screen.findByRole('img', { name: /Aufwände total/ });
    // The two list cards read on their own: wait for both, so no read lands outside the test's act.
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await screen.findByText('MWST-Abrechnung prüfen');
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
  };

  it('one icon opens it and becomes Fertig; every card shows, the hidden ones as ghosts; Escape closes it and hands the focus back', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    const done = screen.getByRole('button', { name: 'Fertig' });
    expect(done).toHaveFocus();
    expect(live()).toMatch(/ziehe am Griff oder verschiebe mit Alt/);
    // A grip per item, hidden from assistive tech.
    // Four figures, the suggestions card and eight cards.
    expect(document.querySelectorAll('.uebersicht-grip[aria-hidden="true"]').length).toBe(4 + 1 + 8);
    // All eight cards are on the page: the two the content does not show wait as ghosts, in words.
    expect(cards()).toEqual(['revenue_months', 'balance_history', 'expense_donut', 'money_in_out', 'open_creditors', 'open_tasks', 'cash_flow', 'expense_bars']);
    expect(document.querySelectorAll('.uebersicht-card.is-ghost')).toHaveLength(2);
    expect(document.querySelector('[data-slot="cash_flow"] .uebersicht-ghost__name')).toHaveTextContent('Geldfluss');
    expect(document.querySelectorAll('.uebersicht-ghost__state')).toHaveLength(2);
    // While editing a tile never drills away.
    const faces = [...document.querySelectorAll('.uebersicht-grid button.uebersicht-tile')];
    expect(faces.length).toBe(4);
    // Every item's face is inert while editing: no tab stop, no pointer, in a tile or a card.
    for (const face of faces) expect(face.closest('.uebersicht-item__face')).toHaveAttribute('inert');
    expect(screen.getByRole('link', { name: 'Papeterie Muster AG' }).closest('.uebersicht-item__face')).toHaveAttribute('inert');
    // The edit bar is never inside the inert face.
    expect(document.querySelector('.uebersicht-item__face .uebersicht-item__bar')).toBeNull();
    await userEvent.click(faces[0] as HTMLElement);
    expect(screen.getByTestId('location')).toHaveTextContent('/overview');
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Anpassen' })).toHaveFocus();
    expect(document.querySelector('.uebersicht-grip')).toBeNull();
    expect(document.querySelector('.uebersicht-item__face[inert]')).toBeNull();
    expect(cards()).toEqual(['revenue_months', 'balance_history', 'expense_donut', 'money_in_out', 'open_creditors', 'open_tasks']);
  });

  it('Alt+Arrow moves a key figure, writes overview.tiles at once, keeps the focus on it and says where it went', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    const hide = screen.getByRole('button', { name: 'Ausblenden', description: 'Debitoren offen' });
    act(() => hide.focus());
    await userEvent.keyboard('{Alt>}{ArrowLeft}{/Alt}');
    expect(tiles()).toEqual(['revenue', 'ar_aging', 'cash', 'utilisation']);
    expect(lastStore?.value('overview.tiles')).toEqual([
      { id: 'suggestions', on: true },
      { id: 'revenue', on: true },
      { id: 'ar_aging', on: true },
      { id: 'cash', on: true },
      { id: 'utilisation', on: true },
    ]);
    expect(screen.getByRole('button', { name: 'Ausblenden', description: 'Debitoren offen' })).toHaveFocus();
    // The suggestions card is the first item of the zone (D201), so the figure counts from it.
    expect(live()).toBe('Debitoren offen verschoben, Platz 3 von 5.');
    // The order holds outside edit mode too.
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(tiles()).toEqual(['revenue', 'ar_aging', 'cash', 'utilisation']);
  });

  it('a card moves by Alt+Arrow and by its Mehr menu (the single-pointer path), and the pref follows', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    act(() => screen.getByRole('button', { name: 'Ausblenden', description: 'Offene Kreditoren' }).focus());
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(cards().slice(2, 6)).toEqual(['expense_donut', 'open_creditors', 'money_in_out', 'open_tasks']);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Offene Aufgaben' }));
    expect(screen.getByRole('menuitem', { name: 'Nach vorne' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Nach vorne' }));
    expect(cards().slice(2, 6)).toEqual(['expense_donut', 'open_creditors', 'open_tasks', 'money_in_out']);
    const stored = lastStore?.value('overview.widgets') as { id: string }[];
    expect(stored.map((s) => s.id).slice(2, 6)).toEqual(['expense_donut', 'open_creditors', 'open_tasks', 'money_in_out']);
    // The first item cannot go further forward.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Umsatz und Aufwand pro Monat' }));
    expect(screen.getByRole('menuitem', { name: 'Nach vorne' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('the eye hides a card into a ghost in its own slot, shows it again from there, and a hidden card is gone after Fertig', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden', description: 'Offene Aufgaben' }));
    expect(screen.queryByRole('region', { name: 'Offene Aufgaben' })).toBeNull();
    expect(document.querySelector('[data-slot="open_tasks"]')).toHaveClass('is-ghost');
    expect(cards()[5]).toBe('open_tasks');
    expect(live()).toBe('Offene Aufgaben ausgeblendet.');
    await userEvent.click(screen.getByRole('button', { name: 'Einblenden', description: 'Offene Aufgaben' }));
    expect(await screen.findByRole('region', { name: 'Offene Aufgaben' })).toBeInTheDocument();
    // A card of another content joins from its ghost: the library is the page.
    await userEvent.click(screen.getByRole('button', { name: 'Einblenden', description: 'Geldfluss' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausblenden', description: 'Offene Kreditoren' }));
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(cards()).toEqual(['revenue_months', 'balance_history', 'expense_donut', 'money_in_out', 'open_tasks', 'cash_flow']);
    expect(await screen.findByRole('img', { name: /Geldfluss pro Monat/ })).toBeInTheDocument();
    expect(document.querySelector('.uebersicht-ghost')).toBeNull();
  });

  it('a hidden key figure is gone outside edit mode; a stored tile the read did not return never appears', async () => {
    renderSurface(happyCanned(), { 'overview.tiles': [{ id: 'stock_value', on: true }, { id: 'cash', on: false }] });
    await screen.findByText("CHF 8'500.00");
    expect(tiles()).toEqual(['revenue', 'ar_aging', 'utilisation']);
    expect(screen.queryByText("CHF 12'500.00")).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    // D186: while editing the grid holds the shown figures; the hidden one waits on the settings screen.
    expect(tiles()).toEqual(['revenue', 'ar_aging', 'utilisation']);
    expect(document.querySelector('[data-slot="stock_value"]')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    // D204: the hidden figure comes back through the card sheet over the page.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Karten wählen' }));
    const sheet = screen.getByRole('dialog', { name: 'Karten' });
    expect(within(sheet).getByRole('switch', { name: 'Flüssige Mittel' })).toHaveAttribute('aria-checked', 'false');
    expect(within(sheet).queryByRole('switch', { name: 'Lagerwert' })).toBeNull();
    await userEvent.click(within(sheet).getByRole('switch', { name: 'Flüssige Mittel' }));
    expect(tiles()).toContain('cash');
  });

  it('the corner sizes a card: a wider one closes up with its neighbours, a taller one draws a taller chart', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    const stored = () => (lastStore?.value('overview.widgets') as { id: string }[]).find((s) => s.id === 'money_in_out');
    const slot = () => document.querySelector('[data-slot="money_in_out"]') as HTMLElement;
    const plot = () => Number(slot().querySelector('.chart-svg')?.getAttribute('viewBox')?.split(' ')[3]);
    // At rest the page's own CSS lays the cards out.
    expect(slot().style.gridColumn).toBe('');
    const low = plot();
    const corner = screen.getByRole('button', { name: 'Grösse ändern', description: 'Geld rein und raus' });
    act(() => corner.focus());
    await userEvent.keyboard('{ArrowRight}');
    expect(stored()).toEqual({ id: 'money_in_out', on: true, c: 6 });
    expect(slot().style.gridColumn).toMatch(/span \d+$/);
    expect(live()).toBe('Grösse von Geld rein und raus: M, Höhe 1');
    await userEvent.keyboard('{ArrowDown}');
    expect(stored()).toEqual({ id: 'money_in_out', on: true, c: 6, r: 2 });
    expect(plot()).toBeGreaterThan(low);
    await userEvent.keyboard('{ArrowUp}');
    expect(stored()).toEqual({ id: 'money_in_out', on: true, c: 6 });
    expect(plot()).toBe(low);
  });

  it('a box with nothing more to show takes a width only', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    const corner = screen.getAllByRole('button', { name: 'Grösse ändern' }).find((b) => b.closest('[data-slot="expense_donut"]') !== null) as HTMLElement;
    act(() => corner.focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(((lastStore?.value('overview.widgets') ?? []) as { id: string; r?: number }[]).some((s) => s.r !== undefined)).toBe(false);
  });

  it('the bank item sits in the tile zone while editing, and its size menu moves it to the slim bar', async () => {
    renderSurface(withBank(), {});
    await startEditing();
    expect(tiles()[0]).toBe('bank_inbox');
    await userEvent.click(screen.getByRole('button', { name: 'Grösse ändern: Bankzeilen' }));
    expect(screen.getByRole('menuitemradio', { name: 'Kachel' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Schmale Leiste' }));
    expect(live()).toBe('Bank jetzt als schmale Leiste.');
    expect(lastStore?.value('overview.bank_action')).toBe('bar');
    // Still in the tile zone while editing; at its new place once done.
    expect(tiles()[0]).toBe('bank_inbox');
    expect(document.querySelector('.bank-band')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    expect(tiles()).not.toContain('bank_inbox');
    expect(await screen.findByRole('link', { name: '5 offene Bankbuchungen' })).toHaveAttribute('href', '/bank');
  });

  it('Standard wiederherstellen resets tiles, cards and the bank place at once, and Rückgängig brings them back', async () => {
    renderSurface(happyCanned(), {
      'overview.tiles': [{ id: 'utilisation', on: true }],
      'overview.widgets': [{ id: 'open_tasks', on: true, w: 'full' }],
      'overview.bank_action': 'card',
    });
    await screen.findByRole('img', { name: /Aufwände total/ });
    expect(tiles()[0]).toBe('utilisation');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Standard wiederherstellen' }));
    expect(screen.getByText('Standard wiederhergestellt.')).toHaveClass('visually-hidden');
    expect(tiles()).toEqual(['revenue', 'cash', 'ar_aging', 'utilisation']);
    expect(cards()).toEqual(['revenue_months', 'balance_history', 'expense_donut', 'money_in_out', 'open_creditors', 'open_tasks']);
    expect(lastStore?.value('overview.bank_action')).toBe('tile');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rückgängig' }));
    expect(tiles()[0]).toBe('utilisation');
    expect(cards()[0]).toBe('open_tasks');
    expect(lastStore?.value('overview.bank_action')).toBe('card');
    expect(screen.queryByText('Standard wiederhergestellt.')).toBeNull();
    // With nothing changed there is nothing to restore.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Standard wiederherstellen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    expect(screen.getByRole('menuitem', { name: 'Standard wiederherstellen' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('a finished drag writes the new order at once (the drag-end seam)', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    act(() => reorders.get('uebersicht-grid')?.('utilisation', 'revenue'));
    expect(tiles()).toEqual(['utilisation', 'revenue', 'cash', 'ar_aging']);
    expect((lastStore?.value('overview.tiles') as { id: string }[]).map((s) => s.id)).toEqual(['suggestions', 'utilisation', 'revenue', 'cash', 'ar_aging']);
    // The suggestions card leads the zone (D201), so the figure dropped first is the second item.
    expect(live()).toBe('Auslastung verschoben, Platz 2 von 5.');
    act(() => reorders.get('uebersicht-widgets')?.('open_tasks', 'revenue_months'));
    expect(cards()[0]).toBe('open_tasks');
    expect((lastStore?.value('overview.widgets') as { id: string }[])[0]?.id).toBe('open_tasks');
  });

  it('entering and leaving edit mode reads nothing again: no card remounts, no series re-read', async () => {
    const calls: string[] = [];
    const inner = fakeTransport(happyCanned());
    renderSurface(async (action, input) => {
      calls.push(action);
      return inner(action, input);
    }, {});
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await screen.findByText('MWST-Abrechnung prüfen');
    const before = calls.length;
    const ring = screen.getByRole('img', { name: /Aufwände total/ });
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Fertig' }));
    await settle();
    expect(calls.slice(before)).toEqual([]);
    // The same chart node: nothing was remounted.
    expect(screen.getByRole('img', { name: /Aufwände total/ })).toBe(ring);
  });

  it('Escape with a tooltip open closes only the tooltip; the next Escape leaves edit mode', async () => {
    renderSurface(happyCanned(), {});
    await startEditing();
    const hide = screen.getByRole('button', { name: 'Ausblenden', description: 'Umsatz' });
    act(() => hide.focus());
    // The bubble opens in the overlay layer, so it is looked up afresh each time.
    const tip = () => document.getElementById(hide.getAttribute('aria-describedby') ?? '')?.closest('[role="tooltip"]');
    expect(tip()).toHaveClass('is-open');
    await userEvent.keyboard('{Escape}');
    expect(tip()).not.toHaveClass('is-open');
    expect(screen.getByRole('button', { name: 'Fertig' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Anpassen' })).toBeInTheDocument();
  });

  it('a degraded bank keeps its band (its own error state); a bank RBAC omitted is no band and no card', async () => {
    const degraded = happyCanned();
    degraded.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES, { tile: 'bank_inbox', ok: false, error: 'needs_bank_account', glyph: '⇄' }], omitted: [] });
    degraded.dashboard_tile = ok({ workspaceId: 'ws_test', tile: BANK });
    const first = renderSurface(degraded, { 'overview.bank_action': 'bar' });
    expect(await screen.findByRole('link', { name: '5 offene Bankbuchungen' })).toBeInTheDocument();
    await settle();
    first.unmount();
    const omitted = happyCanned();
    omitted.dashboard_overview = ok({ workspaceId: 'ws_test', tiles: [...TILES], omitted: [{ tile: 'bank_inbox', error: 'permission_denied' }] });
    omitted.dashboard_tile = ok({ workspaceId: 'ws_test', tile: BANK });
    renderSurface(omitted, { 'overview.bank_action': 'bar' });
    await screen.findByText("CHF 12'500.00");
    await settle();
    expect(document.querySelector('.bank-band')).toBeNull();
    expect(document.querySelector('.uebersicht-bank')).toBeNull();
    expect(screen.getByText('Weitere Kacheln erfordern zusätzliche Rechte.')).toBeInTheDocument();
  });

  it('a view saved before D180 (columns and a period only) orders its tiles and hides neither the bank nor the rest', async () => {
    const canned = withBank();
    canned.list_saved_views = ok({
      entityKind: 'workspace',
      savedViews: [{ ...SAVED_VIEWS[0], columns: ['revenue', 'cash'], filters: { rangePreset: 'year' } }],
    });
    renderSurface(canned, {});
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(await screen.findByRole('combobox', { name: 'Ansicht' }));
    await userEvent.click(screen.getByRole('option', { name: 'Nur Umsatz' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Jahr' })).toBeChecked());
    expect(tiles()).toEqual(['revenue', 'cash', 'bank_inbox', 'ar_aging', 'utilisation']);
    expect(screen.getByRole('link', { name: 'Buchen' })).toBeInTheDocument();
  });

  it('a custom period round-trips through a saved view', async () => {
    let saved: Record<string, unknown> | null = null;
    const canned = happyCanned();
    canned.create_saved_view = (input) => {
      saved = input;
      return ok({ savedView: { viewId: 'view_c', name: 'Frühling', layout: 'dashboard', columns: [] } });
    };
    renderSurface(canned, {});
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('radio', { name: 'Benutzerdefiniert' }));
    const from = screen.getByLabelText('Von');
    const to = screen.getByLabelText('Bis');
    await userEvent.clear(to);
    await userEvent.type(to, '30.04.2026{Enter}');
    await userEvent.clear(from);
    await userEvent.type(from, '01.02.2026{Enter}');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Als Ansicht speichern' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Frühling{Enter}');
    await waitFor(() => expect(saved).not.toBeNull());
    expect((saved as unknown as { filters: Record<string, unknown> }).filters).toMatchObject({ rangePreset: 'custom', from: '2026-02-01', to: '2026-04-30' });
    const { viewLayout } = await import('./layout');
    expect(viewLayout({ filters: (saved as unknown as { filters: unknown }).filters }).custom).toEqual({ from: '2026-02-01', to: '2026-04-30' });
  });

  it('after a change to an applied view the picker names no view, and Standardansicht still resets', async () => {
    const canned = happyCanned();
    canned.list_saved_views = ok({ entityKind: 'workspace', savedViews: [{ ...SAVED_VIEWS[0], filters: { rangePreset: 'month', widgets: [], bankAction: 'tile' }, columns: ['cash'] }] });
    renderSurface(canned, {});
    await screen.findByText("CHF 12'500.00");
    let picker = await screen.findByRole('combobox', { name: 'Ansicht' });
    await userEvent.click(picker);
    await userEvent.click(screen.getByRole('option', { name: 'Nur Umsatz' }));
    expect(picker).toHaveTextContent('Nur Umsatz');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Karten wählen' }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Karten' })).getByRole('switch', { name: 'Umsatz' }));
    await userEvent.click(screen.getByRole('button', { name: 'Schliessen', description: 'Karten schliessen' }));
    // The page never left (the sheet sits over it).
    picker = await screen.findByRole('combobox', { name: 'Ansicht' });
    expect(picker).not.toHaveTextContent('Nur Umsatz');
    // Never an empty trigger: the customised state has its own word.
    expect(picker).toHaveTextContent('Angepasst');
    await userEvent.click(picker);
    await userEvent.click(screen.getByRole('option', { name: 'Standardansicht' }));
    expect(screen.getByText('Standard wiederhergestellt.')).toHaveClass('visually-hidden');
    expect(tiles()).toEqual(['revenue', 'cash', 'ar_aging', 'utilisation']);
    expect(picker).toHaveTextContent('Standardansicht');
  });

  it('the page Mehr rows carry their glyph beside the words', async () => {
    renderSurface(happyCanned(), {});
    await screen.findByText("CHF 12'500.00");
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    for (const name of ['Als Ansicht speichern', 'Standard wiederherstellen']) {
      expect(screen.getByRole('menuitem', { name }).querySelector('.overflow-menu-item-glyph svg')).not.toBeNull();
    }
  });

  it('the bank size menu has no axe violations while it is open', async () => {
    const { container } = renderSurface(withBank(), {});
    await startEditing();
    await userEvent.click(screen.getByRole('button', { name: 'Grösse ändern: Bankzeilen' }));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(4); // Kachel, Karte oben, Schmale Leiste and, since D214, Letzte Zeile der Bankkarte.
    await settle();
    // The open menu is portalled onto the body, so the whole body is checked. `region` is the one rule
    // left out: it asks a full page for landmarks, and this harness mounts a bare surface plus a probe.
    expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations();
    expect(container).toBeInTheDocument();
  });

  it('the drag preview is a DOM clone: a vendor name with markup stays text, and no element is created', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const canned = happyCanned();
    canned.list_vendor_bills = ok({ ...BILLS, bills: [{ ...BILLS.bills[0], vendorName: hostile }] });
    renderSurface(canned, {});
    await screen.findByText(hostile);
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    const face = document.querySelector('[data-slot="open_creditors"] .uebersicht-item__face') as Element;
    // A structure only the DOM can hold: a <p> inside a <p>. Serialising it and parsing it again (any
    // innerHTML round trip) splits it into siblings, so this subtree tells a clone from a re-parse.
    const outer = document.createElement('p');
    outer.className = 'probe-outer';
    const inner = document.createElement('p');
    inner.className = 'probe-inner';
    outer.appendChild(inner);
    face.appendChild(outer);
    const setter = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    const { FaceSnapshot } = await import('./EditControls');
    const preview = render(<FaceSnapshot face={face} />).container.querySelector('.uebersicht-overlay-face') as HTMLElement;
    expect(setter).not.toHaveBeenCalled();
    setter.mockRestore();
    expect(preview.querySelector('p.probe-outer > p.probe-inner')).not.toBeNull();
    expect(preview).toHaveAttribute('aria-hidden', 'true');
    expect(preview.textContent).toContain(hostile);
    expect(preview.querySelector('img')).toBeNull();
    // The clone carries no ids (the original is still on the page) and no inert.
    expect(preview.querySelector('[id], [inert], [aria-labelledby], [aria-describedby]')).toBeNull();
  });

  it('the edit mode has no axe violations', async () => {
    const { container } = renderSurface(withBank(), {});
    await startEditing();
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('D186: the money on the bank, the estimate, comparisons and the key-figure library', () => {
  const BANK_BALANCE = (open: boolean, gap = 0) => ({
    tile: 'bank_balance',
    ok: true,
    valueRappen: 4_831_240,
    currency: 'CHF',
    asOf: '2026-11-06',
    complete: true,
    glyph: '●',
    drill: DRILL('/bank'),
    accounts: [
      {
        bankAccountId: 'ba1',
        name: 'Geschäftskonto',
        ibanLast4: '2957',
        currency: 'CHF',
        bankMinor: 4_831_240,
        statementDate: '2026-11-06',
        bookedMinor: open ? 4_596_015 : 4_831_240,
        openCount: open ? 4 : 0,
        openMinor: open ? 235_225 : 0,
        differenceMinor: gap,
        reason: null,
      },
    ],
  });
  const REVENUE = {
    tile: 'revenue',
    ok: true,
    valueRappen: 231_000,
    currency: 'CHF',
    range: { from: '2026-11-01', to: '2026-11-30' },
    trendBp: -2596,
    comparisons: {
      previous_period: { from: '2026-10-01', to: '2026-10-09', value: 312_000, changeBp: -2596 },
      previous_year: { from: '2025-11-01', to: '2025-11-09', value: 264_000, changeBp: -1250 },
    },
    estimate: { revenueMinor: 142_214, lineCount: 2, openLines: 4, basis: 'rules', excluded: {} },
    glyph: '◆',
    drill: DRILL('/reports'),
    detail: {},
  };
  const canned = (open = true): Canned => ({
    ...happyCanned(),
    dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [BANK_BALANCE(open), REVENUE, ...TILES.filter((x) => x.tile !== 'revenue')], omitted: [] }),
  });
  // The key figures (the suggestions card and "+ Karte" are items of the zone, not figures).
  const tiles = () =>
    [...document.querySelectorAll('.uebersicht-grid > li[data-slot]')].map((li) => li.getAttribute('data-slot')).filter((id) => id !== 'suggestions');

  it('the bank figure leads at double width: one number per Bankkonto, and Gebucht, Offen and Buchen only where lines wait', async () => {
    // D216 U3: the accounts side by side are `overview.bank_tile = tiles`; the table (the default) is tested below.
    const view = renderSurface(canned(true), { 'overview.bank_tile': 'tiles' });
    const tile = await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(tiles()[0]).toBe('bank_balance');
    expect(document.querySelector('[data-slot="bank_balance"]')).toHaveClass('uebersicht-item--double');
    expect(within(tile).getByText('Geschäftskonto ·· 2957')).toBeInTheDocument();
    expect(within(tile).getByText("CHF 48'312.40")).toBeInTheDocument();
    expect(within(tile).getByText('Gebucht')).toBeInTheDocument();
    // D214 U8: the breakdown names CHF once over its figures; each figure still reads "CHF ..." to a screen reader.
    const figures = [...tile.querySelectorAll('.uebersicht-account__diff dd')].map((dd) => dd.textContent);
    expect(figures).toEqual(["CHF 45'960.15", "CHF 2'352.25"]);
    expect(tile.querySelector('.uebersicht-account__cur')).toHaveTextContent('CHF');
    // One door to the open lines: with the Bankeingang off the page, the bank tile carries it.
    expect(within(tile).getByRole('link', { name: 'Bankzeilen buchen' })).toHaveAttribute('href', '/bank?status=open');
    expect(within(tile).getByText('Stand 06.11.2026')).toBeInTheDocument();
    // The books' cash figure yields to the bank figure by default.
    expect(tiles()).not.toContain('cash');
    view.unmount();
    renderSurface(canned(false), { 'overview.bank_tile': 'tiles' });
    const reconciled = await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(within(reconciled).getByText('Abgestimmt')).toBeInTheDocument();
    expect(within(reconciled).queryByText('Gebucht')).toBeNull();
    expect(within(reconciled).queryByRole('link', { name: 'Bankzeilen buchen' })).toBeNull();
  });

  it('D216 U3 (overview.bank_tile = table, the default): the accounts as one table, Konto to Stand, the base figures bare', async () => {
    renderSurface(canned(true), {});
    const tile = await screen.findByRole('region', { name: 'Auf der Bank' });
    const table = within(tile).getByRole('table', { name: 'Konten auf der Bank' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Konto', 'Saldo', 'Gebucht', 'Offen', 'Ungeklärt', 'Stand']);
    const row = within(table).getByRole('rowheader', { name: 'Geschäftskonto ·· 2957' }).closest('tr') as HTMLElement;
    // The base currency is said nowhere on a row, a screen reader still hears it with every figure.
    expect(row).toHaveTextContent("48'312.40");
    expect(row.querySelector('.uebersicht-acct__date')).toHaveTextContent('06.11.');
    // The one door to the open lines stays.
    expect(within(tile).getByRole('link', { name: 'Bankzeilen buchen' })).toHaveAttribute('href', '/bank?status=open');
    expect(tile.querySelector('.uebersicht-account__diff')).toBeNull();
  });

  it('walk 10 (Geld 10): each cash card names on hover the money it starts from, and none of it on the page', async () => {
    const atHand = {
      basis: 'books', asOf: '2026-11-09', currency: 'CHF', accountsRule: 'all_accounts', totalMinor: 895_000, leftOut: [],
      accounts: [
        { names: ['Geschäftskonto'], currency: 'CHF', foreign: false, bookMinor: 800_000 },
        { names: ['Eurokonto'], currency: 'EUR', foreign: true, bookMinor: 95_000 },
      ],
    };
    const card = (tile: string, detail: Record<string, unknown>, value: Record<string, unknown> = { valueRappen: 700_000 }) => ({
      tile, ok: true, currency: 'CHF', asOf: '2026-11-09', glyph: '◉', drill: DRILL('/bank'), ...value, detail: { moneyAtHand: atHand, ...detail },
    });
    const base = canned();
    renderSurface(
      {
        ...base,
        dashboard_overview: ok({
          workspaceId: 'ws_test', from: '2026-11-01', to: '2026-11-30', omitted: [],
          tiles: [
            card('free_cash', { bankMinor: 895_000, payablesMinor: 140_000, payablesOpenBillsMinor: 50_000, payablesWithoutBillMinor: 90_000, vatDueMinor: 55_000 }),
            card('runway', { months: 12, monthlyExpenseMinor: 10_000 }, { valueQuantity: { value: 895, decimals: 1, unit: 'months' } }),
            card('low_point', { lowestDate: '2026-11-20', foreignNotCounted: 1 }),
          ],
        }),
      },
      {},
    );
    const start = "Gebuchtes Geld heute: CHF 8'950.00 auf Geschäftskonto, Eurokonto (EUR zum Buchwert).";
    const tipOf = async (id: string): Promise<string> => {
      const button = await waitFor(() => {
        const b = document.querySelector<HTMLElement>(`[data-slot="${id}"] button.uebersicht-tile`);
        expect(b).not.toBeNull();
        return b as HTMLElement;
      });
      expect(button).not.toHaveTextContent('Gebuchtes Geld heute');
      // The bubble's words are the button's description, there for a screen reader before any hover.
      return document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent?.replace(/\u00a0/g, ' ') ?? '';
    };
    const free = await tipOf('free_cash');
    expect(free).toContain(start);
    expect(free).toContain("Minus CHF 1'400.00 Kreditoren (Konto 2000) und CHF 550.00 offene MWST.");
    expect(free).toContain('Von den Kreditoren haben CHF 900.00 keine offene Rechnung');
    const runway = await tipOf('runway');
    expect(runway).toContain(start);
    expect(runway).toContain('Schnitt der letzten 12 Monate');
    const low = await tipOf('low_point');
    expect(low).toContain(start);
    expect(low).toContain('1 geplanter Betrag in Fremdwährung hat keinen Buchwert und zählt nicht.');
  });

  it.each([
    [{ months: 6, monthsAsked: 6 }, 'Schnitt der letzten 6 Monate'],
    [{ months: 2, monthsAsked: 6 }, 'Schnitt der 2 ganzen Monate, die in den Büchern stehen'],
    [{ months: 1, monthsAsked: 6 }, 'Geteilt durch den Aufwand des einen gezählten Monats'],
    [{ months: 0, monthsAsked: 6 }, 'Die Bücher haben noch keinen ganzen Monat'],
  ])('fig-runway-young: Reichweite names the months it really counts: %j', (months, words) => {
    const { t } = renderHook(() => useI18n(), { wrapper: I18nProvider }).result.current;
    const tile = { tile: 'runway', ok: true, detail: { ...months, moneyAtHand: { totalMinor: 100, currency: 'CHF', accounts: [], leftOut: [] } } } as never;
    expect(cashTip(t, tile)).toContain(words);
  });

  it('a gap between the bank and the books is said under the account, for the narrow card without the columns', async () => {
    const view = renderSurface(canned(true), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(document.querySelector('.uebersicht-acct__gap')).toBeNull();
    view.unmount();
    renderSurface({ ...canned(true), dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [BANK_BALANCE(true, -1_615_608)], omitted: [] }) }, {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(document.querySelector('.uebersicht-acct__gap')).toHaveTextContent(/^Stand 06\.11\. · Ungeklärt CHF −16'156\.08$/);
  });

  it.each(['table', 'tiles'])('two accounts whose books are one sum stand as one row with both names, never as an empty account: %s', async (face) => {
    const account = { currency: 'CHF', bankMinor: null, statementDate: null, openCount: 0, openMinor: 0, differenceMinor: null, reason: 'no_statement' };
    const accounts = [
      { ...account, bankAccountId: 'a1', name: 'Geschäftskonto', ibanLast4: '2957', bookedMinor: 1_400_000, openCount: 1, openMinor: 200_000, reason: 'partly_no_balance', countedIn: null },
      { ...account, bankAccountId: 'a2', name: 'Sparkonto', ibanLast4: '8009', bookedMinor: 0, countedIn: 'a1' },
    ];
    renderSurface({ ...canned(true), dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [{ ...BANK_BALANCE(true), accounts }], omitted: [] }) }, { 'overview.bank_tile': face });
    const tile = await screen.findByRole('region', { name: 'Auf der Bank' });
    const rows = tile.querySelectorAll(face === 'table' ? 'tbody tr' : '.uebersicht-account');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent(/Geschäftskonto ·· 2957, Sparkonto ·· 8009.*14.000\.00/);
    expect(tile.querySelector('tfoot')).toBeNull();
    expect(tile.querySelector('.uebersicht-names--several')).not.toBeNull();
    // The line that waits is still said, the reason too, and nothing is called reconciled.
    expect(tile).toHaveTextContent("2'000.00");
    expect(tile).toHaveTextContent(face === 'table' ? 'ein Saldo fehlt' : 'Nicht für jedes Konto ein Schlusssaldo');
    expect(tile).not.toHaveTextContent('Abgestimmt');
  });

  it('statements that could not be held against the books are never called reconciled, in both faces', async () => {
    const account = { currency: 'CHF', openCount: 0, openMinor: 0, differenceMinor: null, reason: null, countedIn: null };
    const accounts = [
      { ...account, bankAccountId: 'a1', name: 'Geschäftskonto', ibanLast4: '2957', bankMinor: 830_000, statementDate: '2026-07-18', bookedMinor: 800_000 },
      { ...account, bankAccountId: 'a2', name: 'Sparkonto', ibanLast4: '8009', bankMinor: 0, statementDate: '2026-06-30', bookedMinor: 0 },
    ];
    const replies = { ...canned(true), dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [{ ...BANK_BALANCE(true), accounts }], omitted: [] }) };
    const view = renderSurface(replies, { 'overview.bank_tile': 'tiles' });
    const tiles = await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(tiles).not.toHaveTextContent('Abgestimmt');
    expect(within(tiles).getAllByText('Auszüge von verschiedenen Tagen, nicht mit den Büchern verglichen')).toHaveLength(2);
    view.unmount();
    renderSurface(replies, { 'overview.bank_tile': 'table' });
    const table = await screen.findByRole('region', { name: 'Auf der Bank' });
    const cells = [...table.querySelectorAll('tfoot td')].map((c) => c.textContent);
    expect(cells[0]).toContain('8’300.00'.replace('’', "'"));
    expect(cells[3]).toBe('–');
    expect(table.querySelectorAll('tbody tr')[0].querySelectorAll('td')[1]).toHaveTextContent('–');
  });

  it('with every account left out by the setting the hover does not say that there is none', () => {
    const { t } = renderHook(() => useI18n(), { wrapper: I18nProvider }).result.current;
    const moneyAtHand = { totalMinor: 0, currency: 'CHF', accounts: [], leftOut: [{ names: ['Eurokonto'], currency: 'EUR', foreign: true }] };
    const words = cashTip(t, { tile: 'free_cash', ok: true, detail: { moneyAtHand } } as never);
    expect(words).toContain('Ohne Eurokonto');
    expect(words).not.toContain('Noch kein Bankkonto');
  });

  it('the turnover carries ONE estimate line and the comparison the header picks; Kein Vergleich drops it', async () => {
    renderSurface(canned(), {});
    // D216, judge round 4 (U3): a detail line says no "CHF", as the big figure above it.
    expect(await screen.findByText("+ 1'422.14 geschätzt")).toBeInTheDocument();
    // Vorjahr is the standard: -12.5 % against the same days a year earlier.
    expect(screen.getByLabelText('-12.5 % gegenüber Vorjahr')).toHaveTextContent('▼');
    await userEvent.click(screen.getByRole('combobox', { name: 'Vergleich' }));
    await userEvent.click(screen.getByRole('option', { name: 'Vergleich: Vorperiode' }));
    expect(lastStore?.value('overview.compare')).toBe('previous_period');
    expect(await screen.findByLabelText('-26 % gegenüber Vorperiode')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('combobox', { name: 'Vergleich' }));
    await userEvent.click(screen.getByRole('option', { name: 'Kein Vergleich' }));
    expect(screen.queryByLabelText(/gegenüber/)).toBeNull();
  });

  it('against a year near zero no percentage: the amount of that year waits on hover, as it does beside a percentage', async () => {
    const near = { ...REVENUE, valueRappen: -18_735_560, estimate: undefined, comparisons: { previous_period: null, previous_year: { from: '2025-11-01', to: '2025-11-09', value: -328_400, changeBp: null } } };
    const view = renderSurface({ ...happyCanned(), dashboard_overview: ok({ workspaceId: 'ws_test', tiles: [near, ...TILES.filter((x) => x.tile !== 'revenue')], omitted: [] }) }, {});
    const tip = await screen.findByText(/Vorjahr: CHF -3'284\.00/);
    expect(tip.closest('[role="tooltip"]')).not.toBeNull();
    expect(screen.queryByLabelText(/% gegenüber Vorjahr/)).toBeNull();
    view.unmount();
    renderSurface(canned(), {});
    expect(await screen.findByLabelText('-12.5 % gegenüber Vorjahr')).toBeInTheDocument();
    expect(screen.getByText(/Vorjahr: CHF 2'640\.00/)).toBeInTheDocument();
  });

  it('a percentage groups its digits', () => {
    expect([bpNumber(-560_360), bpNumber(8250), bpNumber(12_345_678)]).toEqual(["-5'603.6", '82.5', "123'456.8"]);
  });

  it('with the estimate off, no line shows and the read asks for none', async () => {
    const asked: Record<string, unknown>[] = [];
    const inner = fakeTransport(canned());
    renderSurface(async (action, input) => {
      if (action === 'dashboard_overview') asked.push(input as Record<string, unknown>);
      return inner(action, input);
    }, { 'overview.estimate_basis': 'off' });
    await screen.findByRole('region', { name: 'Auf der Bank' });
    expect(screen.queryByText(/geschätzt/)).toBeNull();
    expect(asked.at(-1)).not.toHaveProperty('estimateBasis');
    expect(asked.at(-1)).toMatchObject({ runwayMonths: 6 });
  });

  it('a figure\'s size, comparison and line sit on its own toolbar and Mehr, written at once (D201)', async () => {
    // D216 U3 made the line the default for every key figure with a trend; this suite switches it on per card, the
    // `overview.figure_trend = hidden` value (the D186 default) keeps that path.
    renderSurface(canned(), { 'overview.figure_trend': 'hidden' });
    await screen.findByRole('region', { name: 'Auf der Bank' });
    // The corner: the turnover goes over half the width.
    act(() => screen.getByRole('button', { name: 'Grösse ändern', description: 'Umsatz' }).focus());
    await userEvent.keyboard('{ArrowRight}');
    expect((lastStore?.value('overview.tiles') as { id: string; c?: number }[]).find((s) => s.id === 'revenue')).toMatchObject({ c: 6 });
    // Its Mehr: Kein Vergleich for the turnover alone, then its line on.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Umsatz' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Kein Vergleich/ }));
    expect((lastStore?.value('overview.tiles') as { id: string; compare?: string }[]).find((s) => s.id === 'revenue')).toMatchObject({ compare: 'none' });
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Umsatz' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Verlauf zeigen' }));
    expect((lastStore?.value('overview.tiles') as { id: string; trend?: boolean }[]).find((s) => s.id === 'revenue')).toMatchObject({ trend: true });
    expect(document.querySelector('[data-slot="revenue"]')).toHaveClass('uebersicht-item--double');
  });

  it('D216 U3: by default every key figure with a trend carries its line, and a card switches its own off in its Mehr', async () => {
    renderSurface(canned(), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Umsatz' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Verlauf ausblenden' }));
    expect((lastStore?.value('overview.tiles') as { id: string; trend?: boolean }[]).find((s) => s.id === 'revenue')).toMatchObject({ trend: false });
    // Switched on again it matches the default, so the card stores nothing of its own.
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu Umsatz' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Verlauf zeigen' }));
    expect((lastStore?.value('overview.tiles') as { id: string; trend?: boolean }[]).find((s) => s.id === 'revenue')).not.toHaveProperty('trend');
  });

  it('D204: + Karte opens the card sheet over the live page; a switch shows the figure behind it at once, saved, no Speichern', async () => {
    renderSurface(canned(), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    const add = screen.getByRole('button', { name: 'Karte' });
    await userEvent.click(add);
    const sheet = screen.getByRole('dialog', { name: 'Karten' });
    expect(sheet).toHaveAttribute('aria-modal', 'false');
    // It takes the focus on its search.
    expect(within(sheet).getByRole('searchbox', { name: 'Suchen' })).toHaveFocus();
    // The page stays: the grid is still there beside the sheet.
    expect(document.querySelector('.uebersicht-grid')).not.toBeNull();
    expect(within(sheet).getByRole('switch', { name: 'Auf der Bank' })).toHaveAttribute('aria-checked', 'true');
    const cash = within(sheet).getByRole('switch', { name: 'Flüssige Mittel' });
    expect(cash).toHaveAttribute('aria-checked', 'false');
    expect(tiles()).not.toContain('cash');
    await userEvent.click(cash);
    expect(tiles()).toContain('cash');
    expect(cash).toHaveAttribute('aria-checked', 'true');
    expect((lastStore?.value('overview.tiles') as { id: string; on: boolean }[]).find((s) => s.id === 'cash')).toMatchObject({ on: true });
    // The cards and the suggestions are in the same sheet.
    await userEvent.click(within(sheet).getByRole('switch', { name: 'Offene Aufgaben' }));
    expect((lastStore?.value('overview.widgets') as { id: string; on: boolean }[]).find((s) => s.id === 'open_tasks')).toMatchObject({ on: false });
    expect(within(sheet).getByRole('switch', { name: 'Vorschläge' })).toHaveAttribute('aria-checked', 'true');
    expect(within(sheet).queryByRole('button', { name: /Speichern/ })).toBeNull();
    // The live search, its filtered-empty state, and Filter zurücksetzen.
    const search = within(sheet).getByRole('searchbox', { name: 'Suchen' });
    await userEvent.type(search, 'MITTEL');
    expect(within(sheet).getAllByRole('switch')).toHaveLength(1);
    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(within(sheet).getByText('Keine Karte gefunden')).toBeInTheDocument();
    await userEvent.click(within(sheet).getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(within(sheet).getAllByRole('switch').length).toBeGreaterThan(5);
    // Escape (from the search) closes it, and the focus goes back to + Karte.
    act(() => search.focus());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Karten' })).toBeNull();
    expect(add).toHaveFocus();
  });

  it('the page Mehr opens the same sheet; there is no separate page of checkboxes any more', async () => {
    renderSurface(canned(), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zur Übersicht' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Karten wählen' }));
    expect(screen.getByRole('dialog', { name: 'Karten' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent('/overview');
  });

  it('the D186 surface has no axe violations, at rest and in D180\'s edit mode', async () => {
    const view = renderSurface(canned(), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await screen.findByText('MWST-Abrechnung prüfen');
    expect(await act(() => axe(view.container))).toHaveNoViolations();
    view.unmount();
    const { container } = renderSurface(canned(), { 'overview.customize': 'edit_mode' });
    await screen.findByRole('region', { name: 'Auf der Bank' });
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await screen.findByText('MWST-Abrechnung prüfen');
    await userEvent.click(screen.getByRole('button', { name: 'Anpassen' }));
    expect(await act(() => axe(container))).toHaveNoViolations();
  });

  it('the card sheet has no axe violations', async () => {
    const { container } = renderSurface(canned(), {});
    await screen.findByRole('region', { name: 'Auf der Bank' });
    await screen.findByRole('link', { name: 'Papeterie Muster AG' });
    await screen.findByText('MWST-Abrechnung prüfen');
    await userEvent.click(screen.getByRole('button', { name: 'Karte' }));
    await screen.findByRole('switch', { name: 'Auf der Bank' });
    expect(await axe(container)).toHaveNoViolations();
  });
});
